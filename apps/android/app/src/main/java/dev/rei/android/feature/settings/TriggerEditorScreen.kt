package dev.rei.android.feature.settings

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.Alignment
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import dev.rei.android.R
import dev.rei.android.data.ChatAgent
import dev.rei.android.data.ChatProfile
import dev.rei.android.data.ReiApi
import dev.rei.android.data.ReiApiException
import dev.rei.android.data.api.EventSource
import dev.rei.android.data.decodeApiValue
import dev.rei.android.data.obj
import dev.rei.android.data.objects
import dev.rei.android.data.spaces
import dev.rei.android.data.string
import dev.rei.android.feature.agents.AgentAccess
import dev.rei.android.feature.agents.AgentCapability
import dev.rei.android.ui.UiText
import dev.rei.android.ui.components.ConfirmDialog
import dev.rei.android.ui.components.ReiTextField
import dev.rei.android.ui.components.SettingsGroup
import dev.rei.android.ui.components.SettingsRow
import dev.rei.android.ui.components.SettingsSwitchRow
import dev.rei.android.ui.components.StatusBanner
import dev.rei.android.ui.components.StatusKind
import dev.rei.android.ui.icons.ReiIcons
import kotlinx.coroutines.CancellationException

internal fun triggerChoices(vararg values: Pair<String, Int>) = values.map { (key, label) -> Choice(key, UiText.Resource(label)) }

internal class TriggerFieldTargets {
    private val position = TriggerEditorField.entries.associateWith { BringIntoViewRequester() }
    private val focus = TriggerEditorField.entries.associateWith { FocusRequester() }

    fun at(field: TriggerEditorField): Modifier = Modifier.bringIntoViewRequester(position.getValue(field)).focusRequester(focus.getValue(field))

    suspend fun show(field: TriggerEditorField) {
        position.getValue(field).bringIntoView()
        runCatching { focus.getValue(field).requestFocus() }
    }
}

private data class TriggerFormState(val baseline: TriggerDraft, val draft: TriggerDraft = baseline)

