package dev.rei.android.data

import java.time.DayOfWeek
import java.time.Instant
import java.time.ZoneId
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.put

/** Scheduled / contextual pinning for Spaces. Mirrors `packages/protocol/src/pin-schedule.ts`. */
enum class PinScheduleField { General, Days, Time, Date, TimeZone }

/** Invalid pin-schedule input; [field] lets the editor attach the message to the right control. */
class PinScheduleValidationException(
    val field: PinScheduleField,
    message: String,
) : IllegalArgumentException(message)

data class SpacePinSchedule(
    /** Days of week, 0 = Sunday .. 6 = Saturday. Empty means every day. */
    val days: List<Int> = emptyList(),
    val startTime: String? = null,
    /** When it is not later than [startTime], the window runs into the next day and belongs to the day it starts on. */
    val endTime: String? = null,
    val startDate: String? = null,
    val endDate: String? = null,
    val timeZone: String? = null,
) {
    fun toJsonString(): String = buildJsonObject {
        if (days.isNotEmpty()) put("days", JsonArray(days.sorted().distinct().map(::JsonPrimitive)))
        startTime?.let { put("startTime", it) }
        endTime?.let { put("endTime", it) }
        startDate?.let { put("startDate", it) }
        endDate?.let { put("endDate", it) }
        timeZone?.let { put("timeZone", it) }
    }.toString()

    fun isEmpty(): Boolean =
        days.isEmpty() && startTime == null && endTime == null && startDate == null && endDate == null && timeZone == null
}

private val pinTimeRe = Regex("^([01]\\d|2[0-3]):([0-5]\\d)$")
private val pinDateRe = Regex("^(\\d{4})-(\\d{2})-(\\d{2})$")

private fun isValidPinTimeZone(tz: String): Boolean = runCatching {
    if (tz.isBlank() || tz.startsWith("+") || tz.startsWith("-")) return false
    ZoneId.of(tz)
    true
}.getOrDefault(false)

private fun normalizePinSchedule(raw: Any?): SpacePinSchedule {
    val obj = raw as? JsonObject ?: throw PinScheduleValidationException(
        PinScheduleField.General,
        "Pin schedule must be a JSON object.",
    )
    val outDays = mutableListOf<Int>()
    val daysElement = obj["days"]
    if (daysElement != null) {
        val array = daysElement as? JsonArray
            ?: throw PinScheduleValidationException(PinScheduleField.Days, "Pin schedule days must be an array of integers 0-6.")
        for (element in array) {
            val primitive = element as? JsonPrimitive
                ?: throw PinScheduleValidationException(
                    PinScheduleField.Days,
                    "Pin schedule day values must be integers between 0 (Sun) and 6 (Sat).",
                )
            if (primitive.isString || primitive === JsonNull) {
                throw PinScheduleValidationException(
                    PinScheduleField.Days,
                    "Pin schedule day values must be integers between 0 (Sun) and 6 (Sat).",
                )
            }
            val value = primitive.doubleOrNull
            if (value == null || value % 1.0 != 0.0 || value < 0.0 || value > 6.0) {
                throw PinScheduleValidationException(
                    PinScheduleField.Days,
                    "Pin schedule day values must be integers between 0 (Sun) and 6 (Sat).",
                )
            }
            outDays += value.toInt()
        }
    }
    fun optionalString(key: String, field: PinScheduleField): String? {
        val element = obj[key] ?: return null
        if (element === JsonNull) return null
        val primitive = element as? JsonPrimitive
            ?: throw PinScheduleValidationException(field, "Pin schedule $key must be a string.")
        if (primitive.isString && primitive.content.isEmpty()) return null
        return primitive.content
    }
    var startTime: String? = null
    var endTime: String? = null
    for (key in listOf("startTime", "endTime")) {
        val value = optionalString(key, PinScheduleField.Time)
        if (value != null) {
            if (!pinTimeRe.matches(value)) {
                throw PinScheduleValidationException(PinScheduleField.Time, "Pin schedule $key must use HH:MM 24-hour format.")
            }
            if (key == "startTime") startTime = value else endTime = value
        }
    }
    var startDate: String? = null
    var endDate: String? = null
    for (key in listOf("startDate", "endDate")) {
        val value = optionalString(key, PinScheduleField.Date)
        if (value != null) {
            if (!pinDateRe.matches(value)) {
                throw PinScheduleValidationException(PinScheduleField.Date, "Pin schedule $key must use YYYY-MM-DD format.")
            }
            if (key == "startDate") startDate = value else endDate = value
        }
    }
    if (startDate != null && endDate != null && startDate > endDate) {
        throw PinScheduleValidationException(PinScheduleField.Date, "Pin schedule startDate cannot be after endDate.")
    }
    val rawZone = obj["timeZone"]
    var timeZone: String? = null
    if (rawZone != null && rawZone !== JsonNull) {
        if (rawZone !is JsonPrimitive || !rawZone.isString) {
            throw PinScheduleValidationException(PinScheduleField.TimeZone, "Pin schedule timeZone must be a valid IANA time zone.")
        }
        if (rawZone.content.isNotEmpty()) {
            val trimmed = rawZone.content.trim()
            if (!isValidPinTimeZone(trimmed)) {
                throw PinScheduleValidationException(PinScheduleField.TimeZone, "Pin schedule timeZone must be a valid IANA time zone.")
            }
            timeZone = trimmed
        }
    }
    return SpacePinSchedule(
        days = outDays.distinct().sorted(),
        startTime = startTime,
        endTime = endTime,
        startDate = startDate,
        endDate = endDate,
        timeZone = timeZone,
    )
}

