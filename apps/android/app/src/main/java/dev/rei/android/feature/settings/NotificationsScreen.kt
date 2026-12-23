package dev.rei.android.feature.settings

import android.Manifest
import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import dev.rei.android.R
import dev.rei.android.ReiFirebase
import dev.rei.android.ReiNotifications
import dev.rei.android.data.ReiApi
import dev.rei.android.data.api.NotificationSettings
import dev.rei.android.data.decodeApi
import dev.rei.android.ui.UiText
import dev.rei.android.ui.components.SettingsChevron
import dev.rei.android.ui.components.SettingsGroup
import dev.rei.android.ui.components.SettingsRow
import dev.rei.android.ui.components.SettingsSwitchRow
import dev.rei.android.ui.components.StatusBanner
import dev.rei.android.ui.icons.ReiIcons
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

/** One kind of notification the user can turn off: the server's category key, and what it is called and tells. */
internal data class NotifyCategory(val key: String, val title: Int, val summary: Int)

/** In the order the server lists them (packages/protocol, NOTIFY_CATEGORIES). */
internal val NotifyCategories = listOf(
    NotifyCategory("approvals", R.string.settings_notif_cat_approvals, R.string.settings_notif_cat_approvals_summary),
    NotifyCategory("takeovers", R.string.settings_notif_cat_takeovers, R.string.settings_notif_cat_takeovers_summary),
    NotifyCategory("replies", R.string.settings_notif_cat_replies, R.string.settings_notif_cat_replies_summary),
    NotifyCategory("trigger_results", R.string.settings_notif_cat_trigger_results, R.string.settings_notif_cat_trigger_results_summary),
    NotifyCategory("trigger_problems", R.string.settings_notif_cat_trigger_problems, R.string.settings_notif_cat_trigger_problems_summary),
    NotifyCategory("backups", R.string.settings_notif_cat_backups, R.string.settings_notif_cat_backups_summary),
)

/** Which categories this device receives, from `GET/PUT /api/devices/current/notifications`; a category the answer lacks is on. */
internal fun JsonObject.notificationCategories(): Map<String, Boolean> =
    (this["categories"] as? JsonObject).orEmpty().mapValues { it.value.jsonPrimitive.content == "true" }