@Composable
internal fun TriggerEditorScreen(
    api: ReiApi,
    triggerId: String?,
    agents: List<ChatAgent>,
    preferredAgentId: String?,
    onBack: () -> Unit,
    onSaved: (String) -> Unit,
) {
    val editing = triggerId != null
    val path = listOf("api", "triggers")
    val original = rememberResource("trigger.editor.original", api to triggerId) {
        triggerId?.let { TriggerDraft.from(api.request("GET", path + it).obj("trigger")) }
    }
    var form by rememberSettingsState<TriggerFormState?>("trigger.editor.draft") { null }
    var pending by rememberSettingsState<PendingTriggerCreate?>("trigger.editor.pending") { null }
    var savedId by rememberSettingsState<String?>("trigger.editor.saved") { null }
    var notice by rememberSettingsState<UiText?>("trigger.editor.notice") { null }
    val agentAccess = rememberResource("trigger.editor.agentAccess", api) { api.triggerAgentAccess() }
    val chosenAgent = agents.firstOrNull { it.id == preferredAgentId } ?: agents.firstOrNull()
    LaunchedEffect(editing, original.value, chosenAgent?.id) {
        if (form == null) {
            val baseline = if (editing) original.value else chosenAgent?.let {
                TriggerDraft(agentId = it.id, profile = it.defaultProfile.wire)
            }
            if (baseline != null) form = TriggerFormState(baseline)
        }
    }
    LaunchedEffect(savedId) { savedId?.let(onSaved) }

    val draft = form?.draft
    val writes = rememberWrites()
    val focus = LocalFocusManager.current
    var invalid by remember { mutableStateOf<TriggerSubmission.Invalid?>(null) }
    var advanced by rememberSaveable { mutableStateOf(false) }
    var discard by rememberSaveable { mutableStateOf(false) }
    val fields = remember { TriggerFieldTargets() }
    val submitPosition = remember { BringIntoViewRequester() }
    LaunchedEffect(invalid) { invalid?.let { fields.show(it.field) } }
    LaunchedEffect(notice, writes.error) {
        if (notice != null || writes.error != null) submitPosition.bringIntoView()
    }
    val dirty = form?.let { it.draft != it.baseline } == true
    fun goBack() {
        if (writes.busy) return
        if (dirty || pending != null) discard = true else onBack()
    }
    BackHandler(enabled = writes.busy || dirty || pending != null, onBack = ::goBack)

    fun update(next: TriggerDraft) {
        form = form?.copy(draft = next)
        invalid = null
    }
    fun save() {
        if (writes.busy || draft == null) return
        val awaiting = pending
        if (awaiting != null) {
            writes.run {
                val matches = awaiting.matches(api.request("GET", path).objects("triggers"))
                when (matches.size) {
                    1 -> savedId = matches.single()
                    0 -> notice = UiText.Resource(R.string.trigger_save_still_unknown)
                    else -> notice = UiText.Resource(R.string.trigger_save_multiple_matches)
                }
            }
            return
        }
        when (val submission = buildTriggerSubmission(draft, form?.baseline.takeIf { editing })) {
            is TriggerSubmission.Invalid -> {
                if (submission.field == TriggerEditorField.Lateness) advanced = true
                invalid = submission
            }
            is TriggerSubmission.Ready -> {
                focus.clearFocus()
                writes.run {
                    if (triggerId != null) {
                        if (submission.body.isNotEmpty()) api.request("PATCH", path + triggerId, submission.body)
                        savedId = triggerId
                    } else {
                        val known = api.request("GET", path).objects("triggers").map { it.string("id") }.toSet()
                        val attempt = PendingTriggerCreate(submission.body, known)
                        try {
                            savedId = api.request("POST", path, submission.body, oneShot = true).obj("trigger").string("id")
                        } catch (failure: CancellationException) {
                            throw failure
                        } catch (failure: Exception) {
                            if (failure !is ReiApiException || failure.status !in 400..499) {
                                pending = attempt
                                notice = UiText.Resource(R.string.trigger_save_unconfirmed)
                            } else throw failure
                        }
                    }
                }
            }
        }
    }

    val enabled = !writes.busy && pending == null
    val title = if (editing) R.string.trigger_edit_title else R.string.trigger_new_title
    SubScreen(
        title = stringResource(title),
        onBack = ::goBack,
        busy = writes.busy || editing && original.loading,
        error = if (draft == null) original.error else null,
        onRetry = original::reload,
    ) {
        if (draft == null) {
            if (!editing && agents.isEmpty()) Text(stringResource(R.string.trigger_no_agents))
        } else {
            FormGroup {
                ReiTextField(
                    draft.name, { update(draft.copy(name = it)) }, stringResource(R.string.settings_triggers_name_label),
                    modifier = fields.at(TriggerEditorField.Name), enabled = enabled,
                    error = invalid.errorFor(TriggerEditorField.Name),
                )
                val agent = agents.firstOrNull { it.id == draft.agentId }
                if (editing) {
                    Text(stringResource(R.string.trigger_agent_summary, agent?.name ?: draft.agentId), style = MaterialTheme.typography.bodyMedium)
                } else {
                    ChoiceRow(
                        stringResource(R.string.settings_triggers_agent), draft.agentId, agents.map { Choice(it.id, it.name) },
                        onSelect = {
                            val next = agents.first { agent -> agent.id == it }
                            update(draft.withAgent(it, next.defaultProfile.wire, agentAccess.value?.get(it)))
                        },
                        modifier = fields.at(TriggerEditorField.Agent), enabled = enabled,
                    )
                    FieldError(invalid, TriggerEditorField.Agent)
                }
            }

            FormGroup(title = stringResource(R.string.settings_triggers_start)) {
                ChoiceRow(
                    stringResource(R.string.trigger_starts), draft.startKind,
                    triggerChoices("schedule" to R.string.trigger_on_schedule, "event" to R.string.trigger_on_event),
                    { update(draft.copy(startKind = it)) }, enabled = enabled,
                )
                if (draft.startKind == "event") {
                    TriggerEventFields(api, draft, ::update, fields, invalid, enabled)
                } else {
                    TriggerScheduleFields(draft.schedule, { update(draft.copy(schedule = it)) }, fields, invalid, enabled)
                }
            }

            FormGroup(title = stringResource(R.string.trigger_task_title)) {
                ChoiceRow(
                    stringResource(R.string.trigger_task_action), draft.actionKind,
                    triggerChoices("prompt" to R.string.trigger_ask_agent, "skill" to R.string.trigger_run_skill, "notify" to R.string.trigger_post_reminder),
                    { update(draft.copy(actionKind = it)) }, enabled = enabled,
                )
                if (draft.actionKind == "skill") {
                    TriggerSkillFields(api, draft, ::update, fields, invalid, enabled)
                } else {
                    val label = if (draft.actionKind == "notify") R.string.trigger_message_label else R.string.trigger_prompt_label
                    ReiTextField(
                        draft.text, { update(draft.copy(text = it)) }, stringResource(label),
                        modifier = fields.at(TriggerEditorField.Task), enabled = enabled, singleLine = false, minLines = 3,
                        error = invalid.errorFor(TriggerEditorField.Task),
                        placeholder = if (draft.actionKind == "prompt") stringResource(R.string.trigger_prompt_example) else null,
                    )
                    if (draft.actionKind == "notify") {
                        SettingsSwitchRow(
                            stringResource(R.string.trigger_ring_label),
                            draft.ring,
                            { update(draft.copy(ring = it)) },
                            summary = stringResource(R.string.trigger_ring_summary),
                            enabled = enabled,
                        )
                    }
                }
            }

            FormGroup(title = stringResource(R.string.settings_triggers_results)) {
                if (draft.actionKind == "notify") {
                    Text(stringResource(R.string.settings_triggers_results_reminder))
                } else {
                    ChoiceRow(
                        stringResource(R.string.trigger_report_home), draft.report,
                        triggerChoices("never" to R.string.trigger_report_never, "on_change" to R.string.trigger_report_changed, "always" to R.string.trigger_report_every),
                        { update(draft.withReport(it)) }, enabled = enabled,
                    )
                    SettingsSwitchRow(
                        stringResource(R.string.trigger_show_run_chats), !draft.hideInList,
                        { update(draft.copy(hideInList = !it, visibilityExplicit = true)) }, enabled = enabled,
                    )
                    val destination = when (draft.report) {
                        "always" -> R.string.settings_triggers_results_home
                        "on_change" -> R.string.settings_triggers_results_changes
                        else -> R.string.settings_triggers_results_chat
                    }
                    Text(
                        stringResource(destination) + " " + stringResource(
                            if (draft.hideInList) R.string.settings_triggers_results_hidden else R.string.settings_triggers_results_visible,
                        ),
                        style = MaterialTheme.typography.bodyMedium,
                    )
                }
            }

            if (draft.startKind == "schedule" || draft.actionKind != "notify") {
                SettingsGroup {
                    SettingsRow(
                        stringResource(if (advanced) R.string.trigger_hide_options else R.string.trigger_more_options),
                        icon = ReiIcons.Sliders, onClick = { advanced = !advanced },
                    )
                }
                if (advanced) TriggerAdvancedFields(api, agentAccess, draft, ::update, fields, invalid, enabled)
            }

            if (notice != null) StatusBanner(notice!!.asString(), kind = StatusKind.Attention)
            if (writes.error != null) StatusBanner(writes.error!!.asString(), kind = StatusKind.Error)
            val submit = when {
                pending != null -> R.string.trigger_check_save
                editing -> R.string.trigger_save_changes
                else -> R.string.trigger_create
            }
            FormButton(
                stringResource(submit), onClick = ::save, modifier = Modifier.bringIntoViewRequester(submitPosition),
                enabled = !writes.busy && (!editing || dirty || pending != null),
            )
        }
    }

    if (discard) {
        ConfirmDialog(
            title = stringResource(R.string.trigger_discard_title),
            text = stringResource(if (pending != null) R.string.trigger_discard_unconfirmed else R.string.trigger_discard_body),
            confirmLabel = stringResource(R.string.trigger_discard),
            dismissLabel = stringResource(R.string.trigger_keep_editing),
            onConfirm = onBack,
            onDismiss = { discard = false },
            destructive = true,
        )
    }
}

