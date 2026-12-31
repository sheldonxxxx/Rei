package dev.rei.android

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.drawable.Icon
import android.media.AudioAttributes
import android.media.RingtoneManager
import android.os.Build
import android.os.SystemClock
import androidx.core.content.edit
import dev.rei.android.data.CredentialStore
import dev.rei.android.data.ReiApi
import dev.rei.android.data.SavedConnection
import dev.rei.android.data.optionalString
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

data class NotificationTarget(val sessionId: String, val messageId: String?)

/** Info returned after posting a push notification so FCM can prefetch the session without re-reading the Keystore. */
internal data class ShownNotification(
    val sessionId: String,
    val messageId: String?,
    val savedConnection: SavedConnection,
)

/** What a push message shows. The title falls back to the app name; the body can be empty when previews are off. */
internal data class NotificationContent(val id: Int, val title: String, val body: String, val ring: Boolean = false) {
    companion object {
        /** One notification per session, message and event, so a repeat of the same push replaces rather than stacks. */
        fun from(data: Map<String, String>, fallbackTitle: String = "Rei") = NotificationContent(
            id = (data["sessionId"].orEmpty() + (data["messageId"] ?: "") + data["event"]).hashCode(),
            title = data["title"].orEmpty().ifBlank { fallbackTitle },
            body = data["body"].orEmpty(),
            ring = data["ring"] == "1" || data["ring"] == "true",
        )
    }
}

internal fun shouldUseRingChannel(contentRing: Boolean, ringSettingEnabled: Boolean): Boolean =
    contentRing && ringSettingEnabled

/** How long an important alert may ring before it becomes an ordinary notification. */
internal const val RingLimitMs = 120_000L

/** Android removes a ringing notification at its time limit, or the owner swipes it away; only the first was missed. */
internal fun ringRanOut(startedAt: Long, now: Long): Boolean = startedAt > 0L && now - startedAt >= RingLimitMs - 2_000L

class ReiNotificationDismissReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (!intent.hasExtra(ReiNotifications.NotificationId)) return
        val id = intent.getIntExtra(ReiNotifications.NotificationId, 0)
        when (intent.action) {
            ReiNotifications.Dismiss -> ReiNotifications.cancelNotification(context, id)
            ReiNotifications.RingRemoved -> {
                val alert = RingAlertData.from(intent, context.getString(R.string.app_name))
                if (ringRanOut(alert.startedAt, SystemClock.elapsedRealtime())) ReiNotifications.quietRing(context, alert, missed = true)
                else ReiNotifications.cancelNotification(context, id)
            }
        }
    }
}

internal object ReiNotifications {
    private const val Channel = "rei_activity"
    private const val RingChannel = "rei_ring_alerts"
    private const val Open = "dev.rei.android.OPEN_NOTIFICATION"
    internal const val Dismiss = "dev.rei.android.DISMISS_NOTIFICATION"
    internal const val RingRemoved = "dev.rei.android.RING_REMOVED"
    internal const val NotificationId = "notificationId"
    internal const val StartedAt = "startedAt"
    internal const val Title = "title"
    internal const val Body = "body"
    internal const val IsTest = "isTest"
    internal const val Device = "device"
    internal const val Session = "session"
    internal const val Message = "message"
    private const val Enabled = "enabled"
    private const val RingEnabled = "ringEnabled"
    private const val ChannelId = "channelId"
    private const val Server = "server"
    private const val TestRingId = 9001
    private const val FullScreenRequestMask = 0x5f3759df

    /** An alert that no longer rings. Its own tag, so what ends the ringing one never takes this one with it. */
    private const val QuietRingTag = "rei_ring_quiet"
    private val RingPattern = longArrayOf(0L, 600L, 400L, 600L, 1000L)
    private val updates = Mutex()
    private val appScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var scheduledTestRing: Job? = null
    internal val dismissedNotifications = MutableSharedFlow<Int>(extraBufferCapacity = 8)

