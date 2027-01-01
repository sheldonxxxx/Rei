package dev.rei.android.feature.settings

import androidx.compose.material3.Button
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.res.stringResource
import dev.rei.android.R
import dev.rei.android.data.GlobalEvent
import dev.rei.android.data.ReiApi
import dev.rei.android.data.ReiApiException
import dev.rei.android.data.api.Trigger as ApiTrigger
import dev.rei.android.data.api.TriggerRunSummary as ApiTriggerRunSummary
import dev.rei.android.data.decodeApi
import dev.rei.android.data.objects
import dev.rei.android.data.obj
import dev.rei.android.data.optionalString
import dev.rei.android.data.spaces
import dev.rei.android.data.string
import dev.rei.android.ui.UiText
import dev.rei.android.ui.components.ConfirmDialog
import dev.rei.android.ui.components.EmptyState
import dev.rei.android.ui.components.LocalWorkspaceOpener
import dev.rei.android.ui.components.ReiIconButton
import dev.rei.android.ui.components.SettingsChevron
import dev.rei.android.ui.components.SettingsGroup
import dev.rei.android.ui.components.SettingsRow
import dev.rei.android.ui.icons.ReiIcons
import kotlinx.coroutines.flow.Flow
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

internal data class TriggerItem(
    val id: String,
    val name: String,
    val status: String,
    val startText: String,
    val nextRunAt: Long?,
    val pausedReason: String?,
    val failures: Int = 0,
    val agentId: String? = null,
    val eventDriven: Boolean = false,
    val lastEventAt: Long? = null,
    val reminder: Boolean = false,
    val ring: Boolean = false,
    val report: String? = null,
    val hideInList: Boolean = false,
    val spaceId: String? = null,
) {
    val canPause get() = status == "active"
    val canResume get() = status == "paused"
    val canRun get() = canPause || canResume || status == "done"
    val statusSummary: UiText get() = when (status) {
        "paused" -> when (pausedReason) {
            "failures" -> if (failures > 0) UiText.Plural(R.plurals.settings_triggers_paused_count, failures, failures)
                else UiText.Resource(R.string.settings_triggers_paused_failures)
            "agent" -> UiText.Resource(R.string.settings_triggers_paused_agent)
            else -> UiText.Resource(R.string.settings_triggers_paused)
        }
        "done" -> UiText.Resource(R.string.settings_triggers_done)
        "active" -> dateTime(nextRunAt)?.let { UiText.Resource(R.string.settings_triggers_next, it) }
            ?: UiText.Resource(if (eventDriven) R.string.settings_triggers_waiting_event else R.string.settings_triggers_active)
        else -> UiText.Literal(status.replace('_', ' ').replaceFirstChar { it.uppercase() })
    }
    val summary: UiText get() = if (startText.isBlank()) statusSummary
        else UiText.Resource(R.string.settings_triggers_summary_pair, startText, statusSummary)

    val resultDestination: Int get() = when {
        reminder && ring -> R.string.settings_triggers_results_reminder_ring
        reminder -> R.string.settings_triggers_results_reminder
        report == "always" -> R.string.settings_triggers_results_home
        report == "on_change" -> R.string.settings_triggers_results_changes
        else -> R.string.settings_triggers_results_chat
    }
}

internal data class RunItem(
    val status: String,
    val scheduledAt: Long?,
    val report: String?,
    val reason: String?,
    val sessionId: String?,
    val manual: Boolean,
)

private data class TriggerDetails(val trigger: TriggerItem, val runs: List<RunItem>)

internal fun JsonObject.triggerItem(): TriggerItem = decodeApi<ApiTrigger>().let {
    TriggerItem(
        id = it.id,
        name = it.name,
        status = it.status,
        startText = it.startText,
        nextRunAt = it.nextRunAt?.toLong(),
        pausedReason = it.pausedReason,
        failures = it.failures.toInt(),
        agentId = it.agentId,
        // The start and the action are unions the contract keeps as raw JSON.
        eventDriven = (it.start as? JsonObject)?.optionalString("kind") == "event",
        lastEventAt = it.lastEventAt?.toLong(),
        reminder = (it.action as? JsonObject)?.optionalString("kind") == "notify",
        ring = (it.action as? JsonObject)?.optionalString("ring")?.toBooleanStrictOrNull() == true,
        report = it.report,
        hideInList = it.hideInList,
        spaceId = it.spaceId?.takeIf(String::isNotBlank),
    )
}