@Composable
private fun TriggerEventFields(
    api: ReiApi,
    draft: TriggerDraft,
    update: (TriggerDraft) -> Unit,
    fields: TriggerFieldTargets,
    invalid: TriggerSubmission.Invalid?,
    enabled: Boolean,
) {
    val sources = rememberResource("trigger.editor.sources", api) {
        api.request("GET", listOf("api", "event-sources")).getValue("sources").decodeApiValue<List<EventSource>>()
    }
    val items = sources.value.orEmpty()
    val choices = items.map { source ->
        Choice(source.id, source.name.ifEmpty { source.id }, enabled = source.status != "disabled")
    } + unavailableChoice(draft.source, items.map { it.id })
    ChoiceRow(
        stringResource(R.string.trigger_event_source), draft.source, choices,
        { update(draft.copy(source = it)) },
        modifier = fields.at(TriggerEditorField.Source),
        enabled = enabled && choices.any(Choice::enabled),
        placeholder = stringResource(R.string.trigger_choose_source),
    )
    when {
        sources.error != null -> StatusBanner(
            stringResource(R.string.trigger_sources_failed), kind = StatusKind.Error,
            actionLabel = stringResource(R.string.common_try_again), onAction = sources::reload,
        )
        sources.loading -> Text(stringResource(R.string.trigger_sources_loading))
        choices.none(Choice::enabled) -> Text(stringResource(R.string.trigger_sources_empty))
    }
    FieldError(invalid, TriggerEditorField.Source)
    ReiTextField(
        draft.eventTypes, { update(draft.copy(eventTypes = it)) }, stringResource(R.string.trigger_event_types),
        modifier = fields.at(TriggerEditorField.EventTypes), enabled = enabled,
        supportingText = stringResource(R.string.trigger_event_types_help),
        error = invalid.errorFor(TriggerEditorField.EventTypes),
    )
}

