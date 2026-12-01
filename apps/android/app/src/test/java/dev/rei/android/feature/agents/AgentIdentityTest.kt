package dev.rei.android.feature.agents

import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class AgentIdentityTest {
    private val saved = AgentIdentity("Assistant", "bot:sprout", "Review the sources.")

    @Test
    fun sendingRestoredInstructionsKeepsTheOtherSettings() {
        val restored = saved.copy(instructions = "  Answer plainly.\nInclude sources.  ")
        assertEquals(
            mapOf("instructions" to JsonPrimitive("Answer plainly.\nInclude sources.")),
            restored.patchFrom(saved).toMap(),
        )
        assertEquals(mapOf("instructions" to JsonPrimitive("")), saved.copy(instructions = "").patchFrom(saved).toMap())
        assertTrue(saved.copy(name = " Assistant ").patchFrom(saved).isEmpty())
    }

    @Test
    fun avatarTextUsesTheServersCodePointLimit() {
        assertTrue(validAvatarText("😀".repeat(8)))
        assertFalse(validAvatarText("😀".repeat(9)))
        assertFalse(validAvatarText("A\tB"))
        assertFalse(validAvatarText("bot:cat"))
    }
}
