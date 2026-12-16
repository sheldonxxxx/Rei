package dev.rei.android.feature.spaces

import android.app.DatePickerDialog
import android.app.TimePickerDialog
import android.text.format.DateFormat
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalLocale
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.unit.dp
import dev.rei.android.R
import dev.rei.android.data.ChatAgent
import dev.rei.android.data.PinScheduleField
import dev.rei.android.data.PinScheduleValidationException
import dev.rei.android.data.ReiApi
import dev.rei.android.data.ReiApiException
import dev.rei.android.data.SpaceDetail
import dev.rei.android.data.SpaceStatus
import dev.rei.android.data.SpaceViewKind
import dev.rei.android.data.UpdateSpaceRequest
import dev.rei.android.data.parseSpaceTags
import dev.rei.android.data.updateSpace
import dev.rei.android.ui.components.AgentAvatar
import dev.rei.android.ui.components.ReiIconButton
import dev.rei.android.ui.components.ReiSheet
import dev.rei.android.ui.components.ReiTextField
import dev.rei.android.ui.components.SettingsChevron
import dev.rei.android.ui.components.SettingsGroup
import dev.rei.android.ui.components.SettingsRow
import dev.rei.android.ui.components.SettingsSwitchRow
import dev.rei.android.ui.components.StatusBanner
import dev.rei.android.ui.components.StatusKind
import dev.rei.android.ui.icons.ReiIcons
import dev.rei.android.ui.theme.ReiShapes
import java.time.DayOfWeek
import java.time.LocalDate
import java.time.LocalTime
import java.time.format.TextStyle
import java.util.Locale
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch

private enum class PinScheduleTarget { StartTime, EndTime, StartDate, EndDate }

/**
 * Edits a Space's metadata and scheduled pinning: title (required), description, comma-separated tags, paired agent
 * (including unpairing), pin switch, Canvas CDN switch, and the optional pin schedule (days Sun..Sat, start/end time,
 * start/end date, IANA time zone) validated through [validatePinScheduleJson] before `PATCH /api/spaces/:id`.
 * Archived Spaces stay editable (matching Web). On success calls [onUpdated] with the returned detail and dismisses.
 */