    private fun preferences(context: Context) = context.getSharedPreferences("rei_notifications", Context.MODE_PRIVATE)
    fun ringChannelId(): String = RingChannel
    fun enabled(context: Context): Boolean = preferences(context).getBoolean(Enabled, false)
    fun ringEnabled(context: Context): Boolean = preferences(context).getBoolean(RingEnabled, false)
    fun hasPermission(context: Context): Boolean =
        (Build.VERSION.SDK_INT < 33 || context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) &&
            context.getSystemService(NotificationManager::class.java).areNotificationsEnabled()

    fun canUseFullScreenIntent(context: Context): Boolean =
        Build.VERSION.SDK_INT < 34 || context.getSystemService(NotificationManager::class.java).canUseFullScreenIntent()

    fun cancelNotification(context: Context, id: Int) {
        val manager = context.getSystemService(NotificationManager::class.java)
        manager.cancel(id)
        manager.cancel(QuietRingTag, id)
        dismissedNotifications.tryEmit(id)
    }

    /**
     * Stops an alert's ringing and leaves it as an ordinary notification, without another sound: it rang to its limit
     * ([missed]), or it was opened on a locked phone that is not unlocked yet. A test alert leaves nothing.
     */
    fun quietRing(context: Context, alert: RingAlertData, missed: Boolean) {
        val manager = context.getSystemService(NotificationManager::class.java)
        manager.cancel(alert.notificationId)
        if (!alert.isTest) {
            val open = PendingIntent.getActivity(
                context,
                alert.notificationId,
                openMainIntent(context, alert.notificationId, alert.deviceId, alert.sessionId, alert.messageId),
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
            )
            manager.notify(QuietRingTag, alert.notificationId, activityNotification(context, alert.title, alert.body, open)
                .setCategory(Notification.CATEGORY_REMINDER)
                // Alerting only through a group summary that never comes keeps this one silent.
                .setGroup(QuietRingTag)
                .setGroupAlertBehavior(Notification.GROUP_ALERT_SUMMARY)
                .apply { if (missed) setSubText(context.getString(R.string.ring_alert_missed)) }
                .build())
        }
        if (missed) dismissedNotifications.tryEmit(alert.notificationId)
    }

    private fun activityNotification(context: Context, title: String, body: String, open: PendingIntent): Notification.Builder =
        Notification.Builder(context, Channel)
            .setSmallIcon(dev.rei.android.R.drawable.ic_rei_notification)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(Notification.BigTextStyle().bigText(body))
            .setVisibility(Notification.VISIBILITY_PRIVATE)
            .setAutoCancel(true)
            .setContentIntent(open)

    fun openMainIntent(
        context: Context,
        notificationId: Int,
        deviceId: String?,
        sessionId: String,
        messageId: String?,
    ): Intent = Intent(context, MainActivity::class.java).apply {
        action = Open
        flags = Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
        putExtra(NotificationId, notificationId)
        if (deviceId != null) putExtra(Device, deviceId)
        putExtra(Session, sessionId)
        if (messageId != null) putExtra(Message, messageId)
    }

    private fun Intent.putAlert(alert: RingAlertData): Intent = apply {
        putExtra(NotificationId, alert.notificationId)
        putExtra(Title, alert.title)
        putExtra(Body, alert.body)
        if (alert.deviceId != null) putExtra(Device, alert.deviceId)
        putExtra(Session, alert.sessionId)
        if (alert.messageId != null) putExtra(Message, alert.messageId)
        putExtra(IsTest, alert.isTest)
        putExtra(StartedAt, alert.startedAt)
    }