@Composable
private fun unavailableChoice(value: String, current: List<String>): List<Choice> =
    if (value.isNotBlank() && value !in current) listOf(
        Choice(value, stringResource(R.string.trigger_option_unavailable, value), enabled = false),
    ) else emptyList()

@Composable
private fun TriggerSkillFields(
    api: ReiApi,
    draft: TriggerDraft,
    update: (TriggerDraft) -> Unit,
    fields: TriggerFieldTargets,
    invalid: TriggerSubmission.Invalid?,
    enabled: Boolean,
) {
    val skills = rememberResource("trigger.editor.skills", api) { api.request("GET", listOf("api", "skills")).objects("skills") }
    val names = skills.value.orEmpty().filter {
        val scope = it.arrayStrings("agents")
        scope == null || draft.agentId in scope
    }.map { it.string("name") }
    val choices = names.map { Choice(it, it) } + unavailableChoice(draft.skill, names)
    ChoiceRow(
        stringResource(R.string.trigger_skill_label), draft.skill, choices, { update(draft.copy(skill = it)) },
        modifier = fields.at(TriggerEditorField.Skill), enabled = enabled && names.isNotEmpty(),
        placeholder = stringResource(R.string.trigger_choose_skill),
    )
    when {
        skills.error != null -> StatusBanner(
            stringResource(R.string.trigger_skills_failed), kind = StatusKind.Error,
            actionLabel = stringResource(R.string.common_try_again), onAction = skills::reload,
        )
        skills.loading -> Text(stringResource(R.string.trigger_skills_loading))
        names.isEmpty() -> Text(stringResource(R.string.trigger_skills_empty))
    }
    FieldError(invalid, TriggerEditorField.Skill)
    if (draft.skill.isNotBlank()) {
        ReiTextField(
            draft.arguments, { update(draft.copy(arguments = it)) }, stringResource(R.string.trigger_arguments),
            modifier = fields.at(TriggerEditorField.Arguments), enabled = enabled, singleLine = false,
            error = invalid.errorFor(TriggerEditorField.Arguments),
        )
    }
}

