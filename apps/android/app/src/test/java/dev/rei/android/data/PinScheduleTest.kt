package dev.rei.android.data

import java.time.DayOfWeek
import java.time.LocalDate
import java.time.LocalTime
import java.time.ZoneId
import java.time.ZonedDateTime
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class PinScheduleTest {
    private val utc = ZoneId.of("UTC")

    private fun epoch(date: LocalDate, hour: Int, minute: Int = 0): Long =
        ZonedDateTime.of(date, LocalTime.of(hour, minute), utc).toInstant().toEpochMilli()

    @Test
    fun emptyOrMissingScheduleIsAlwaysActive() {
        val now = epoch(LocalDate.of(2026, 3, 16), 12)
        assertTrue(isPinScheduleActive(null, now))
        assertTrue(isPinScheduleActive("", now))
        assertTrue(isPinScheduleActive("   ", now))
        assertTrue(isPinScheduleActive("{}", now))
        assertNull(parsePinSchedule(null))
        assertNull(parsePinSchedule(""))
        assertNull(parsePinSchedule("   "))
        assertEquals(SpacePinSchedule(), parsePinSchedule("{}"))
        assertNull(validatePinScheduleJson(null))
        assertNull(validatePinScheduleJson(""))
        assertNull(validatePinScheduleJson("   "))
        assertNull(validatePinScheduleJson("{}"))
    }

    @Test
    fun weekdayFilteringUsesSundayZeroThroughSaturdaySix() {
        val sunday = LocalDate.of(2026, 3, 15)
        assertEquals(DayOfWeek.SUNDAY, sunday.dayOfWeek)
        for (scheduleDay in 0..6) {
            val schedule = """{"days":[$scheduleDay],"timeZone":"UTC"}"""
            for (offset in 0..6) {
                val date = sunday.plusDays(offset.toLong())
                assertEquals(
                    "day $scheduleDay on ${date.dayOfWeek}",
                    scheduleDay == offset,
                    isPinScheduleActive(schedule, epoch(date, 12)),
                )
            }
        }

        val multipleDays = """{"days":[3,1,1],"timeZone":"UTC"}"""
        assertTrue(isPinScheduleActive(multipleDays, epoch(sunday.plusDays(1), 12)))
        assertFalse(isPinScheduleActive(multipleDays, epoch(sunday.plusDays(2), 12)))
        assertTrue(isPinScheduleActive(multipleDays, epoch(sunday.plusDays(3), 12)))

        val everyDay = """{"days":[],"timeZone":"UTC"}"""
        for (offset in 0..6) {
            assertTrue(isPinScheduleActive(everyDay, epoch(sunday.plusDays(offset.toLong()), 12)))
        }
    }

    @Test
    fun startAndEndDatesAreInclusive() {
        val schedule = """{"startDate":"2026-03-16","endDate":"2026-03-18","timeZone":"UTC"}"""
        assertFalse(isPinScheduleActive(schedule, epoch(LocalDate.of(2026, 3, 15), 23, 59)))
        assertTrue(isPinScheduleActive(schedule, epoch(LocalDate.of(2026, 3, 16), 0, 0)))
        assertTrue(isPinScheduleActive(schedule, epoch(LocalDate.of(2026, 3, 17), 12)))
        assertTrue(isPinScheduleActive(schedule, epoch(LocalDate.of(2026, 3, 18), 23, 59)))
        assertFalse(isPinScheduleActive(schedule, epoch(LocalDate.of(2026, 3, 19), 0, 0)))

        val startsOnly = """{"startDate":"2026-03-16","timeZone":"UTC"}"""
        assertFalse(isPinScheduleActive(startsOnly, epoch(LocalDate.of(2026, 3, 15), 12)))
        assertTrue(isPinScheduleActive(startsOnly, epoch(LocalDate.of(2026, 3, 16), 0, 0)))

        val endsOnly = """{"endDate":"2026-03-18","timeZone":"UTC"}"""
        assertTrue(isPinScheduleActive(endsOnly, epoch(LocalDate.of(2026, 3, 18), 23, 59)))
        assertFalse(isPinScheduleActive(endsOnly, epoch(LocalDate.of(2026, 3, 19), 0, 0)))
    }

    @Test
    fun daytimeAndOvernightWindowsUseHalfOpenMinuteBounds() {
        val day = LocalDate.of(2026, 3, 16)
        val daytime = """{"startTime":"09:00","endTime":"17:00","timeZone":"UTC"}"""
        assertFalse(isPinScheduleActive(daytime, epoch(day, 8, 59)))
        assertTrue(isPinScheduleActive(daytime, epoch(day, 9, 0)))
        assertTrue(isPinScheduleActive(daytime, epoch(day, 16, 59)))
        assertFalse(isPinScheduleActive(daytime, epoch(day, 17, 0)))

        val overnight = """{"startTime":"22:00","endTime":"06:00","timeZone":"UTC"}"""
        assertFalse(isPinScheduleActive(overnight, epoch(day, 21, 59)))
        assertTrue(isPinScheduleActive(overnight, epoch(day, 22, 0)))
        assertTrue(isPinScheduleActive(overnight, epoch(day, 23, 59)))
        assertTrue(isPinScheduleActive(overnight, epoch(day, 0, 0)))
        assertTrue(isPinScheduleActive(overnight, epoch(day, 5, 59)))
        assertFalse(isPinScheduleActive(overnight, epoch(day, 6, 0)))
        assertFalse(isPinScheduleActive(overnight, epoch(day, 12, 0)))

        val startsOnly = """{"startTime":"09:00","timeZone":"UTC"}"""
        assertFalse(isPinScheduleActive(startsOnly, epoch(day, 8, 59)))
        assertTrue(isPinScheduleActive(startsOnly, epoch(day, 23, 59)))

        val endsOnly = """{"endTime":"17:00","timeZone":"UTC"}"""
        assertTrue(isPinScheduleActive(endsOnly, epoch(day, 0, 0)))
        assertFalse(isPinScheduleActive(endsOnly, epoch(day, 17, 0)))
    }

    @Test
    fun ianaTimeZonesAndFallbackConversionControlDateWindowAndWeekday() {
        // 2026-03-16T00:30Z is Monday 09:30 in Tokyo.
        val instant = epoch(LocalDate.of(2026, 3, 16), 0, 30)
        val tokyoMorning = """{"days":[1],"startTime":"09:00","endTime":"10:00","timeZone":"Asia/Tokyo"}"""
        assertTrue(isPinScheduleActive(tokyoMorning, instant))
        assertFalse(isPinScheduleActive(tokyoMorning, epoch(LocalDate.of(2026, 3, 16), 1, 30)))

        // 2026-03-15T16:30Z is Monday 01:30 in Tokyo even though UTC is still Sunday.
        val mondayInTokyo = epoch(LocalDate.of(2026, 3, 15), 16, 30)
        val mondayTokyoWindow = """{"days":[1],"startTime":"00:00","endTime":"02:00","timeZone":"Asia/Tokyo"}"""
        val sundayTokyoWindow = """{"days":[0],"startTime":"00:00","endTime":"02:00","timeZone":"Asia/Tokyo"}"""
        assertTrue(isPinScheduleActive(mondayTokyoWindow, mondayInTokyo))
        assertFalse(isPinScheduleActive(sundayTokyoWindow, mondayInTokyo))

        // The fallback zone applies only when the schedule has no explicit timeZone.
        val withoutZone = """{"days":[1],"startTime":"09:00","endTime":"10:00"}"""
        assertTrue(isPinScheduleActive(withoutZone, instant, "Asia/Tokyo"))
        assertFalse(isPinScheduleActive(withoutZone, instant, "UTC"))
        assertTrue(isPinScheduleActive(tokyoMorning, instant, "UTC"))

        // America/New_York is on daylight time by 2026-03-09: 13:30Z is Monday 09:30 EDT.
        val nyMorning = """{"days":[1],"startTime":"09:00","endTime":"10:00","timeZone":"America/New_York"}"""
        assertTrue(isPinScheduleActive(nyMorning, epoch(LocalDate.of(2026, 3, 9), 13, 30)))
        assertFalse(isPinScheduleActive(nyMorning, epoch(LocalDate.of(2026, 3, 9), 12, 30)))
    }

    @Test
    fun malformedNonEmptyScheduleIsInactiveAndDoesNotParse() {
        val now = epoch(LocalDate.of(2026, 3, 16), 12)
        val malformed = listOf(
            "{not json",
            "[]",
            "null",
            "\"text\"",
            """{"days":[7]}""",
            """{"days":[-1]}""",
            """{"days":[1.5]}""",
            """{"days":["1"]}""",
            """{"days":null}""",
            """{"startTime":"25:00"}""",
            """{"endTime":"9:00"}""",
            """{"startDate":"2026/03/16"}""",
            """{"startDate":"2026-03-20","endDate":"2026-03-10"}""",
            """{"timeZone":"Mars/Olympus"}""",
            """{"timeZone":"   "}""",
            """{"timeZone":123}""",
            """{"startTime":900}""",
        )
        for (json in malformed) {
            assertFalse("expected inactive for $json", isPinScheduleActive(json, now))
            assertNull("expected null parse for $json", parsePinSchedule(json))
        }
    }

    @Test
    fun validatePinScheduleJsonCanonicalizesDaysTimezoneAndRoundTrips() {
        val canonical = validatePinScheduleJson(
            """{"timeZone":" Asia/Tokyo ","endDate":"2026-03-20","days":[3,1,3,0],"startDate":"2026-03-16","endTime":"","startTime":"09:30"}""",
        )
        val expected = """{"days":[0,1,3],"startTime":"09:30","startDate":"2026-03-16","endDate":"2026-03-20","timeZone":"Asia/Tokyo"}"""
        assertEquals(expected, canonical)
        assertEquals(canonical, validatePinScheduleJson(canonical))
        assertEquals(
            SpacePinSchedule(
                days = listOf(0, 1, 3),
                startTime = "09:30",
                startDate = "2026-03-16",
                endDate = "2026-03-20",
                timeZone = "Asia/Tokyo",
            ),
            parsePinSchedule(canonical),
        )
        assertEquals(
            SpacePinSchedule(days = listOf(1, 3), timeZone = "Asia/Tokyo"),
            parsePinSchedule("""{"days":[3,1,3],"timeZone":" Asia/Tokyo "}"""),
        )

        assertNull(validatePinScheduleJson("""{"days":[],"startTime":"","endDate":null,"timeZone":""}"""))
        assertEquals("""{"days":[6]}""", validatePinScheduleJson("""{"days":[6,6]}"""))
        assertEquals("""{"startTime":"00:00"}""", validatePinScheduleJson("""{"startTime":"00:00","unknown":true}"""))
    }

    @Test
    fun validatePinScheduleJsonRejectsInvalidJsonFieldsAndDateOrder() {
        val invalid = listOf(
            "not json",
            "[]",
            "null",
            "true",
            """{"days":[7]}""",
            """{"days":[-1]}""",
            """{"days":[1.5]}""",
            """{"days":"mon"}""",
            """{"days":null}""",
            """{"startTime":"24:00"}""",
            """{"startTime":"9:00"}""",
            """{"endTime":"09:60"}""",
            """{"startDate":"2026-3-16"}""",
            """{"startDate":"2026-03-20","endDate":"2026-03-19"}""",
            """{"timeZone":"Mars/Olympus"}""",
            """{"timeZone":"   "}""",
            """{"timeZone":42}""",
            """{"startTime":1234}""",
        )
        for (json in invalid) {
            assertThrows(IllegalArgumentException::class.java) {
                validatePinScheduleJson(json)
            }
        }
    }

    @Test
    fun anOvernightWindowBelongsToTheDayItStartsOn() {
        val friday = """{"days":[5],"startTime":"22:00","endTime":"06:00","timeZone":"UTC"}"""
        val newYear = LocalDate.of(2027, 1, 1)
        assertFalse("still Thursday night", isPinScheduleActive(friday, epoch(newYear, 1)))
        assertFalse(isPinScheduleActive(friday, epoch(newYear, 21, 59)))
        assertTrue(isPinScheduleActive(friday, epoch(newYear, 23)))
        assertTrue(isPinScheduleActive(friday, epoch(newYear.plusDays(1), 2)))
        assertFalse(isPinScheduleActive(friday, epoch(newYear.plusDays(1), 6)))
        assertFalse(isPinScheduleActive(friday, epoch(newYear.plusDays(1), 23)))

        val nights = """{"startDate":"2026-12-31","endDate":"2027-01-01","startTime":"22:00","endTime":"06:00","timeZone":"UTC"}"""
        assertFalse(isPinScheduleActive(nights, epoch(newYear.minusDays(1), 2)))
        assertTrue(isPinScheduleActive(nights, epoch(newYear, 2)))
        assertTrue(isPinScheduleActive(nights, epoch(newYear.plusDays(1), 2)))
        assertFalse(isPinScheduleActive(nights, epoch(newYear.plusDays(1), 22, 30)))
    }

    @Test
    fun theSameStartAndEndIsTwentyFourHoursFromThatTime() {
        val friday = """{"days":[5],"startTime":"09:00","endTime":"09:00","timeZone":"UTC"}"""
        val day = LocalDate.of(2027, 1, 1)
        assertFalse(isPinScheduleActive(friday, epoch(day, 8, 59)))
        assertTrue(isPinScheduleActive(friday, epoch(day, 9)))
        assertTrue(isPinScheduleActive(friday, epoch(day.plusDays(1), 8, 59)))
        assertFalse(isPinScheduleActive(friday, epoch(day.plusDays(1), 9)))
    }
}