internal fun JsonObject.triggerRunItem(): RunItem = decodeApi<ApiTriggerRunSummary>().let {
    RunItem(
        status = it.status,
        scheduledAt = it.scheduledAt.toLong(),
        report = it.report,
        reason = it.reason,
        sessionId = it.sessionId?.takeIf(String::isNotBlank),
        manual = it.manual,
    )
}

internal fun statusLabel(status: String): UiText = when (status) {
    "succeeded" -> UiText.Resource(R.string.settings_triggers_status_succeeded)
    "failed" -> UiText.Resource(R.string.settings_triggers_status_failed)
    "waiting" -> UiText.Resource(R.string.settings_triggers_status_waiting)
    "no_changes" -> UiText.Resource(R.string.settings_triggers_status_no_changes)
    "skipped" -> UiText.Resource(R.string.settings_triggers_status_skipped)
    "running" -> UiText.Resource(R.string.chat_run_running)
    "queued" -> UiText.Resource(R.string.chat_run_queued)
    "cancelled" -> UiText.Resource(R.string.chat_run_cancelled)
    else -> UiText.Literal(status.replace('_', ' ').replaceFirstChar { it.uppercase() })
}

@Composable
private fun RefreshOnTriggerChanges(events: Flow<GlobalEvent>, resource: Resource<*>) {
    LaunchedEffect(events, resource) {
        events.collect { event ->
            if (event is GlobalEvent.Snapshot || event is GlobalEvent.Changed && event.type == "triggers.changed") {
                resource.reload()
            }
        }
    }
}

data class TriggerAgentFilter(val id: String, val name: String)

@Composable
fun TriggersScreen(
    api: ReiApi, events: Flow<GlobalEvent>, onOpenTrigger: (String) -> Unit,
    onNewTrigger: (agentId: String?) -> Unit, onBack: () -> Unit, initialAgent: TriggerAgentFilter? = null,
) {
    var agentId by rememberSaveable(initialAgent?.id) { mutableStateOf(initialAgent?.id) }
    val triggers = rememberResource("triggers.list", api) {
        api.request("GET", listOf("api", "triggers")).objects("triggers").map { it.triggerItem() }
    }
    RefreshOnTriggerChanges(events, triggers)
    SubScreen(
        stringResource(R.string.settings_page_triggers), onBack,
        busy = triggers.loading, error = triggers.error, onRetry = triggers::reload,
        actions = { Button(onClick = { onNewTrigger(agentId) }) { Text(stringResource(R.string.trigger_new_title)) } },
    ) {
        if (initialAgent != null) {
            FormGroup {
                Text(
                    if (agentId != null) stringResource(R.string.triggers_filter_heading, initialAgent.name)
                    else stringResource(R.string.triggers_all_agents),
                    style = MaterialTheme.typography.titleSmall,
                )
                TextButton(onClick = { agentId = if (agentId == null) initialAgent.id else null }) {
                    Text(if (agentId != null) stringResource(R.string.triggers_show_all_agents)
                        else stringResource(R.string.triggers_show_agent, initialAgent.name))
                }
            }
        }
        val list = triggers.value?.let { items -> agentId?.let { id -> items.filter { it.agentId == id } } ?: items }
        when {
            list == null -> Unit
            list.isEmpty() -> EmptyState(
                ReiIcons.Clock,
                if (agentId == null || initialAgent == null) stringResource(R.string.settings_triggers_empty_title)
                else stringResource(R.string.triggers_agent_empty, initialAgent.name),
                body = stringResource(R.string.settings_triggers_empty_body),
            )
            else -> SettingsGroup {
                list.forEachIndexed { index, item ->
                    SettingsRow(
                        item.name,
                        icon = ReiIcons.Clock,
                        summary = item.summary.asString(),
                        onClick = { onOpenTrigger(item.id) },
                        dividerBelow = index < list.lastIndex,
                        trailing = { SettingsChevron() },
                    )
                }
            }
        }
    }
}

private enum class TriggerAction { Rename, Run, Delete }