@Composable
fun SpaceDetailsSheet(
    api: ReiApi,
    detail: SpaceDetail,
    agents: List<ChatAgent>,
    onDismiss: () -> Unit,
    onUpdated: (SpaceDetail) -> Unit,
    onError: (String) -> Unit = {},
    onAuthFailure: (ReiApiException) -> Unit = {},
    writeScope: CoroutineScope? = null,
) {
    val space = detail.space
    val context = LocalContext.current
    val localScope = rememberCoroutineScope()
    val scope = writeScope ?: localScope
    var title by remember(space.id) { mutableStateOf(space.title) }
    var description by remember(space.id) { mutableStateOf(space.description) }
    var tagsText by remember(space.id) { mutableStateOf(space.tags.joinToString(", ")) }
    var pairedAgentId by remember(space.id) { mutableStateOf(space.pairedAgentId) }
    var pinned by remember(space.id) { mutableStateOf(space.pinned) }
    var canvasAllowCdn by remember(space.id) { mutableStateOf(space.canvasAllowCdn) }
    var schedule by remember(space.id) { mutableStateOf(pinScheduleFields(space.pinScheduleJson)) }
    var picker by remember(space.id) { mutableStateOf<PinScheduleTarget?>(null) }
    var saving by remember { mutableStateOf(false) }
    var saveError by remember { mutableStateOf<String?>(null) }

    val titleError = if (title.isBlank()) stringResource(R.string.space_mgmt_title_required) else null
    val scheduleInvalid = stringResource(R.string.space_mgmt_schedule_invalid)
    val scheduleResult = remember(schedule) { runCatching { buildPinScheduleJson(schedule) } }
    val scheduleJson = scheduleResult.getOrNull()
    val scheduleFailure = scheduleResult.exceptionOrNull()
    val scheduleError = if (scheduleFailure != null) scheduleInvalid else null
    val timeZoneInvalid = (scheduleFailure as? PinScheduleValidationException)?.field == PinScheduleField.TimeZone
    val canSave = !saving && title.isNotBlank() && scheduleError == null
    val locale = LocalLocale.current.platformLocale
    val dayLabels = remember(locale) {
        PinScheduleDayValues.associateWith { day ->
            DayOfWeek.of(((day + 6) % 7) + 1).getDisplayName(TextStyle.SHORT, locale)
        }
    }

    fun save() {
        if (!canSave) return
        val scheduleValue = scheduleJson
        val patch = UpdateSpaceRequest(
            title = title.trim(),
            description = description.trim(),
            tags = parseSpaceTags(tagsText),
            pairedAgentId = pairedAgentId?.trim()?.takeIf { it.isNotEmpty() },
            clearPairedAgentId = pairedAgentId.isNullOrBlank(),
            pinned = pinned,
            pinScheduleJson = scheduleValue,
            clearPinSchedule = scheduleValue == null,
            canvasAllowCdn = if (space.viewKind == SpaceViewKind.Canvas) canvasAllowCdn else null,
        )
        saving = true
        saveError = null
        scope.launch {
            try {
                val updated = api.updateSpace(space.id, patch)
                onUpdated(updated)
                onDismiss()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                reportSpaceAuthFailure(failure, onAuthFailure)
                val message = spaceErrorMessage(context, failure, R.string.space_mgmt_save_failed)
                saveError = message
                onError(message)
            } finally {
                saving = false
            }
        }
    }

    ReiSheet(onDismiss = { if (!saving) onDismiss() }, title = stringResource(R.string.space_mgmt_details_title)) {
        Column(
            Modifier
                .fillMaxWidth()
                .heightIn(max = 560.dp)
                .verticalScroll(rememberScrollState())
                .padding(bottom = 8.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            if (space.status == SpaceStatus.Archived) {
                StatusBanner(
                    stringResource(R.string.space_mgmt_archived_edit_note),
                    Modifier.padding(horizontal = 16.dp),
                    kind = StatusKind.Info,
                )
            }
            ReiTextField(
                value = title,
                onValueChange = { title = it },
                label = stringResource(R.string.space_mgmt_field_title),
                modifier = Modifier.padding(horizontal = 16.dp),
                enabled = !saving,
                error = titleError,
                keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences, imeAction = ImeAction.Next),
            )
            ReiTextField(
                value = description,
                onValueChange = { description = it },
                label = stringResource(R.string.space_mgmt_field_description),
                modifier = Modifier.padding(horizontal = 16.dp),
                enabled = !saving,
                placeholder = stringResource(R.string.space_mgmt_description_hint),
                singleLine = false,
                minLines = 2,
                maxLines = 4,
                keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
            )
            ReiTextField(
                value = tagsText,
                onValueChange = { tagsText = it },
                label = stringResource(R.string.space_mgmt_field_tags),
                modifier = Modifier.padding(horizontal = 16.dp),
                enabled = !saving,
                supportingText = stringResource(R.string.space_mgmt_tags_hint),
                keyboardOptions = KeyboardOptions(autoCorrectEnabled = false, imeAction = ImeAction.Next),
            )
            Column(
                Modifier.fillMaxWidth().padding(horizontal = 16.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(
                    stringResource(R.string.space_mgmt_field_agent),
                    style = MaterialTheme.typography.labelLarge,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    FilterChip(
                        selected = pairedAgentId == null,
                        onClick = { pairedAgentId = null },
                        label = { Text(stringResource(R.string.space_mgmt_no_agent)) },
                        enabled = !saving,
                    )
                    agents.forEach { agent ->
                        FilterChip(
                            selected = pairedAgentId == agent.id,
                            onClick = { pairedAgentId = agent.id },
                            label = { Text(agent.name) },
                            leadingIcon = { AgentAvatar(agent.avatar.ifBlank { agent.name }, size = 24.dp) },
                            enabled = !saving,
                        )
                    }
                }
            }
            SettingsSwitchRow(
                title = stringResource(R.string.space_mgmt_pinned),
                checked = pinned,
                onCheckedChange = { pinned = it },
                summary = stringResource(R.string.space_mgmt_pinned_hint),
                enabled = !saving,
            )
            if (space.viewKind == SpaceViewKind.Canvas) {
                SettingsSwitchRow(
                    title = stringResource(R.string.space_mgmt_canvas_allow_cdn),
                    checked = canvasAllowCdn,
                    onCheckedChange = { canvasAllowCdn = it },
                    summary = stringResource(R.string.space_mgmt_canvas_allow_cdn_hint),
                    enabled = !saving,
                )
            }
            Column(
                Modifier.fillMaxWidth().padding(horizontal = 16.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        stringResource(R.string.space_mgmt_schedule_title),
                        Modifier.weight(1f),
                        style = MaterialTheme.typography.titleSmall,
                    )
                    TextButton(
                        onClick = { schedule = PinScheduleFields() },
                        enabled = !saving && !schedule.isEmpty(),
                        modifier = Modifier.heightIn(min = 48.dp),
                    ) {
                        Text(stringResource(R.string.space_mgmt_schedule_clear))
                    }
                }
                Text(
                    stringResource(R.string.space_mgmt_schedule_help),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    PinScheduleDayValues.forEach { day ->
                        FilterChip(
                            selected = day in schedule.days,
                            onClick = { schedule = schedule.toggleDay(day) },
                            label = { Text(dayLabels.getValue(day)) },
                            enabled = !saving,
                        )
                    }
                }
                SettingsGroup {
                    PinScheduleRow(
                        label = stringResource(R.string.space_mgmt_schedule_start_time),
                        value = schedule.startTime,
                        anyLabel = stringResource(R.string.space_mgmt_schedule_any_time),
                        enabled = !saving,
                        dividerBelow = true,
                        onPick = { picker = PinScheduleTarget.StartTime },
                        onClear = { schedule = schedule.copy(startTime = "") },
                    )
                    PinScheduleRow(
                        label = stringResource(R.string.space_mgmt_schedule_end_time),
                        value = schedule.endTime,
                        anyLabel = stringResource(R.string.space_mgmt_schedule_any_time),
                        enabled = !saving,
                        dividerBelow = true,
                        onPick = { picker = PinScheduleTarget.EndTime },
                        onClear = { schedule = schedule.copy(endTime = "") },
                    )
                    PinScheduleRow(
                        label = stringResource(R.string.space_mgmt_schedule_start_date),
                        value = schedule.startDate,
                        anyLabel = stringResource(R.string.space_mgmt_schedule_any_date),
                        enabled = !saving,
                        dividerBelow = true,
                        onPick = { picker = PinScheduleTarget.StartDate },
                        onClear = { schedule = schedule.copy(startDate = "") },
                    )
                    PinScheduleRow(
                        label = stringResource(R.string.space_mgmt_schedule_end_date),
                        value = schedule.endDate,
                        anyLabel = stringResource(R.string.space_mgmt_schedule_any_date),
                        enabled = !saving,
                        dividerBelow = false,
                        onPick = { picker = PinScheduleTarget.EndDate },
                        onClear = { schedule = schedule.copy(endDate = "") },
                    )
                }
                ReiTextField(
                    value = schedule.timeZone,
                    onValueChange = { schedule = schedule.copy(timeZone = it) },
                    label = stringResource(R.string.space_mgmt_schedule_time_zone),
                    enabled = !saving,
                    supportingText = stringResource(R.string.space_mgmt_schedule_time_zone_hint),
                    error = if (timeZoneInvalid) scheduleError else null,
                    keyboardOptions = KeyboardOptions(autoCorrectEnabled = false, imeAction = ImeAction.Done),
                )
                if (scheduleError != null && !timeZoneInvalid) {
                    StatusBanner(scheduleError, kind = StatusKind.Error)
                }
            }
            saveError?.let { message ->
                StatusBanner(message, Modifier.padding(horizontal = 16.dp), kind = StatusKind.Error)
            }
            Column(
                Modifier.fillMaxWidth().padding(horizontal = 16.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Button(
                    onClick = { save() },
                    enabled = canSave,
                    modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
                    shape = ReiShapes.Pill,
                ) {
                    Text(stringResource(if (saving) R.string.common_saving else R.string.common_save))
                }
                OutlinedButton(
                    onClick = onDismiss,
                    enabled = !saving,
                    modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
                    shape = ReiShapes.Pill,
                ) {
                    Text(stringResource(R.string.common_cancel))
                }
            }
        }
        picker?.let { target ->
            PinSchedulePicker(
                target = target,
                schedule = schedule,
                onChange = { schedule = it },
                onDismiss = { picker = null },
            )
        }
    }
}

@Composable
private fun PinScheduleRow(
    label: String,
    value: String,
    anyLabel: String,
    enabled: Boolean,
    dividerBelow: Boolean,
    onPick: () -> Unit,
    onClear: () -> Unit,
) {
    SettingsRow(
        title = label,
        summary = value.ifBlank { anyLabel },
        onClick = if (enabled) onPick else null,
        dividerBelow = dividerBelow,
        trailing = {
            if (value.isNotBlank() && enabled) {
                ReiIconButton(
                    icon = ReiIcons.Close,
                    contentDescription = stringResource(R.string.space_mgmt_clear_field, label),
                    onClick = onClear,
                )
            } else {
                SettingsChevron()
            }
        },
    )
}

/** Native time/date pickers matching the trigger editor's schedule fields; writes HH:MM or YYYY-MM-DD into the draft. */
@Composable
private fun PinSchedulePicker(
    target: PinScheduleTarget,
    schedule: PinScheduleFields,
    onChange: (PinScheduleFields) -> Unit,
    onDismiss: () -> Unit,
) {
    val context = LocalContext.current
    val latestSchedule by rememberUpdatedState(schedule)
    val apply by rememberUpdatedState(onChange)
    val dismiss by rememberUpdatedState(onDismiss)
    DisposableEffect(context, target) {
        val dialog = if (target == PinScheduleTarget.StartDate || target == PinScheduleTarget.EndDate) {
            val text = if (target == PinScheduleTarget.StartDate) latestSchedule.startDate else latestSchedule.endDate
            val current = runCatching { LocalDate.parse(text) }.getOrNull() ?: LocalDate.now()
            DatePickerDialog(context, { _, year, month, day ->
                val value = LocalDate.of(year, month + 1, day).toString()
                val currentSchedule = latestSchedule
                apply(
                    if (target == PinScheduleTarget.StartDate) currentSchedule.copy(startDate = value)
                    else currentSchedule.copy(endDate = value),
                )
            }, current.year, current.monthValue - 1, current.dayOfMonth)
        } else {
            val text = if (target == PinScheduleTarget.StartTime) latestSchedule.startTime else latestSchedule.endTime
            val fallback = if (target == PinScheduleTarget.StartTime) LocalTime.of(9, 0) else LocalTime.of(17, 0)
            val current = runCatching { LocalTime.parse(text) }.getOrNull() ?: fallback
            TimePickerDialog(context, { _, hour, minute ->
                val value = String.format(Locale.ROOT, "%02d:%02d", hour, minute)
                val currentSchedule = latestSchedule
                apply(
                    if (target == PinScheduleTarget.StartTime) currentSchedule.copy(startTime = value)
                    else currentSchedule.copy(endTime = value),
                )
            }, current.hour, current.minute, DateFormat.is24HourFormat(context))
        }
        dialog.setOnDismissListener { dismiss() }
        dialog.show()
        onDispose {
            dialog.setOnDismissListener(null)
            dialog.dismiss()
        }
    }
}
