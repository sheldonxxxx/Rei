package dev.rei.android.feature.settings

import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import dev.rei.android.R
import dev.rei.android.data.ReiApi
import dev.rei.android.data.api.Device as ApiDevice
import dev.rei.android.data.decodeApi
import dev.rei.android.data.objects
import dev.rei.android.data.string
import dev.rei.android.ui.components.ConfirmDialog
import dev.rei.android.ui.components.EmptyState
import dev.rei.android.ui.components.ReiSheet
import dev.rei.android.ui.components.SettingsChevron
import dev.rei.android.ui.components.SettingsGroup
import dev.rei.android.ui.components.SettingsRow
import dev.rei.android.ui.icons.ReiIcons
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** A signed-in device as the server lists it. */
internal data class DeviceItem(val id: String, val label: String, val kind: String, val current: Boolean, val lastSeenAt: Long?)

/** Devices: where you are signed in. The current one is marked; rename or revoke through the row's sheet. */
@Composable
fun DevicesScreen(api: ReiApi, onCurrentRevoked: () -> Unit, onBack: () -> Unit) {
    val path = listOf("api", "devices")
    val writes = rememberWrites()
    val devices = rememberResource("devices.list", api) {
        api.request("GET", path).objects("devices").map { it.decodeApi<ApiDevice>() }.map {
            DeviceItem(it.id, it.label, it.kind, it.current, it.lastSeenAt)
        }
    }
    var sheet by rememberSettingsState<DeviceItem?>("devices.sheet") { null }
    var renaming by rememberSettingsState<TextEdit<DeviceItem>?>("devices.renaming") { null }
    var revoking by rememberSettingsState<DeviceItem?>("devices.revoking") { null }

    SubScreen(stringResource(R.string.settings_page_devices), onBack, busy = writes.busy || devices.loading, error = writes.error.takeIf { renaming == null } ?: devices.error, onRetry = devices::reload) {
        val list = devices.value
        when {
            list == null -> Unit
            list.isEmpty() -> EmptyState(ReiIcons.Keyboard, stringResource(R.string.settings_devices_empty_title), body = stringResource(R.string.settings_devices_empty_body))
            else -> SettingsGroup {
                list.forEachIndexed { index, device ->
                    SettingsRow(
                        title = device.label,
                        icon = ReiIcons.Device,
                        summary = listOfNotNull(device.kind, dateTime(device.lastSeenAt)).joinToString(" · "),
                        onClick = { sheet = device },
                        dividerBelow = index < list.lastIndex,
                        trailing = {
                            if (device.current) Text(stringResource(R.string.settings_devices_this_device), style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.primary, modifier = Modifier.padding(end = 4.dp))
                            SettingsChevron()
                        },
                    )
                }
            }
        }
    }
    sheet?.let { device ->
        ReiSheet(onDismiss = { sheet = null }, title = device.label) {
            SettingsRow(stringResource(R.string.drawer_chat_rename), icon = ReiIcons.Edit, onClick = { sheet = null; writes.error = null; renaming = TextEdit(device, device.label) })
            SettingsRow(stringResource(R.string.settings_devices_revoke), icon = ReiIcons.Trash, destructive = true, onClick = { sheet = null; revoking = device })
        }
    }
    renaming?.let { edit ->
        val device = edit.target
        TextEditDialog(
            title = stringResource(R.string.settings_devices_rename_title), label = stringResource(R.string.settings_devices_name_label), initial = device.label,
            value = edit.text, onValueChange = { renaming = edit.copy(text = it) }, limit = 60,
            busy = writes.busy, error = writes.error?.asString(),
            onDismiss = { renaming = null; writes.error = null },
            onSave = { value ->
                writes.run({ renaming = null; devices.reload() }) { api.request("PATCH", path + device.id, buildJsonObject { put("label", value) }) }
            },
        )
    }
    revoking?.let { device ->
        ConfirmDialog(
            title = stringResource(R.string.settings_devices_revoke_title, device.label),
            text = if (device.current) stringResource(R.string.settings_devices_revoke_current) else stringResource(R.string.settings_devices_revoke_other, device.label),
            confirmLabel = stringResource(R.string.settings_devices_revoke),
            destructive = true,
            onConfirm = {
                revoking = null
                writes.run({ if (device.current) onCurrentRevoked() else devices.reload() }) { api.request("DELETE", path + device.id) }
            },
            onDismiss = { revoking = null },
        )
    }
}