@Composable
fun TriggerDetail(
    api: ReiApi,
    id: String,
    agentName: (String) -> String?,
    events: Flow<GlobalEvent>,
    onBack: () -> Unit,
    onOpenSession: (String) -> Unit,
    onDeleted: () -> Unit,
    onEdit: () -> Unit,
) {
    val writes = rememberWrites()
    val path = listOf("api", "triggers", id)
    val detail = rememberResource("triggers.detail", api to id) {
        val body = api.request("GET", path)
        TriggerDetails(body.obj("trigger").triggerItem(), body.objects("runs").map { it.triggerRunItem() })
    }
    RefreshOnTriggerChanges(events, detail)
    var menu by rememberSaveable { mutableStateOf(false) }
    var action by rememberSaveable { mutableStateOf<TriggerAction?>(null) }
    var deleteAttempted by rememberSaveable { mutableStateOf(false) }
    var newName by rememberSettingsState<String?>("triggers.detail.newName") { null }
    val trigger = detail.value?.trigger
    val opener = LocalWorkspaceOpener.current
    val targetSpaceId = trigger?.spaceId
    val targetSpaces = if (targetSpaceId != null) {
        rememberResource("triggers.detail.spaces", api) { api.spaces("active").spaces }
    } else null
    val spaceTitle = targetSpaceId?.let { id -> targetSpaces?.value?.firstOrNull { it.id == id }?.title?.takeIf(String::isNotBlank) }
    SubScreen(
        title = trigger?.name ?: stringResource(R.string.settings_triggers_single),
        onBack = onBack,
        busy = writes.busy || detail.loading,
        error = if (action == TriggerAction.Delete || action == TriggerAction.Rename) null else writes.error ?: detail.error,
        onRetry = if (writes.error == null) detail::reload else null,
        actions = {
            if (trigger != null) {
                ReiIconButton(ReiIcons.MoreVertical, stringResource(R.string.settings_triggers_options), { menu = true }, enabled = !writes.busy)
                DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                    DropdownMenuItem(
                        text = { Text(stringResource(R.string.settings_triggers_rename_title)) },
                        onClick = { menu = false; writes.error = null; newName = trigger.name; action = TriggerAction.Rename },
                    )
                    DropdownMenuItem(
                        text = { Text(stringResource(R.string.settings_triggers_delete), color = MaterialTheme.colorScheme.error) },
                        onClick = { menu = false; deleteAttempted = false; action = TriggerAction.Delete },
                    )
                }
            }
        },
    ) {
        if (trigger != null) {
            TriggerOverview(trigger, trigger.agentId?.let(agentName), spaceTitle) {
                trigger.spaceId?.let { id -> opener?.openSpace(id) }
            }
            SettingsGroup {
                SettingsRow(
                    stringResource(R.string.trigger_edit_title), icon = ReiIcons.Edit,
                    onClick = onEdit.takeUnless { writes.busy }, dividerBelow = trigger.canRun,
                )
                if (trigger.canRun) {
                    SettingsRow(
                        stringResource(R.string.settings_triggers_run_now), icon = ReiIcons.Send,
                        onClick = if (writes.busy) null else ({ action = TriggerAction.Run }),
                        dividerBelow = trigger.canPause || trigger.canResume,
                    )
                }
                if (trigger.canPause || trigger.canResume) {
                    val label = if (trigger.canPause) R.string.settings_triggers_pause else R.string.settings_triggers_resume
                    SettingsRow(
                        stringResource(label), icon = ReiIcons.Clock,
                        onClick = if (writes.busy) null else ({
                            writes.run(detail::reload) { api.request("PATCH", path, buildJsonObject { put("paused", trigger.canPause) }) }
                        }),
                    )
                }
            }
            val runs = detail.value?.runs.orEmpty()
            SettingsGroup(title = stringResource(R.string.settings_triggers_recent_runs)) {
                if (runs.isEmpty()) SettingsRow(stringResource(R.string.settings_triggers_no_runs))
                runs.forEachIndexed { index, run -> TriggerRunRow(run, index < runs.lastIndex, onOpenSession) }
            }
        }
    }

    if (trigger == null) return
    when (action) {
        TriggerAction.Rename -> TextEditDialog(
            title = stringResource(R.string.settings_triggers_rename_title),
            label = stringResource(R.string.settings_triggers_name_label),
            initial = trigger.name,
            value = newName ?: trigger.name,
            onValueChange = { newName = it },
            limit = 80,
            busy = writes.busy,
            error = writes.error?.asString(),
            onDismiss = { action = null; writes.error = null },
            onSave = { name ->
                writes.run({ action = null; detail.reload() }) { api.request("PATCH", path, buildJsonObject { put("name", name) }) }
            },
        )
        TriggerAction.Run -> ConfirmDialog(
            title = stringResource(R.string.settings_triggers_run_confirm_title, trigger.name),
            text = stringResource(R.string.settings_triggers_run_confirm_body),
            confirmLabel = stringResource(R.string.settings_triggers_run_now),
            onConfirm = { action = null; writes.run(detail::reload) { api.request("POST", path + "run") } },
            onDismiss = { action = null },
        )
        TriggerAction.Delete -> ConfirmDialog(
            title = stringResource(R.string.settings_triggers_delete),
            text = stringResource(R.string.settings_triggers_delete_body, trigger.name),
            confirmLabel = stringResource(R.string.settings_triggers_delete),
            destructive = true,
            busy = writes.busy,
            error = if (deleteAttempted) writes.error?.asString() else null,
            onConfirm = {
                deleteAttempted = true
                writes.run(onDone = { action = null; onDeleted() }) {
                    try {
                        api.request("DELETE", path)
                    } catch (failure: ReiApiException) {
                        if (failure.status != 404) throw failure
                    }
                }
            },
            onDismiss = { action = null },
        )
        null -> Unit
    }
}

