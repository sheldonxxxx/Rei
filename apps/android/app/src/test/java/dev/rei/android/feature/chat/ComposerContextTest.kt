package dev.rei.android.feature.chat

import dev.rei.android.data.KnowledgeNode
import dev.rei.android.data.MessageMention
import dev.rei.android.data.updateMentions
import dev.rei.android.feature.agents.agentAccess
import dev.rei.android.ui.components.chat.parseMentionQuery
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ComposerContextTest {
    @Test
    fun textEditsTrackUtf16OffsetsAndRemoveOnlyReferencesTheyTouch() {
        val draft = "@Plan and @Notes"
        val mentions = listOf(
            MessageMention("page", "p", "Plan", 0, 5),
            MessageMention("chat", "c", "Notes", 10, 16),
        )
        val prefixed = "🗺 $draft"
        assertEquals(listOf(3 to 8, 13 to 19), updateMentions(draft, prefixed, mentions).map { it.start to it.end })
        assertEquals(listOf(mentions.last().at(-1)), updateMentions(draft, "@Pan and @Notes", mentions))
    }

    @Test
    fun atCompletionFindsTheCaretAndSkipsFormatsThatAlreadyHaveAReference() {
        assertEquals("packing list", parseMentionQuery("Read @packing list next", 18, emptyList())?.query)
        assertNull(parseMentionQuery("rei@example.com", 15, emptyList()))
        assertNull(parseMentionQuery("@Plan", 5, listOf(MessageMention("page", "p", "Plan", 0, 5))))
    }

    @Test
    fun pageContextHonorsInheritedScopeAndAccessLevel() {
        fun node(id: String, parent: String?) = KnowledgeNode(id, parent, id, "", 0, "", false, false, false, 0, null)
        val tree = ContextKnowledgeScope(listOf(node("root", null), node("child", "root"), node("excluded", null)))
        fun access(value: String) = Json.parseToJsonElement(value).jsonObject.agentAccess()
        val scoped = access("""{"capabilities":{"knowledge":"read"},"allowedKnowledgePageIds":["root"]}""")
        assertTrue(tree.canRead(scoped, "child"))
        assertFalse(tree.canRead(scoped, "excluded"))
        assertFalse(tree.canRead(access("""{"capabilities":{"knowledge":"off"}}"""), "root"))
    }
}
