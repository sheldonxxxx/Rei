package dev.rei.android.data

import kotlin.coroutines.coroutineContext
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.test.TestCoroutineScheduler
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class DeviceLocationProviderTest {
    @Test
    fun roundCoarseRoundsToTwoDecimalsAndEnforcesMinimumAccuracy() {
        val rounded = roundCoarseLocation(
            LocationFix(
                latitude = 35.658034,
                longitude = 139.701636,
                accuracyMeters = 22.0,
                capturedAt = 1_700_000_000_000L,
                precision = "fine",
            ),
        )
        assertEquals(35.66, rounded.latitude, 0.0001)
        assertEquals(139.70, rounded.longitude, 0.0001)
        assertTrue(rounded.accuracyMeters >= 1000.0)
        assertEquals("coarse", rounded.precision)
    }

    @Test
    fun formatsSummaryAndWireJson() {
        val fine = LocationFix(35.658034, 139.701636, 25.0, 1_700_000_000_000L, "fine")
        assertEquals("Location · ~25m", fine.formatSummary())
        val json = fine.toWireJson()
        assertEquals("fine", json["precision"]?.toString()?.trim('"'))
    }

    private suspend fun fix(vararg answers: Pair<Long, Int?>): Pair<Int?, Long> = coroutineScope {
        val time = coroutineContext[TestCoroutineScheduler]!!
        val started = time.currentTime
        val fix = firstGoodFix(answers.toList(), timeoutMs = 12_000, graceMs = 4_000, good = { it <= 50 }, better = compareBy<Int> { it }) { (after, meters) ->
            delay(after)
            meters ?: throw IllegalStateException("off")
        }
        fix to time.currentTime - started
    }

    @Test
    fun asksEveryProviderAtOnceSoASilentGpsDoesNotHoldUpWifi() = runTest {
        assertEquals("GPS never answers, Wi-Fi is good", 30 to 300L, fix(60_000L to 5, 300L to 30))
        assertEquals("a rough fix waits a moment for a better one", 8 to 2_300L, fix(2_300L to 8, 300L to 900))
        assertEquals("but not for long", 900 to 4_300L, fix(60_000L to 5, 300L to 900))
        assertEquals("one that fails counts as no answer", 900 to 300L, fix(0L to null, 300L to 900))
        assertEquals(null to 12_000L, fix(60_000L to 5, 60_000L to 30))
        assertEquals(null to 0L, fix())
    }
}