/** Parses a stored JSON string safely; returns null on empty or invalid input. */
fun parsePinSchedule(json: String?): SpacePinSchedule? {
    if (json.isNullOrBlank()) return null
    return try {
        normalizePinSchedule(Json.parseToJsonElement(json))
    } catch (_: Exception) {
        null
    }
}

/** Validates and canonicalizes a pinScheduleJson payload. Returns null to clear the schedule. */
fun validatePinScheduleJson(json: String?): String? {
    if (json.isNullOrBlank()) return null
    val parsed = try {
        Json.parseToJsonElement(json)
    } catch (_: Exception) {
        throw PinScheduleValidationException(PinScheduleField.General, "pinScheduleJson must be valid JSON.")
    }
    val clean = normalizePinSchedule(parsed)
    return if (clean.isEmpty()) null else clean.toJsonString()
}

private fun pinToMinutes(hhmm: String): Int {
    val parts = hhmm.split(":")
    return parts[0].toInt() * 60 + parts[1].toInt()
}

/** True when a Space has no schedule, or when [nowMs] falls inside its scheduled pin window. */
fun isPinScheduleActive(scheduleJson: String?, nowMs: Long, fallbackTimeZone: String? = null): Boolean {
    if (scheduleJson.isNullOrBlank()) return true
    val schedule = parsePinSchedule(scheduleJson) ?: return false
    val zone = schedule.timeZone?.let { runCatching { ZoneId.of(it) }.getOrNull() }
        ?: fallbackTimeZone?.takeIf(::isValidPinTimeZone)?.let { runCatching { ZoneId.of(it) }.getOrNull() }
        ?: ZoneId.systemDefault()
    val zoned = Instant.ofEpochMilli(nowMs).atZone(zone)
    val weekday = when (zoned.dayOfWeek) {
        DayOfWeek.SUNDAY -> 0
        DayOfWeek.MONDAY -> 1
        DayOfWeek.TUESDAY -> 2
        DayOfWeek.WEDNESDAY -> 3
        DayOfWeek.THURSDAY -> 4
        DayOfWeek.FRIDAY -> 5
        DayOfWeek.SATURDAY -> 6
    }
    val minuteNow = zoned.hour * 60 + zoned.minute
    val start = schedule.startTime?.let(::pinToMinutes)
    val end = schedule.endTime?.let(::pinToMinutes)
    var day = weekday
    var date = zoned.toLocalDate()
    if (start != null && end != null && end <= start) {
        // An overnight window (22:00 to 06:00). The hours after midnight are still the night that began the day before, so
        // the days and dates are tested against that day.
        if (minuteNow < end) {
            day = (weekday + 6) % 7
            date = date.minusDays(1)
        } else if (minuteNow < start) return false
    } else {
        if (start != null && minuteNow < start) return false
        if (end != null && minuteNow >= end) return false
    }

    val ymd = date.toString()
    if (schedule.startDate != null && ymd < schedule.startDate) return false
    if (schedule.endDate != null && ymd > schedule.endDate) return false
    return schedule.days.isEmpty() || day in schedule.days
}