@Composable
private fun TriggerAdvancedFields(
    api: ReiApi,
    agentAccess: Resource<Map<String, AgentAccess>>,
    draft: TriggerDraft,
    update: (TriggerDraft) -> Unit,
    fields: TriggerFieldTargets,
    invalid: TriggerSubmission.Invalid?,
    enabled: Boolean,
) {
    FormGroup {
        if (draft.actionKind != "notify") {
            ChoiceRow(
                stringResource(R.string.trigger_run_destination), draft.landing,
                triggerChoices("new" to R.string.trigger_run_new, "ongoing" to R.string.trigger_run_ongoing),
                { update(draft.copy(landing = it)) }, enabled = enabled,
            )
            if (draft.actionKind != "notify") TriggerTargetSpaceField(api, draft, update, enabled, agentAccess)
            val profile = ChatProfile.fromWire(draft.profile)
            ChoiceRow(
                stringResource(R.string.trigger_run_permissions), draft.profile,
                ChatProfile.entries.map { Choice(it.wire, UiText.Resource(it.labelRes), UiText.Resource(it.descriptionRes)) },
                { update(draft.copy(profile = it)) }, enabled = enabled,
                summary = stringResource(profile.descriptionRes),
            )
            if (profile == ChatProfile.Yolo) {
                StatusBanner(stringResource(R.string.trigger_yolo_help), kind = StatusKind.Attention)
            }
            if (draft.allow.isNotEmpty()) {
                Text(stringResource(R.string.trigger_allowed_tools), style = MaterialTheme.typography.titleSmall)
                draft.allow.forEach { entry ->
                    SettingsRow(
                        entry.label,
                        summary = entry.destination?.let { stringResource(R.string.trigger_allow_tool_destination, entry.tool, it) }
                            ?: stringResource(R.string.trigger_allow_tool_anywhere, entry.tool),
                        trailing = {
                            dev.rei.android.ui.components.ReiIconButton(
                                ReiIcons.Close, stringResource(R.string.trigger_remove_allowance, entry.label),
                                { update(draft.copy(allow = draft.allow - entry)) }, enabled = enabled,
                            )
                        },
                    )
                }
            }
        }
        if (draft.startKind == "schedule") {
            NumberField(
                draft.lateness, { update(draft.copy(lateness = it)) }, stringResource(R.string.trigger_lateness),
                modifier = fields.at(TriggerEditorField.Lateness), enabled = enabled,
                placeholder = stringResource(R.string.trigger_automatic), error = invalid.errorFor(TriggerEditorField.Lateness),
            )
            ChoiceRow(
                stringResource(R.string.trigger_missed_run), draft.catchUp,
                triggerChoices("once" to R.string.trigger_run_when_back, "skip" to R.string.trigger_skip_run),
                { update(draft.copy(catchUp = it)) }, enabled = enabled,
            )
            if (draft.actionKind != "notify") {
                ChoiceRow(
                    stringResource(R.string.trigger_overlap), draft.overlap,
                    triggerChoices("skip" to R.string.trigger_skip_run, "queue" to R.string.trigger_queue_run),
                    { update(draft.copy(overlap = it)) }, enabled = enabled,
                )
            }
        }
    }
}

