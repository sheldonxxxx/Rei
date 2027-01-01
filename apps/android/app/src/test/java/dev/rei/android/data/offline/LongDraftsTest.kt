package dev.rei.android.data.offline

import androidx.lifecycle.SavedStateHandle
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class LongDraftsTest {
    @get:Rule
    val temporary = TemporaryFolder()

    private val dir get() = File(temporary.root, "drafts")

    @Test
    fun shortTextIsSavedAsItIsAndLongTextInAFile() {
        val drafts = LongDrafts(dir)
        for (short in listOf("", "hello", "@not-a-file", "=x")) assertEquals(short, drafts.unpack(drafts.pack("a", short)))
        assertFalse(dir.exists())

        val long = "寫".repeat(LongDrafts.MaxSavedChars + 1)
        val packed = drafts.pack("a", long)
        assertTrue("the saved state must stay small", packed.length < 100)
        assertEquals(long, LongDrafts(dir).unpack(packed))

        drafts.remove("a")
        assertEquals("", drafts.unpack(packed))
    }

    @Test
    fun aSavedNameCannotLeaveTheFolder() {
        File(temporary.root, "secret").writeText("no")
        assertEquals("", LongDrafts(dir.apply { mkdirs() }).unpack("@../secret"))
    }

    @Test
    fun longEditorTextStaysOutOfTheSavedState() {
        val handle = SavedStateHandle()
        val body = SavedText(handle, "body", LongDrafts(dir))
        body.value = "short"
        assertEquals("short", handle.get<String>("body"))

        val long = "x".repeat(LongDrafts.MaxSavedChars + 1)
        body.value = long
        assertEquals(long, body.value)
        assertNull(handle.get<String>("body"))

        body.value = null
        assertNull(body.value)
    }
}
