package dev.rei.android.data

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
}