@Composable
private fun TriggerOverview(trigger: TriggerItem, agentName: String?, spaceTitle: String?, onOpenSpace: () -> Unit) {
    SettingsGroup {
        val status = trigger.statusSummary.asString()
        val overviewStatus = if (trigger.canPause && (trigger.eventDriven || trigger.nextRunAt != null)) {
            "${stringResource(R.string.settings_triggers_active)}\n$status"
        } else status
        SettingsRow(stringResource(R.string.settings_triggers_status), summary = overviewStatus, dividerBelow = true)
        SettingsRow(stringResource(R.string.settings_triggers_agent), summary = agentName ?: stringResource(R.string.settings_triggers_agent_unavailable), dividerBelow = true)
        val lastEvent = if (trigger.eventDriven) {
            dateTime(trigger.lastEventAt)?.let { stringResource(R.string.settings_triggers_last_event, it) }
                ?: stringResource(R.string.settings_triggers_no_events)
        } else null
        SettingsRow(
            stringResource(R.string.settings_triggers_start),
            summary = listOfNotNull(trigger.startText.takeIf(String::isNotBlank), lastEvent).joinToString("\n").ifBlank { null },
            dividerBelow = true,
        )
        val visibility = if (trigger.hideInList) R.string.settings_triggers_results_hidden else R.string.settings_triggers_results_visible
        val destination = stringResource(trigger.resultDestination)
        SettingsRow(
            stringResource(R.string.settings_triggers_results),
            summary = if (trigger.reminder) destination else "$destination\n${stringResource(visibility)}",
            dividerBelow = trigger.spaceId != null,
        )
        if (trigger.spaceId != null) {
            SettingsRow(
                stringResource(R.string.trigger_detail_target_space),
                icon = ReiIcons.Spaces,
                summary = spaceTitle ?: trigger.spaceId,
                onClick = onOpenSpace,
                trailing = { SettingsChevron() },
            )
        }
    }
}

@Composable
internal fun TriggerRunRow(run: RunItem, dividerBelow: Boolean, onOpenSession: (String) -> Unit) {
    val source = run.sessionId
    val meta = listOfNotNull(dateTime(run.scheduledAt), if (run.manual) stringResource(R.string.settings_triggers_run_manual) else null).joinToString(" · ")
    val summary = listOfNotNull(meta.takeIf(String::isNotBlank), run.reason, run.report).joinToString("\n")
    val status = statusLabel(run.status).asString()
    SettingsRow(
        title = if (source == null) status else stringResource(R.string.settings_triggers_run_open_chat, status),
        summary = summary.ifBlank { null },
        onClick = source?.let { { onOpenSession(it) } },
        dividerBelow = dividerBelow,
        tabularSummary = true,
        trailing = if (source == null) null else ({ SettingsChevron() }),
    )
}
