package dev.rei.android.feature.viewer

import org.junit.Assert.assertEquals
import org.junit.Test

class MediaPlaybackTest {
    @Test
    fun playbackTimesUseMinutesAndHours() {
        assertEquals("0:00", formatPlaybackTime(0L))
        assertEquals("0:00", formatPlaybackTime(-500L))
        assertEquals("0:00", formatPlaybackTime(999L))
        assertEquals("0:01", formatPlaybackTime(1_000L))
        assertEquals("1:01", formatPlaybackTime(61_000L))
        assertEquals("59:59", formatPlaybackTime(3_599_000L))
        assertEquals("1:00:00", formatPlaybackTime(3_600_000L))
        assertEquals("1:02:03", formatPlaybackTime(3_723_000L))
    }
}
