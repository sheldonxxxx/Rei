package dev.rei.android.feature.share

import java.time.ZoneId
import java.time.ZonedDateTime
import java.util.Locale
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ProcessTextTest {
    @Test
    fun blankSelectionsAreRejected() {
        assertNull(parseProcessText(ProcessTextInput("   \n ", readOnly = false)))
        assertNull(parseProcessText(ProcessTextInput(null, readOnly = true)))
    }

    @Test
    fun textIsTrimmedAndReadOnlyIsAccepted() {
        assertEquals("Selected words", parseProcessText(ProcessTextInput("  Selected words\n", readOnly = true)))
    }

    @Test
    fun theInboxBlockQuotesEveryLineAndRecordsTheLocalTime() {
        val at = ZonedDateTime.of(2026, 3, 4, 15, 6, 0, 0, ZoneId.of("UTC"))
        assertEquals(
            "\n\n> first line\n> second line\n— *Clipped Mar 4, 2026, 15:06*",
            clippedBlock("first line\nsecond line", at, Locale.US),
        )
    }
}
