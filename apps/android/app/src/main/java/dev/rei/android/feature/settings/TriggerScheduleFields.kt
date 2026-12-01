package dev.rei.android.feature.settings

import android.app.DatePickerDialog
import android.app.TimePickerDialog
import android.text.format.DateFormat
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalLocale
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import dev.rei.android.R
import dev.rei.android.ui.components.ReiIconButton
import dev.rei.android.ui.components.ReiSheet
import dev.rei.android.ui.components.ReiTextField
import dev.rei.android.ui.components.SettingsChevron
import dev.rei.android.ui.components.SettingsRow
import dev.rei.android.ui.icons.ReiIcons
import java.time.DayOfWeek
import java.time.LocalDate
import java.time.LocalTime
import java.time.ZoneId
import java.time.format.TextStyle
import java.util.Locale

@Composable
internal fun TriggerScheduleFields(
    schedule: TriggerScheduleDraft,
    update: (TriggerScheduleDraft) -> Unit,
    fields: TriggerFieldTargets,
    invalid: TriggerSubmission.Invalid?,
    enabled: Boolean,
) {
    var zoneOpen by rememberSaveable { mutableStateOf(false) }
    var picker by rememberSaveable { mutableStateOf<String?>(null) }
    ChoiceRow(
        stringResource(R.string.trigger_repeat), schedule.kind,
        triggerChoices(
            "once" to R.string.trigger_repeat_once, "daily" to R.string.trigger_repeat_daily,
            "monthly" to R.string.trigger_repeat_monthly, "interval" to R.string.trigger_repeat_interval,
        ),
        { update(schedule.copy(kind = it)) }, enabled = enabled,
    )
    SettingsRow(
        stringResource(R.string.trigger_time_zone),
        modifier = fields.at(TriggerEditorField.TimeZone), summary = schedule.zone,
        trailing = { SettingsChevron() },
        onClick = if (enabled) ({ zoneOpen = true }) else null,
    )
    FieldError(invalid, TriggerEditorField.TimeZone)
    if (zoneOpen) {
        ZonePicker(
            selected = schedule.zone,
            onSelect = { update(schedule.copy(zone = it)); zoneOpen = false },
            onDismiss = { zoneOpen = false },
        )
    }

    when (schedule.kind) {
        "once" -> Column(fields.at(TriggerEditorField.Schedule)) {
            SchedulePickerRow(stringResource(R.string.trigger_date), schedule.date, enabled) { picker = "date" }
            SchedulePickerRow(stringResource(R.string.trigger_time), schedule.onceTime, enabled) { picker = "once" }
        }
        "interval" -> {
            NumberField(
                schedule.minutes, { update(schedule.copy(minutes = it)) }, stringResource(R.string.trigger_interval_minutes),
                modifier = fields.at(TriggerEditorField.Interval), enabled = enabled,
                error = invalid.errorFor(TriggerEditorField.Interval),
            )
            Column(fields.at(TriggerEditorField.Schedule)) {
                SchedulePickerRow(stringResource(R.string.trigger_window_start), schedule.from, enabled) { picker = "from" }
                SchedulePickerRow(stringResource(R.string.trigger_window_end), schedule.until, enabled) { picker = "until" }
            }
        }
        else -> {
            if (schedule.kind == "monthly") {
                ChoiceRow(
                    stringResource(R.string.trigger_day_of_month), schedule.day,
                    (1..31).map { Choice(it.toString(), it.toString()) } +
                        triggerChoices("last" to R.string.trigger_last_day),
                    { update(schedule.copy(day = it)) }, modifier = fields.at(TriggerEditorField.MonthDay), enabled = enabled,
                )
                FieldError(invalid, TriggerEditorField.MonthDay)
            }
            Column(fields.at(TriggerEditorField.Schedule)) {
                schedule.times.forEachIndexed { index, time ->
                    SettingsRow(
                        stringResource(R.string.trigger_time_number, index + 1), summary = time,
                        onClick = if (enabled) ({ picker = "time:$index" }) else null,
                        trailing = if (schedule.times.size > 1) ({
                            ReiIconButton(
                                ReiIcons.Close, stringResource(R.string.trigger_remove_time, time),
                                { update(schedule.copy(times = schedule.times.filterIndexed { i, _ -> i != index })) },
                                enabled = enabled,
                            )
                        }) else ({ SettingsChevron() }),
                    )
                }
                TextButton(onClick = { picker = "time:${schedule.times.size}" }, enabled = enabled && schedule.times.size < 12) {
                    Text(stringResource(R.string.trigger_add_time))
                }
            }
        }
    }
    FieldError(invalid, TriggerEditorField.Schedule)
    if (schedule.kind == "daily" || schedule.kind == "interval") {
        val locale = LocalLocale.current.platformLocale
        Text(stringResource(R.string.trigger_days_help), style = MaterialTheme.typography.bodyMedium)
        FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            triggerWeekdays.forEachIndexed { index, day ->
                val selected = day in schedule.days
                FilterChip(
                    selected = selected,
                    onClick = { update(schedule.copy(days = if (selected) schedule.days - day else schedule.days + day)) },
                    label = { Text(DayOfWeek.of(index + 1).getDisplayName(TextStyle.SHORT, locale)) },
                    enabled = enabled,
                )
            }
        }
    }
    picker?.let { target ->
        NativeSchedulePicker(target, schedule, onSelect = {
            update(it)
            picker = null
        }, onDismiss = { picker = null })
    }
}

