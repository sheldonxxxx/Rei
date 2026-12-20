package dev.rei.android.feature.chat

import dev.rei.android.data.KnowledgeNode
import dev.rei.android.data.MessageMention
import dev.rei.android.data.ReiApi
import dev.rei.android.data.SpaceStatus
import dev.rei.android.data.SpaceSummary
import dev.rei.android.data.SpaceViewKind
import dev.rei.android.data.message
import dev.rei.android.data.updateMentions
import dev.rei.android.feature.agents.agentAccess
import dev.rei.android.ui.components.chat.messageMentionSpans
import dev.rei.android.ui.components.chat.parseMentionQuery
import java.util.Collections
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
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

    @Test
    fun spaceContextChoicesHonorCapabilityAndScope() {
        fun access(value: String) = Json.parseToJsonElement(value).jsonObject.agentAccess()
        val spaces = listOf(space("spc_1", "Trip"), space("spc_2", "Budget"))
        val off = access("""{"capabilities":{"spaces":"off"}}""")
        val read = access("""{"capabilities":{"spaces":"read"}}""")
        val scoped = access("""{"capabilities":{"spaces":"read_write"},"allowedSpaceIds":["spc_1"]}""")
        val none = access("""{"capabilities":{"spaces":"read_write"},"allowedSpaceIds":[]}""")

        assertTrue(contextSpaceChoices(spaces, off).isEmpty())
        val all = contextSpaceChoices(spaces, read)
        assertEquals(listOf("spc_1", "spc_2"), all.map { it.id })
        assertEquals(listOf("Trip", "Budget"), all.map { it.title })
        assertTrue(all.all { it.kind == ContextKind.Space && it.available })
        assertEquals(listOf("spc_1"), contextSpaceChoices(spaces, scoped).map { it.id })
        assertTrue(contextSpaceChoices(spaces, none).isEmpty())
    }

    @Test
    fun composerContextFetchesActiveSpacesWhenSpacesAreAllowed() = runBlocking {
        val paths = Collections.synchronizedList(mutableListOf<String>())
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    paths += request.path.orEmpty()
                    return when {
                        request.path == "/api/agents" -> json("""{"agents":[${agentJson(spaces = "read", allowed = "[\"spc_1\"]")}]}""")
                        request.path == "/api/connectors" -> json("""{"connectors":[]}""")
                        request.path?.startsWith("/api/spaces") == true -> json(
                            """{"spaces":[${spaceJson("spc_1", "Trip", "Pack light")},${spaceJson("spc_2", "Budget", "Track costs")}],"trashedCount":0}""",
                        )
                        else -> MockResponse().setResponseCode(404).setBody("{}")
                    }
                }
            }
            val context = ReiApi(server.url("/").toString(), "token").composerContext("a1", "chat1")
            assertEquals(listOf("spc_1"), context.choices.filter { it.kind == ContextKind.Space }.map { it.id })
            assertEquals("Pack light", context.choices.single { it.kind == ContextKind.Space }.detail)
            assertTrue(paths.contains("/api/spaces?status=active"))
            assertTrue(context.unavailable.isEmpty())
        }
    }

    @Test
    fun composerContextSkipsSpacesWhenOffAndReportsUnavailableOnFailure() = runBlocking {
        val paths = Collections.synchronizedList(mutableListOf<String>())
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    paths += request.path.orEmpty()
                    return when {
                        request.path == "/api/agents" -> json("""{"agents":[${agentJson(spaces = "off")}]}""")
                        request.path == "/api/connectors" -> json("""{"connectors":[]}""")
                        else -> MockResponse().setResponseCode(404).setBody("{}")
                    }
                }
            }
            val context = ReiApi(server.url("/").toString(), "token").composerContext("a1", "chat1")
            assertTrue(context.choices.none { it.kind == ContextKind.Space })
            assertTrue(context.unavailable.isEmpty())
            assertTrue(paths.none { it.startsWith("/api/spaces") })
        }
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse = when {
                    request.path == "/api/agents" -> json("""{"agents":[${agentJson(spaces = "read")}]}""")
                    request.path == "/api/connectors" -> json("""{"connectors":[]}""")
                    request.path?.startsWith("/api/spaces") == true -> MockResponse().setResponseCode(503).setBody("""{"error":{"code":"unavailable","message":"Try again."}}""")
                    else -> MockResponse().setResponseCode(404).setBody("{}")
                }
            }
            val context = ReiApi(server.url("/").toString(), "token").composerContext("a1", "chat1")
            assertTrue(context.choices.none { it.kind == ContextKind.Space })
            assertTrue(ContextKind.Space in context.unavailable)
        }
    }

    @Test
    fun messageJsonDecodesMentionsAndSkipsSpansThatDoNotFit() {
        val payload = """{"id":"m1","sessionId":"s1","runId":null,"role":"user","text":"Open @Trip and @Plan","status":"complete","createdAt":1,"mentions":[
            {"kind":"space","id":"spc_1","label":"Trip","start":5,"end":10},
            {"kind":"page","id":"p1","label":"Plan","start":15,"end":20},
            {"kind":"space","id":"","label":"Blank","start":0,"end":1},
            {"kind":"space","id":"spc_neg","label":"Neg","start":-1,"end":2},
            {"kind":"space","id":"spc_back","label":"Back","start":4,"end":2}
        ]}"""
        val message = Json.parseToJsonElement(payload).jsonObject.message()
        assertEquals(
            listOf(
                MessageMention("space", "spc_1", "Trip", 5, 10),
                MessageMention("page", "p1", "Plan", 15, 20),
            ),
            message.mentions,
        )
        val plain = Json.parseToJsonElement("""{"id":"m2","sessionId":"s1","runId":null,"role":"user","text":"Hi","status":"complete","createdAt":1}""").jsonObject.message()
        assertTrue(plain.mentions.isEmpty())
        // Mentions follow the contract: a list of mention objects, or the message is refused.
        assertThrows(SerializationException::class.java) {
            Json.parseToJsonElement("""{"id":"m3","sessionId":"s1","runId":null,"role":"user","text":"Hi","status":"complete","createdAt":1,"mentions":"nope"}""").jsonObject.message()
        }
    }

    @Test
    fun mentionSpansOnlyMatchExactLabelsAndNeverOverlap() {
        val text = "@Trip and @Plan @Chat"
        val mentions = listOf(
            MessageMention("space", "spc_1", "Trip", 0, 5),
            MessageMention("space", "spc_overlap", "and", 4, 9),
            MessageMention("page", "p_wrong", "Wrong", 10, 15),
            MessageMention("page", "p1", "Plan", 10, 15),
            MessageMention("chat", "c1", "Chat", 16, 21),
            MessageMention("space", "spc_end", "End", 99, 102),
        )
        assertEquals(listOf("spc_1", "p1"), messageMentionSpans(text, mentions).map { it.id })
    }

    private fun json(body: String) = MockResponse().setBody(body).setHeader("Content-Type", "application/json")

    private fun agentJson(spaces: String, allowed: String? = null): String =
        """{"id":"a1","name":"Rei","capabilities":{"knowledge":"off","chatHistory":"off","spaces":"$spaces"}${allowed?.let { ",\"allowedSpaceIds\":$it" }.orEmpty()}}"""

    private fun spaceJson(id: String, title: String, description: String): String =
        """{"id":"$id","title":"$title","description":"$description","tags":[],"status":"active","pinned":false,"pinScheduleJson":null,
            "viewKind":"a2ui","canvasAllowCdn":false,"canvasCdnHosts":[],"revision":1,"lastViewedRevision":1,"hasUnreadChanges":false,
            "taint":[],"pairedAgentId":null,"pairedSessionId":null,"createdAt":1,"updatedAt":1,"trashedAt":null}"""

    private fun space(id: String, title: String) = SpaceSummary(
        id = id, title = title, description = "$title description", tags = emptyList(), status = SpaceStatus.Active,
        pinned = false, pinScheduleJson = null, viewKind = SpaceViewKind.A2ui, canvasAllowCdn = false,
        canvasCdnHosts = emptyList(), revision = 1, lastViewedRevision = 0, hasUnreadChanges = false,
        taint = emptyList(), pairedAgentId = null, pairedSessionId = null, createdAt = 0, updatedAt = 0,
        trashedAt = null,
    )
}
