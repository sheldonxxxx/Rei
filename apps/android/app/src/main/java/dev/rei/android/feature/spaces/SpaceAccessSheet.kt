package dev.rei.android.feature.spaces

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.unit.dp
import dev.rei.android.R
import dev.rei.android.data.ReiApi
import dev.rei.android.data.ReiApiException
import dev.rei.android.data.SpaceAccessEntry
import dev.rei.android.data.SpaceAccessUpdate
import dev.rei.android.data.spaceAccess
import dev.rei.android.data.updateSpaceAccess
import dev.rei.android.ui.components.AgentAvatar
import dev.rei.android.ui.components.ReiSheet
import dev.rei.android.ui.components.StatusBanner
import dev.rei.android.ui.components.StatusKind
import dev.rei.android.ui.theme.ReiShapes
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch

/**
 * Per-agent access for one Space. Loads `GET /api/spaces/:id/access` and lists every agent with its avatar, name and
 * access summary. Rows whose capability is `off` or whose scope is `all` are disabled with guidance pointing to Agent
 * Settings (matching Web); scoped rows toggle via `PATCH /api/spaces/:id/access` with a single
 * [SpaceAccessUpdate], and the returned list replaces the visible entries.
 */
@Composable
fun SpaceAccessSheet(
    api: ReiApi,
    spaceId: String,
    onDismiss: () -> Unit,
    onError: (String) -> Unit = {},
    onAuthFailure: (ReiApiException) -> Unit = {},
    writeScope: CoroutineScope? = null,
) {
    val context = LocalContext.current
    val localScope = rememberCoroutineScope()
    val scope = writeScope ?: localScope
    var entries by remember(spaceId) { mutableStateOf<List<SpaceAccessEntry>?>(null) }
    var loading by remember(spaceId) { mutableStateOf(true) }
    var loadError by remember(spaceId) { mutableStateOf<String?>(null) }
    var attempt by remember(spaceId) { mutableIntStateOf(0) }
    var busyAgentId by remember(spaceId) { mutableStateOf<String?>(null) }
    var toggleError by remember(spaceId) { mutableStateOf<String?>(null) }

    LaunchedEffect(spaceId, attempt) {
        loading = true
        loadError = null
        try {
            entries = api.spaceAccess(spaceId)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failure: Exception) {
            reportSpaceAuthFailure(failure, onAuthFailure)
            loadError = spaceErrorMessage(context, failure, R.string.space_mgmt_access_load_failed)
        } finally {
            loading = false
        }
    }

    fun toggle(entry: SpaceAccessEntry, allow: Boolean) {
        if (busyAgentId != null || spaceAccessRowLocked(entry)) return
        busyAgentId = entry.agentId
        toggleError = null
        scope.launch {
            try {
                entries = api.updateSpaceAccess(spaceId, listOf(SpaceAccessUpdate(entry.agentId, allow)))
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                reportSpaceAuthFailure(failure, onAuthFailure)
                val message = spaceErrorMessage(context, failure, R.string.space_mgmt_access_toggle_failed)
                toggleError = message
                onError(message)
            } finally {
                busyAgentId = null
            }
        }
    }

    ReiSheet(
        onDismiss = { if (busyAgentId == null) onDismiss() },
        title = stringResource(R.string.space_mgmt_access_title),
    ) {
        Column(
            Modifier.fillMaxWidth().padding(horizontal = 16.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                stringResource(R.string.space_mgmt_access_help),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            if (busyAgentId != null) LinearProgressIndicator(Modifier.fillMaxWidth())
            toggleError?.let { StatusBanner(it, kind = StatusKind.Error) }
            val list = entries
            when {
                list == null && loading -> Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                    modifier = Modifier.padding(vertical = 8.dp),
                ) {
                    CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
                    Text(stringResource(R.string.space_mgmt_access_loading), style = MaterialTheme.typography.bodyMedium)
                }
                list == null && loadError != null -> StatusBanner(
                    loadError.orEmpty(),
                    kind = StatusKind.Error,
                    actionLabel = stringResource(R.string.common_try_again),
                    onAction = { attempt++ },
                )
                list != null && list.isEmpty() -> Text(
                    stringResource(R.string.space_mgmt_access_empty),
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                list != null -> Column(
                    Modifier.fillMaxWidth().heightIn(max = 420.dp).verticalScroll(rememberScrollState()),
                ) {
                    list.forEachIndexed { index, entry ->
                        AccessRow(
                            entry = entry,
                            enabled = busyAgentId == null,
                            onToggle = { allow -> toggle(entry, allow) },
                        )
                        if (index != list.lastIndex) {
                            HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                        }
                    }
                }
            }
            if (loadError != null && list != null) {
                StatusBanner(
                    loadError.orEmpty(),
                    kind = StatusKind.Error,
                    actionLabel = stringResource(R.string.common_try_again),
                    onAction = { attempt++ },
                )
            }
            OutlinedButton(
                onClick = onDismiss,
                enabled = busyAgentId == null,
                modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
                shape = ReiShapes.Pill,
            ) {
                Text(stringResource(R.string.common_done))
            }
        }
    }
}

@Composable
private fun AccessRow(
    entry: SpaceAccessEntry,
    enabled: Boolean,
    onToggle: (Boolean) -> Unit,
) {
    val locked = spaceAccessRowLocked(entry)
    val rowEnabled = enabled && !locked
    val summary = stringResource(spaceAccessSummaryRes(entry))
    val hint = spaceAccessHintRes(entry)?.let { stringResource(it) }
    Row(
        Modifier
            .fillMaxWidth()
            .heightIn(min = 56.dp)
            .toggleable(value = entry.hasAccess, enabled = rowEnabled, role = Role.Switch, onValueChange = onToggle)
            .padding(vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        AgentAvatar(
            avatar = entry.agentAvatar.ifBlank { entry.agentName },
            size = 36.dp,
        )
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(entry.agentName, style = MaterialTheme.typography.bodyLarge)
            Text(
                summary,
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            if (hint != null) {
                Text(
                    hint,
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
        Switch(
            checked = entry.hasAccess,
            onCheckedChange = null,
            enabled = rowEnabled,
            modifier = Modifier.clearAndSetSemantics { },
        )
    }
}
