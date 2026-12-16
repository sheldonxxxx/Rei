package dev.rei.android.feature.viewer

import org.junit.Assert.assertEquals
import org.junit.Test

class AudioPreviewTest {
    @Test
    fun playbackTimesUseMinutesAndHours() {
        assertEquals("0:00", formatAudioTime(0L))
        assertEquals("0:00", formatAudioTime(-500L))
        assertEquals("0:00", formatAudioTime(999L))
        assertEquals("0:01", formatAudioTime(1_000L))
        assertEquals("1:01", formatAudioTime(61_000L))
        assertEquals("59:59", formatAudioTime(3_599_000L))
        assertEquals("1:00:00", formatAudioTime(3_600_000L))
        assertEquals("1:02:03", formatAudioTime(3_723_000L))
    }
}