/** Optional Target Space, filtered to active Spaces the trigger's agent may write to. */
@Composable
internal fun TriggerTargetSpaceField(
    api: ReiApi,
    draft: TriggerDraft,
    update: (TriggerDraft) -> Unit,
    enabled: Boolean,
    agentAccess: Resource<Map<String, AgentAccess>>,
) {
    val spacesResource = rememberResource("trigger.editor.spaces", api) { api.spaces("active").spaces }
    val access = agentAccess.value?.get(draft.agentId)
    val accessError = agentAccess.error
    val spacesError = spacesResource.error
    val selectedSpaceLabel = spacesResource.value?.firstOrNull { it.id == draft.spaceId }
        ?.title?.takeIf { it.isNotBlank() } ?: draft.spaceId
    val clearTarget: @Composable () -> Unit = {
        TriggerTargetSpaceClear(
            spaceId = draft.spaceId,
            spaceLabel = selectedSpaceLabel,
            enabled = enabled,
            onClear = { update(draft.copy(spaceId = "")) },
        )
    }
    if (accessError != null || spacesError != null) {
        StatusBanner(
            stringResource(if (accessError != null) R.string.trigger_space_access_failed else R.string.trigger_spaces_failed),
            kind = StatusKind.Error,
            actionLabel = stringResource(R.string.common_try_again),
            onAction = { if (accessError != null) agentAccess.reload() else spacesResource.reload() },
        )
        clearTarget()
        return
    }
    if (agentAccess.value == null) {
        Text(stringResource(R.string.trigger_spaces_loading))
        clearTarget()
        return
    }
    val capability = access?.get(AgentCapability.Spaces) ?: "off"
    if (capability != "read_write") {
        Text(
            stringResource(if (capability == "read") R.string.trigger_target_space_read_only else R.string.trigger_target_space_off),
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        clearTarget()
        return
    }
    if (spacesResource.value == null) {
        Text(stringResource(R.string.trigger_spaces_loading))
        clearTarget()
        return
    }
    val spaces = triggerTargetSpaces(spacesResource.value.orEmpty(), access)
    val ids = spaces.map { it.id }
    val choices = listOf(Choice("", stringResource(R.string.trigger_target_space_none))) +
        spaces.map { Choice(it.id, it.title.ifBlank { it.id }) } +
        unavailableChoice(draft.spaceId, ids)
    ChoiceRow(
        stringResource(R.string.trigger_target_space), draft.spaceId, choices,
        { update(draft.copy(spaceId = it)) },
        enabled = enabled,
        summary = if (spaces.isEmpty()) stringResource(R.string.trigger_spaces_empty) else null,
        placeholder = stringResource(R.string.trigger_target_space_none),
    )
}

/** Shows the currently selected Target Space with a clear action even while the agent cannot pick a new one. */
@Composable
private fun TriggerTargetSpaceClear(
    spaceId: String,
    spaceLabel: String,
    enabled: Boolean,
    onClear: () -> Unit,
) {
    if (spaceId.isBlank()) return
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(
            stringResource(R.string.trigger_target_space_selected, spaceLabel),
            modifier = Modifier.weight(1f),
            style = MaterialTheme.typography.bodyMedium,
        )
        TextButton(onClick = onClear, enabled = enabled) {
            Text(stringResource(R.string.trigger_target_space_clear))
        }
    }
}

@Composable
internal fun TriggerSubmission.Invalid?.errorFor(field: TriggerEditorField): String? =
    if (this?.field == field) error.asString() else null

@Composable
internal fun FieldError(invalid: TriggerSubmission.Invalid?, field: TriggerEditorField) {
    invalid.errorFor(field)?.let { StatusBanner(it, kind = StatusKind.Error) }
}
