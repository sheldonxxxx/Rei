package dev.rei.android.ui.components.chat

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertSame
import org.junit.Test

class SurfaceDraftsTest {
    private fun data(name: String) = JsonObject(mapOf("name" to JsonPrimitive(name)))

    @Test
    fun keepsTheAnswersOfARevisionUntilAnotherOneComes() {
        val drafts = SurfaceDrafts()
        val draft = drafts.get("s1", 1, data(""))
        draft.data = data("Ana")
        draft.step = 2

        assertSame(draft, drafts.get("s1", 1, data("")))
        assertNotSame(draft, drafts.get("s2", 1, data("")))
        val next = drafts.get("s1", 2, data("Bo"))
        assertEquals(data("Bo") to 0, next.data to next.step)
        assertEquals("the same revision with other values", data("Cy"), drafts.get("s1", 2, data("Cy")).data)
    }
}