    /** Creates the notification channels if missing. Android 13+ lists them in the app's notification settings only once they exist. */
    fun ensureChannel(context: Context) {
        val manager = context.getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(
            NotificationChannel(Channel, context.getString(R.string.notification_channel_activity), NotificationManager.IMPORTANCE_DEFAULT),
        )
        val ring = NotificationChannel(
            RingChannel,
            context.getString(R.string.notification_channel_ring),
            NotificationManager.IMPORTANCE_HIGH,
        ).apply {
            val sound = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE)
            val audio = AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build()
            setSound(sound, audio)
            enableVibration(true)
            vibrationPattern = RingPattern
            lockscreenVisibility = Notification.VISIBILITY_PRIVATE
        }
        manager.createNotificationChannel(ring)
    }

    fun setEnabled(context: Context, enabled: Boolean) {
        preferences(context).edit { putBoolean(Enabled, enabled) }
        if (enabled) {
            ensureChannel(context)
            ReiFirebase.sync(context)
        } else {
            context.getSystemService(NotificationManager::class.java).cancelAll()
            ReiFirebase.disable(context)
        }
    }

    fun setRingEnabled(context: Context, enabled: Boolean) {
        preferences(context).edit { putBoolean(RingEnabled, enabled) }
        if (enabled) ensureChannel(context)
    }

    fun signedOut(context: Context) {
        preferences(context).edit { remove(Device).remove(Server).remove(ChannelId) }
        context.getSystemService(NotificationManager::class.java).cancelAll()
    }

    suspend fun register(context: Context, token: String) = updates.withLock {
        if (!enabled(context) || !hasPermission(context)) return@withLock
        val saved = CredentialStore(context).load() ?: return@withLock
        val credential = saved.token ?: return@withLock
        val api = ReiApi(saved.serverUrl, credential)
        val auth = api.request("GET", listOf("api", "auth", "state"))
        val device = auth.optionalString("deviceId") ?: return@withLock
        val reply = api.request("POST", listOf("api", "devices", "current", "channels"), buildJsonObject {
            put("kind", "fcm")
            put("token", token)
        })["channel"] as? JsonObject ?: return@withLock
        val current = CredentialStore(context).load()
        if (current?.token != credential || current.serverUrl != saved.serverUrl) return@withLock
        preferences(context).edit {
            putString(Device, device).putString(Server, saved.serverUrl).putString(ChannelId, reply.optionalString("id"))
        }
    }

    suspend fun unregister(context: Context) = updates.withLock {
        val prefs = preferences(context)
        val id = prefs.getString(ChannelId, null) ?: return@withLock
        val saved = CredentialStore(context).load() ?: return@withLock
        if (saved.token == null || saved.serverUrl != prefs.getString(Server, null)) return@withLock
        ReiApi(saved.serverUrl, saved.token).request("DELETE", listOf("api", "devices", "current", "channels", id))
        prefs.edit { remove(ChannelId) }
    }

    internal fun isOpenIntent(intent: Intent): Boolean = intent.action == Open

    private fun verifiedConnection(
        context: Context,
        device: String?,
        activeServerUrl: String? = null,
    ): SavedConnection? {
        if (device == null) return null
        val prefs = preferences(context)
        if (device != prefs.getString(Device, null)) return null
        val expectedServer = prefs.getString(Server, null) ?: return null
        if (activeServerUrl != null) {
            return if (activeServerUrl == expectedServer) SavedConnection(activeServerUrl, null) else null
        }
        return CredentialStore(context).load()?.takeIf { it.token != null && it.serverUrl == expectedServer }
    }

    suspend fun open(context: Context, intent: Intent, activeServerUrl: String? = null): NotificationTarget? {
        if (!isOpenIntent(intent)) return null
        // Tapping a notification action button does not auto-cancel the notification, so dismiss it right away.
        if (intent.hasExtra(NotificationId)) {
            val id = intent.getIntExtra(NotificationId, 0)
            cancelNotification(context, id)
        }
        val device = intent.getStringExtra(Device)
        val matched = if (activeServerUrl != null) {
            verifiedConnection(context, device, activeServerUrl) != null
        } else {
            withContext(Dispatchers.IO) { verifiedConnection(context, device) != null }
        }
        if (!matched) return null
        val session = intent.getStringExtra(Session).orEmpty()
        return NotificationTarget(session, intent.getStringExtra(Message))
    }

    private fun postRingNotification(
        context: Context,
        manager: NotificationManager,
        id: Int,
        title: String,
        body: String,
        deviceId: String?,
        sessionId: String,
        messageId: String?,
        openAction: PendingIntent,
        isTest: Boolean = false,
    ) {
        val alert = RingAlertData(id, title, body, deviceId, sessionId, messageId, isTest, startedAt = SystemClock.elapsedRealtime())
        manager.cancel(QuietRingTag, id)
        val dismissIntent = Intent(context, ReiNotificationDismissReceiver::class.java).apply {
            action = Dismiss
            putExtra(NotificationId, id)
        }
        val dismissAction = PendingIntent.getBroadcast(
            context,
            id,
            dismissIntent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val fullScreenAction = PendingIntent.getActivity(
            context,
            id xor FullScreenRequestMask,
            Intent(context, RingAlertActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_NO_USER_ACTION
            }.putAlert(alert),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        // Android enforces the limit itself, so ringing ends even when Rei is not running, and says so through this.
        val removedAction = PendingIntent.getBroadcast(
            context,
            id,
            Intent(context, ReiNotificationDismissReceiver::class.java).setAction(RingRemoved).putAlert(alert),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val notification = Notification.Builder(context, RingChannel)
            .setSmallIcon(dev.rei.android.R.drawable.ic_rei_notification)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(Notification.BigTextStyle().bigText(body))
            .setCategory(Notification.CATEGORY_REMINDER)
            .setVisibility(Notification.VISIBILITY_PRIVATE)
            .setAutoCancel(true)
            .setContentIntent(openAction)
            .setFullScreenIntent(fullScreenAction, true)
            .setTimeoutAfter(RingLimitMs)
            .setDeleteIntent(removedAction)
            .addAction(Notification.Action.Builder(null as Icon?, context.getString(R.string.notification_action_open), openAction).build())
            .addAction(Notification.Action.Builder(null as Icon?, context.getString(R.string.notification_action_dismiss), dismissAction).build())
            .build()
        notification.flags = notification.flags or Notification.FLAG_INSISTENT
        manager.notify(id, notification)
    }

    fun showTestRing(context: Context): Boolean {
        if (!hasPermission(context)) return false
        val manager = context.getSystemService(NotificationManager::class.java)
        ensureChannel(context)
        val destination = Intent(context, MainActivity::class.java).apply {
            action = Open
            flags = Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
            putExtra(NotificationId, TestRingId)
        }
        val openAction = PendingIntent.getActivity(
            context,
            TestRingId,
            destination,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        postRingNotification(
            context = context,
            manager = manager,
            id = TestRingId,
            title = context.getString(R.string.settings_notif_ring_test_title),
            body = context.getString(R.string.settings_notif_ring_test_body),
            deviceId = null,
            sessionId = "",
            messageId = null,
            openAction = openAction,
            isTest = true,
        )
        return true
    }

    fun scheduleTestRing(context: Context, delayMs: Long = 5_000L): Boolean {
        if (!hasPermission(context)) return false
        val app = context.applicationContext
        scheduledTestRing?.cancel()
        scheduledTestRing = appScope.launch {
            delay(delayMs)
            showTestRing(app)
        }
        return true
    }

    fun show(context: Context, data: Map<String, String>): ShownNotification? {
        if (!enabled(context) || !hasPermission(context)) return null
        val saved = verifiedConnection(context, data["deviceId"]) ?: return null
        val manager = context.getSystemService(NotificationManager::class.java)
        ensureChannel(context)
        val deviceId = data["deviceId"]
        val session = data["sessionId"].orEmpty()
        val message = data["messageId"]
        val content = NotificationContent.from(data, context.getString(R.string.app_name))
        val id = content.id
        val destination = openMainIntent(context, id, deviceId, session, message)
        val action = PendingIntent.getActivity(context, id, destination, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val title = content.title
        val body = content.body
        if (shouldUseRingChannel(content.ring, ringEnabled(context))) {
            postRingNotification(
                context = context,
                manager = manager,
                id = id,
                title = title,
                body = body,
                deviceId = deviceId,
                sessionId = session,
                messageId = message,
                openAction = action,
            )
        } else {
            manager.notify(id, activityNotification(context, title, body, action).build())
        }
        return if (session.isNotBlank()) ShownNotification(session, message, saved) else null
    }
}
