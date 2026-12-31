package dev.rei.android

import android.app.KeyguardManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.Bundle
import android.os.SystemClock
import android.provider.Settings
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.scale
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.lifecycleScope
import dev.rei.android.ui.icons.ReiIcons
import dev.rei.android.ui.theme.LocalMotionScale
import dev.rei.android.ui.theme.ReiTheme
import dev.rei.android.ui.theme.ThemePreference
import java.time.LocalTime
import java.time.format.DateTimeFormatter
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.launch

internal data class RingAlertData(
    val notificationId: Int,
    val title: String,
    val body: String,
    val deviceId: String?,
    val sessionId: String,
    val messageId: String?,
    val isTest: Boolean,
    /** When it began to ring, on the clock that also runs while the phone sleeps. */
    val startedAt: Long = 0L,
) {
    companion object {
        fun from(intent: Intent, fallbackTitle: String): RingAlertData = parseRingAlert(
            notificationId = intent.getIntExtra(ReiNotifications.NotificationId, 0),
            title = intent.getStringExtra(ReiNotifications.Title),
            body = intent.getStringExtra(ReiNotifications.Body),
            deviceId = intent.getStringExtra(ReiNotifications.Device),
            sessionId = intent.getStringExtra(ReiNotifications.Session),
            messageId = intent.getStringExtra(ReiNotifications.Message),
            isTest = intent.getBooleanExtra(ReiNotifications.IsTest, false),
            fallbackTitle = fallbackTitle,
        ).copy(startedAt = intent.getLongExtra(ReiNotifications.StartedAt, 0L))
    }
}

/** Whether the ring page must keep the alert's words to itself: a locked phone whose owner hides them there. */
internal fun hidesRingText(deviceLocked: Boolean, showsPrivateText: Boolean): Boolean = deviceLocked && !showsPrivateText

internal fun parseRingAlert(
    notificationId: Int,
    title: String?,
    body: String?,
    deviceId: String?,
    sessionId: String?,
    messageId: String?,
    isTest: Boolean,
    fallbackTitle: String = "Rei",
): RingAlertData = RingAlertData(
    notificationId = notificationId,
    title = title?.trim().orEmpty().ifBlank { fallbackTitle },
    body = body?.trim().orEmpty(),
    deviceId = deviceId,
    sessionId = sessionId.orEmpty(),
    messageId = messageId,
    isTest = isTest,
)

