package dev.rei.android.ui.components.chat

import android.app.DatePickerDialog
import android.app.TimePickerDialog
import android.text.format.DateFormat
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import dev.rei.android.R
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import java.time.LocalDate
import java.time.LocalTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter

private val emailRule = Regex("""^[^\s@]+@[^\s@]+\.[^\s@]+$""")

private fun textValue(value: JsonElement?): String = when (value) {
    null, JsonNull -> ""
    is JsonPrimitive -> value.content
    else -> value.toString()
}

private fun truth(value: JsonElement?): Boolean =
    (((value as? JsonObject)?.get("valid") ?: value) as? JsonPrimitive)
        ?.takeUnless { it.isString }?.booleanOrNull == true

internal fun surfaceErrors(component: JsonObject, data: JsonObject, scope: String): List<String?> =
    (component["@checks"] as? JsonArray).orEmpty().mapNotNull { it as? JsonObject }
        .map { rule -> rule to surfaceValue(rule["condition"], data, scope) }
        .filterNot { (_, result) -> truth(result) }
        .map { (rule, result) ->
            ((rule["message"] ?: (result as? JsonObject)?.get("message")) as? JsonPrimitive)
                ?.takeIf { it.isString }?.content
        }

internal fun surfaceCheckCall(name: String, args: JsonObject?, resolve: (JsonElement?) -> JsonElement?): JsonElement? {
    fun literal(key: String) = args?.get(key) as? JsonPrimitive
    fun matchesBounds(number: Double): Boolean {
        val min = literal("min")?.takeUnless { it.isString }?.content?.toDoubleOrNull()
        val max = literal("max")?.takeUnless { it.isString }?.content?.toDoubleOrNull()
        return !number.isNaN() && (min == null || number >= min) && (max == null || number <= max)
    }
    val value = resolve(args?.get("value"))
    val result = when (name) {
        "required" -> value != null && value !== JsonNull && value != JsonPrimitive("") && value != JsonArray(emptyList())
        "regex" -> {
            val input = textValue(value)
            val pattern = literal("pattern")?.takeIf { it.isString }?.content.orEmpty()
            pattern.length <= 256 && input.length <= 4096 &&
                runCatching { Regex(pattern).containsMatchIn(input) }.getOrDefault(false)
        }
        "length" -> matchesBounds(textValue(value).length.toDouble())
        "numeric" -> {
            val raw = textValue(value)
            val number = when {
                value == null || value === JsonNull || raw.isEmpty() -> Double.NaN
                raw == "true" && value == JsonPrimitive(true) -> 1.0
                raw == "false" && value == JsonPrimitive(false) -> 0.0
                raw.isBlank() -> 0.0
                else -> raw.trim().toDoubleOrNull() ?: Double.NaN
            }
            matchesBounds(number)
        }
        "email" -> emailRule.matches(textValue(value))
        "and" -> (args?.get("values") as? JsonArray)?.all { truth(resolve(it)) } == true
        "or" -> (args?.get("values") as? JsonArray)?.any { truth(resolve(it)) } == true
        "not" -> !truth(value)
        else -> return null
    }
    return JsonPrimitive(result)
}

private val timeFormat = DateTimeFormatter.ofPattern("HH:mm", java.util.Locale.ROOT)

@Composable
internal fun SurfaceDateTime(spec: SurfaceSpec.DateTime, enabled: Boolean, change: (String) -> Unit) {
    val context = LocalContext.current
    val latestChange by rememberUpdatedState(change)
    val today = LocalDate.now()
    val zone = ZoneId.systemDefault()
    val existingDate = runCatching { LocalDate.parse(spec.value.substringBefore('T')) }.getOrNull()
    val existingTime = runCatching { LocalTime.parse(spec.value.substringAfter('T')) }.getOrNull()
    val startDate = existingDate ?: today
    val startTime = existingTime ?: LocalTime.of(9, 0)
    var picker by rememberSaveable { mutableStateOf<String?>(null) }
    var rangeError by remember(spec.value) { mutableStateOf(false) }

    if (spec.label.isNotBlank()) Text(spec.label)
    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        if (spec.date) OutlinedButton(onClick = { picker = "date" }, enabled = enabled) {
            Text(existingDate?.toString() ?: stringResource(R.string.surface_choose_date))
        }
        if (spec.time) OutlinedButton(onClick = { picker = "time" }, enabled = enabled) {
            Text(existingTime?.format(timeFormat) ?: stringResource(R.string.surface_choose_time))
        }
    }
    if (rangeError) Text(stringResource(R.string.surface_date_range), color = MaterialTheme.colorScheme.error)
    DisposableEffect(picker, enabled, context) {
        fun accept(date: LocalDate, time: LocalTime) {
            val next = when {
                spec.date && spec.time -> "${date}T${time.format(timeFormat)}"
                spec.time -> time.format(timeFormat)
                else -> date.toString()
            }
            val allowed = (spec.min.isBlank() || next >= spec.min) && (spec.max.isBlank() || next <= spec.max)
            rangeError = !allowed
            if (allowed) latestChange(next)
        }
        val dialog = if (!enabled) null else when (picker) {
            "date" -> {
                fun boundary(value: String) = runCatching {
                    LocalDate.parse(value.substringBefore('T')).atStartOfDay(zone).toInstant().toEpochMilli()
                }.getOrNull()
                val minimum = boundary(spec.min)
                val maximum = boundary(spec.max)
                val start = startDate.let { date ->
                    val min = runCatching { LocalDate.parse(spec.min.substringBefore('T')) }.getOrNull()
                    val max = runCatching { LocalDate.parse(spec.max.substringBefore('T')) }.getOrNull()
                    if (min != null && date < min) min else if (max != null && date > max) max else date
                }
                DatePickerDialog(context, { _, year, month, day ->
                    accept(LocalDate.of(year, month + 1, day), startTime)
                }, start.year, start.monthValue - 1, start.dayOfMonth).also {
                    if (minimum == null || maximum == null || minimum <= maximum) {
                        if (minimum != null) it.datePicker.minDate = minimum
                        if (maximum != null) it.datePicker.maxDate = maximum
                    }
                }
            }
            "time" -> TimePickerDialog(context,
                { _, hour, minute -> accept(startDate, LocalTime.of(hour, minute)) },
                startTime.hour, startTime.minute, DateFormat.is24HourFormat(context),
            )
            else -> null
        }
        dialog?.setOnDismissListener { picker = null }
        dialog?.show()
        onDispose { dialog?.setOnDismissListener(null); dialog?.dismiss() }
    }
}