/** Notifications: this device's push switch, what it is notified about, whether previews show message text, a test, and Android's own settings. */
@Composable
fun NotificationsScreen(api: ReiApi, onBack: () -> Unit) {
    val context = LocalContext.current
    val app = context.applicationContext
    val configured = ReiFirebase.configured(app)
    val path = listOf("api", "notifications")
    val categoriesPath = listOf("api", "devices", "current", "notifications")
    val writes = rememberWrites()
    var enabled by remember { mutableStateOf(ReiNotifications.enabled(app)) }
    var ringEnabled by remember { mutableStateOf(ReiNotifications.ringEnabled(app)) }
    var permitted by remember(app) { mutableStateOf(ReiNotifications.hasPermission(app)) }
    var fullScreenPermitted by remember(app) { mutableStateOf(ReiNotifications.canUseFullScreenIntent(app)) }
    var notice by remember { mutableStateOf<UiText?>(null) }
    val preview = rememberResource("notifications.preview", api) { api.request("GET", path).decodeApi<NotificationSettings>().preview }
    val categories = rememberResource("notifications.categories", api) { api.request("GET", categoriesPath).jsonObject.notificationCategories() }

    fun update(value: Boolean) {
        ReiNotifications.setEnabled(app, value)
        enabled = value
    }
    val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        permitted = ReiNotifications.hasPermission(app)
        if (granted) update(true) else notice = UiText.Resource(R.string.settings_notif_perm_off)
    }
    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) {
        val allowed = ReiNotifications.hasPermission(app)
        if (allowed != permitted) notice = null
        permitted = allowed
        fullScreenPermitted = ReiNotifications.canUseFullScreenIntent(app)
    }

    SubScreen(
        stringResource(R.string.settings_page_notifications), onBack,
        busy = writes.busy || preview.loading || categories.loading,
        error = writes.error ?: preview.error ?: categories.error,
        onRetry = { preview.reload(); categories.reload() },
    ) {
        SettingsGroup {
            SettingsSwitchRow(
                stringResource(R.string.settings_notif_android), enabled,
                { value ->
                    notice = null
                    when {
                        !value -> update(false)
                        permitted -> update(true)
                        Build.VERSION.SDK_INT >= 33 -> permission.launch(Manifest.permission.POST_NOTIFICATIONS)
                        else -> notice = UiText.Resource(R.string.settings_notif_allow_settings)
                    }
                },
                icon = ReiIcons.Bell,
                summary = stringResource(if (configured) R.string.settings_notif_enabled_summary else R.string.settings_notif_no_firebase),
                enabled = configured,
                dividerBelow = true,
            )
            SettingsSwitchRow(
                stringResource(R.string.settings_notif_previews), preview.value == true,
                { value ->
                    writes.run {
                        val result = api.request("PUT", path + "preview", buildJsonObject { put("preview", value) })
                        preview.set(result.decodeApi<NotificationSettings>().preview)
                    }
                },
                icon = ReiIcons.Eye,
                summary = stringResource(R.string.settings_notif_previews_summary),
                enabled = preview.value != null && !writes.busy,
                dividerBelow = configured,
            )
            if (configured) {
                SettingsSwitchRow(
                    stringResource(R.string.settings_notif_ring), ringEnabled,
                    { value ->
                        ReiNotifications.setRingEnabled(app, value)
                        ringEnabled = value
                    },
                    icon = ReiIcons.Bell,
                    summary = stringResource(R.string.settings_notif_ring_summary),
                    enabled = enabled,
                    dividerBelow = enabled || !permitted,
                )
            }
            if (configured && enabled && ringEnabled) {
                if (Build.VERSION.SDK_INT >= 34 && !fullScreenPermitted) {
                    SettingsRow(
                        stringResource(R.string.settings_notif_ring_fullscreen), icon = ReiIcons.Lock,
                        summary = stringResource(R.string.settings_notif_ring_fullscreen_summary),
                        onClick = {
                            val intent = Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT)
                                .setData(Uri.fromParts("package", context.packageName, null))
                            try {
                                context.startActivity(intent)
                            } catch (_: ActivityNotFoundException) {
                                try {
                                    context.startActivity(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName))
                                } catch (_: ActivityNotFoundException) {
                                    notice = UiText.Resource(R.string.settings_notif_open_settings_hint)
                                }
                            }
                        },
                        trailing = { SettingsChevron() },
                        dividerBelow = true,
                    )
                }
                SettingsRow(
                    stringResource(R.string.settings_notif_ring_channel), icon = ReiIcons.Settings,
                    summary = stringResource(R.string.settings_notif_ring_channel_summary),
                    onClick = {
                        ReiNotifications.ensureChannel(app)
                        val channelIntent = Intent(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS)
                            .putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
                            .putExtra(Settings.EXTRA_CHANNEL_ID, ReiNotifications.ringChannelId())
                        try {
                            context.startActivity(channelIntent)
                        } catch (_: ActivityNotFoundException) {
                            try {
                                context.startActivity(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName))
                            } catch (_: ActivityNotFoundException) {
                                notice = UiText.Resource(R.string.settings_notif_open_settings_hint)
                            }
                        }
                    },
                    trailing = { SettingsChevron() },
                    dividerBelow = true,
                )
                SettingsRow(
                    stringResource(R.string.settings_notif_ring_test), icon = ReiIcons.Bell,
                    onClick = {
                        notice = if (ReiNotifications.showTestRing(app)) {
                            UiText.Resource(R.string.settings_notif_ring_test_started)
                        } else {
                            UiText.Resource(R.string.settings_notif_perm_off)
                        }
                    },
                    dividerBelow = true,
                )
                SettingsRow(
                    stringResource(R.string.settings_notif_ring_test_lock), icon = ReiIcons.Lock,
                    summary = stringResource(R.string.settings_notif_ring_test_lock_summary),
                    onClick = {
                        notice = when {
                            !fullScreenPermitted -> UiText.Resource(R.string.settings_notif_ring_test_lock_need_perm)
                            ReiNotifications.scheduleTestRing(app) -> UiText.Resource(R.string.settings_notif_ring_test_lock_scheduled)
                            else -> UiText.Resource(R.string.settings_notif_perm_off)
                        }
                    },
                    dividerBelow = true,
                )
            }
            if (configured && enabled) {
                SettingsRow(
                    stringResource(R.string.settings_notif_test), icon = ReiIcons.Send,
                    onClick = { if (!writes.busy) writes.run({ notice = UiText.Resource(R.string.settings_notif_test_sent) }) { api.request("POST", path + "test") } },
                    dividerBelow = !permitted,
                )
            }
            if (configured && !permitted) {
                SettingsRow(
                    stringResource(R.string.settings_notif_android_settings), icon = ReiIcons.Settings,
                    summary = stringResource(R.string.settings_notif_android_off_summary),
                    onClick = {
                        try {
                            context.startActivity(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName))
                        } catch (_: ActivityNotFoundException) {
                            notice = UiText.Resource(R.string.settings_notif_open_settings_hint)
                        }
                    },
                    trailing = { SettingsChevron() },
                )
            }
        }
        if (configured) {
            SettingsGroup(title = stringResource(R.string.settings_notif_group_what)) {
                NotifyCategories.forEachIndexed { index, category ->
                    SettingsSwitchRow(
                        stringResource(category.title), categories.value?.get(category.key) ?: true,
                        { value ->
                            writes.run {
                                val result = api.request("PUT", categoriesPath, buildJsonObject {
                                    put("categories", buildJsonObject { put(category.key, value) })
                                })
                                categories.set(result.jsonObject.notificationCategories())
                            }
                        },
                        summary = stringResource(category.summary),
                        enabled = categories.value != null && !writes.busy,
                        dividerBelow = index < NotifyCategories.lastIndex,
                    )
                }
            }
        }
        notice?.asString()?.let { StatusBanner(it) }
    }
}