/** Full-screen lock-screen alert shown for important reminders and agent ring calls. */
class RingAlertActivity : ComponentActivity() {
    private val alert = mutableStateOf<RingAlertData?>(null)
    private val textHidden = mutableStateOf(true)
    private val unlocked = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) = checkTextHidden()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        setShowWhenLocked(true)
        setTurnScreenOn(true)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        alert.value = extract(intent)
        checkTextHidden()
        ContextCompat.registerReceiver(this, unlocked, IntentFilter(Intent.ACTION_USER_PRESENT), ContextCompat.RECEIVER_NOT_EXPORTED)
        lifecycleScope.launch {
            // Android stops the ringing at its limit and tells Rei; should that not arrive, the page ends it a little later.
            snapshotFlow { alert.value }.collectLatest { data ->
                if (data == null || data.startedAt <= 0L) return@collectLatest
                delay(data.startedAt + RingLimitMs + 3_000L - SystemClock.elapsedRealtime())
                ReiNotifications.quietRing(applicationContext, data, missed = true)
                finishAndRemoveTask()
            }
        }
        lifecycleScope.launch {
            ReiNotifications.dismissedNotifications.collect { dismissedId ->
                if (dismissedId == alert.value?.notificationId) finishAndRemoveTask()
            }
        }
        val preference = (application as ReiApplication).container.themePreferenceStore.preference
        setContent {
            val theme by preference.collectAsStateWithLifecycle(ThemePreference.System)
            val data = alert.value
            ReiTheme(theme) {
                if (data != null) {
                    RingAlertScreen(
                        data = data,
                        textHidden = textHidden.value,
                        onOpen = { openAlert(data) },
                        onDismiss = { dismissAlert(data) },
                    )
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        alert.value = extract(intent)
        checkTextHidden()
    }

    override fun onResume() {
        super.onResume()
        checkTextHidden()
    }

    override fun onDestroy() {
        unregisterReceiver(unlocked)
        super.onDestroy()
    }

    private fun checkTextHidden() {
        textHidden.value = hidesRingText(
            deviceLocked = getSystemService(KeyguardManager::class.java).isDeviceLocked,
            // Android's "show sensitive content on the lock screen". Not readable or never set counts as hidden.
            showsPrivateText = runCatching {
                Settings.Secure.getInt(contentResolver, "lock_screen_allow_private_notifications", 0) != 0
            }.getOrDefault(false),
        )
    }

    private fun extract(intent: Intent): RingAlertData = RingAlertData.from(intent, getString(R.string.app_name))

    private fun dismissAlert(data: RingAlertData) {
        ReiNotifications.cancelNotification(applicationContext, data.notificationId)
        finishAndRemoveTask()
    }

    private fun openAlert(data: RingAlertData) {
        val target = if (data.isTest) {
            Intent(this, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
            }
        } else {
            ReiNotifications.openMainIntent(
                context = this,
                notificationId = data.notificationId,
                deviceId = data.deviceId,
                sessionId = data.sessionId,
                messageId = data.messageId,
            )
        }
        val keyguard = getSystemService(KeyguardManager::class.java)
        if (keyguard.isKeyguardLocked) {
            // Quiet from here on, but still in the list: the unlock may be cancelled, and the alert is not read yet.
            ReiNotifications.quietRing(applicationContext, data, missed = false)
            alert.value = data.copy(startedAt = 0L)
            keyguard.requestDismissKeyguard(this, object : KeyguardManager.KeyguardDismissCallback() {
                override fun onDismissSucceeded() {
                    ReiNotifications.cancelNotification(applicationContext, data.notificationId)
                    startActivity(target)
                    finishAndRemoveTask()
                }

                override fun onDismissCancelled() {
                    finishAndRemoveTask()
                }

                override fun onDismissError() {
                    finishAndRemoveTask()
                }
            })
        } else {
            ReiNotifications.cancelNotification(applicationContext, data.notificationId)
            startActivity(target)
            finishAndRemoveTask()
        }
    }
}

private val ClockFormatter: DateTimeFormatter = DateTimeFormatter.ofPattern("HH:mm")

@Composable
internal fun RingAlertScreen(
    data: RingAlertData,
    textHidden: Boolean,
    onOpen: () -> Unit,
    onDismiss: () -> Unit,
) {
    BackHandler(onBack = onDismiss)
    var now by remember { mutableStateOf(LocalTime.now().format(ClockFormatter)) }
    LaunchedEffect(Unit) {
        while (true) {
            now = LocalTime.now().format(ClockFormatter)
            delay(15_000L)
        }
    }

    val motionScale = LocalMotionScale.current
    val pulseScale: Float
    val pulseAlpha: Float
    if (motionScale > 0f) {
        val transition = rememberInfiniteTransition(label = "ringPulse")
        pulseScale = transition.animateFloat(
            initialValue = 1f,
            targetValue = 1.45f,
            animationSpec = infiniteRepeatable(
                animation = tween(durationMillis = 1_300, easing = FastOutSlowInEasing),
                repeatMode = RepeatMode.Restart,
            ),
            label = "ringPulseScale",
        ).value
        pulseAlpha = transition.animateFloat(
            initialValue = 0.45f,
            targetValue = 0f,
            animationSpec = infiniteRepeatable(
                animation = tween(durationMillis = 1_300, easing = FastOutSlowInEasing),
                repeatMode = RepeatMode.Restart,
            ),
            label = "ringPulseAlpha",
        ).value
    } else {
        pulseScale = 1f
        pulseAlpha = 0f
    }

    Surface(
        modifier = Modifier.fillMaxSize(),
        color = MaterialTheme.colorScheme.background,
    ) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .statusBarsPadding()
                .navigationBarsPadding()
                .padding(horizontal = 24.dp, vertical = 28.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            Text(
                text = now,
                style = MaterialTheme.typography.displayMedium.copy(fontFeatureSettings = "tnum"),
                color = MaterialTheme.colorScheme.onBackground,
            )
            Spacer(Modifier.height(6.dp))
            Text(
                text = "${stringResource(R.string.app_name)} · ${stringResource(R.string.ring_alert_label)}",
                style = MaterialTheme.typography.labelLarge,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )

            Column(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth(),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.Center,
            ) {
                Box(
                    modifier = Modifier.size(136.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    if (pulseAlpha > 0f) {
                        Box(
                            modifier = Modifier
                                .size(88.dp)
                                .scale(pulseScale)
                                .alpha(pulseAlpha)
                                .background(MaterialTheme.colorScheme.primaryContainer, CircleShape),
                        )
                    }
                    Box(
                        modifier = Modifier
                            .size(88.dp)
                            .background(MaterialTheme.colorScheme.primaryContainer, CircleShape),
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(
                            imageVector = ReiIcons.Bell,
                            contentDescription = null,
                            modifier = Modifier.size(36.dp),
                            tint = MaterialTheme.colorScheme.onPrimaryContainer,
                        )
                    }
                }
                Spacer(Modifier.height(24.dp))
                Text(
                    text = if (textHidden) stringResource(R.string.ring_alert_label) else data.title,
                    style = MaterialTheme.typography.headlineMedium,
                    color = MaterialTheme.colorScheme.onBackground,
                    textAlign = TextAlign.Center,
                    maxLines = 3,
                    overflow = TextOverflow.Ellipsis,
                )
                if (textHidden) {
                    Spacer(Modifier.height(16.dp))
                    Text(
                        text = stringResource(R.string.ring_alert_hidden),
                        style = MaterialTheme.typography.bodyLarge,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        textAlign = TextAlign.Center,
                    )
                } else if (data.body.isNotBlank()) {
                    Spacer(Modifier.height(16.dp))
                    Surface(
                        modifier = Modifier.fillMaxWidth(),
                        shape = RoundedCornerShape(20.dp),
                        color = MaterialTheme.colorScheme.surfaceContainerLow,
                    ) {
                        Text(
                            text = data.body,
                            modifier = Modifier
                                .heightIn(max = 220.dp)
                                .verticalScroll(rememberScrollState())
                                .padding(horizontal = 20.dp, vertical = 16.dp),
                            style = MaterialTheme.typography.bodyLarge,
                            color = MaterialTheme.colorScheme.onSurface,
                            textAlign = TextAlign.Center,
                        )
                    }
                }
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                OutlinedButton(
                    onClick = onDismiss,
                    modifier = Modifier
                        .weight(1f)
                        .height(56.dp),
                ) {
                    Icon(ReiIcons.Close, contentDescription = null, modifier = Modifier.size(20.dp))
                    Spacer(Modifier.width(8.dp))
                    Text(stringResource(R.string.notification_action_dismiss))
                }
                Button(
                    onClick = onOpen,
                    modifier = Modifier
                        .weight(1f)
                        .height(56.dp),
                ) {
                    Icon(ReiIcons.Chat, contentDescription = null, modifier = Modifier.size(20.dp))
                    Spacer(Modifier.width(8.dp))
                    Text(stringResource(R.string.notification_action_open))
                }
            }
        }
    }
}