@Composable
private fun SchedulePickerRow(label: String, value: String, enabled: Boolean, open: () -> Unit) {
    SettingsRow(label, summary = value, onClick = open.takeIf { enabled }, trailing = { SettingsChevron() })
}

@Composable
private fun ZonePicker(selected: String, onSelect: (String) -> Unit, onDismiss: () -> Unit) {
    var query by rememberSaveable { mutableStateOf("") }
    val zones = remember(selected) { (listOf(selected, "UTC") + ZoneId.getAvailableZoneIds().sorted()).distinct() }
    val visible = remember(query, zones) { zones.filter { it.contains(query.trim(), ignoreCase = true) } }
    ReiSheet(onDismiss = onDismiss, title = stringResource(R.string.trigger_time_zone)) {
        ReiTextField(query, { query = it }, stringResource(R.string.trigger_search_time_zones))
        LazyColumn(Modifier.heightIn(max = 360.dp)) {
            items(visible, key = { it }) { zone ->
                SettingsRow(zone, onClick = { onSelect(zone) }, summary = if (zone == selected) stringResource(R.string.settings_selected) else null)
            }
        }
    }
}

@Composable
private fun NativeSchedulePicker(
    target: String,
    schedule: TriggerScheduleDraft,
    onSelect: (TriggerScheduleDraft) -> Unit,
    onDismiss: () -> Unit,
) {
    val context = LocalContext.current
    val apply by rememberUpdatedState(onSelect)
    val dismiss by rememberUpdatedState(onDismiss)
    DisposableEffect(context, target) {
        val index = target.substringAfter("time:", "").toIntOrNull()
        val dialog = if (target == "date") {
            val date = runCatching { LocalDate.parse(schedule.date) }.getOrElse { LocalDate.now() }
            DatePickerDialog(context, { _, year, month, day ->
                apply(schedule.copy(date = LocalDate.of(year, month + 1, day).toString()))
            }, date.year, date.monthValue - 1, date.dayOfMonth)
        } else {
            val value = when (target) {
                "once" -> schedule.onceTime
                "from" -> schedule.from
                "until" -> schedule.until
                else -> index?.let(schedule.times::getOrNull) ?: schedule.times.lastOrNull() ?: "09:00"
            }
            val time = runCatching { LocalTime.parse(value) }.getOrElse { LocalTime.of(9, 0) }
            TimePickerDialog(context, { _, hour, minute ->
                val selected = String.format(Locale.ROOT, "%02d:%02d", hour, minute)
                apply(when (target) {
                    "once" -> schedule.copy(onceTime = selected)
                    "from" -> schedule.copy(from = selected)
                    "until" -> schedule.copy(until = selected)
                    else -> schedule.copy(
                        times = if (index == null || index >= schedule.times.size) schedule.times + selected
                        else schedule.times.mapIndexed { i, original -> if (i == index) selected else original },
                    )
                })
            }, time.hour, time.minute, DateFormat.is24HourFormat(context))
        }
        dialog.setOnDismissListener { dismiss() }
        dialog.show()
        onDispose {
            dialog.setOnDismissListener(null)
            dialog.dismiss()
        }
    }
}
