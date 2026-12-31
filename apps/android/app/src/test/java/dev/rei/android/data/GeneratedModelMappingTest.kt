package dev.rei.android.data

import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/** Sessions, approvals and messages are read with the generated models and mapped to the app's own types. */
class GeneratedModelMappingTest {
    private fun json(text: String): JsonObject = Json.parseToJsonElement(text).jsonObject

    private fun session(forkedFrom: String = "null", browser: String = "null", extra: String = "") = json(
        """{"id":"s1","agentId":"a","origin":"fork","pinned":true,"title":"Plan","status":"idle","preview":"p",
           "parentSessionId":"p1","forkedFrom":$forkedFrom,"depth":1,"profile":"relaxed","taint":[],
           "pendingApprovals":2,"unread":3,"browser":$browser,"createdAt":1.5e12,"updatedAt":1.6e12$extra}""",
    )

    @Test
    fun sessionMapsCountsTimesProfileAndBrowser() {
        val plain = session(extra = ""","hideInList":true,"addedLater":1""").session()
        assertEquals(3, plain.unread)
        assertEquals(2, plain.pendingApprovals)
        assertEquals(1_600_000_000_000L, plain.updatedAt)
        assertEquals(ChatProfile.Standard, plain.profile)
        assertEquals("p1", plain.parentId)
        assertEquals(ForkKind.Branched, plain.forkKind)
        assertTrue(plain.pinned && plain.hideInList)
        assertFalse(plain.hasBrowser)

        val browsing = session(
            browser = """{"url":"https://x.test","title":"X","takeover":{"id":"t","sessionId":"s1","requestedBy":"agent",
              "reason":null,"status":"pending","url":null,"title":null,"note":null,"createdAt":1,"endedAt":null}}""",
        ).session()
        assertTrue(browsing.hasBrowser && browsing.takeoverPending)
    }

    @Test
    fun forkPointDecidesWhereTheChatCameFrom() {
        fun kind(point: String) = session(forkedFrom = point).session()
        assertEquals(ForkKind.Forked, kind("""{"sessionId":"f","messageId":"m","stepId":"st"}""").forkKind)
        assertEquals(ForkKind.Edited, kind("""{"sessionId":"f","messageId":"m","edited":true}""").forkKind)
        assertEquals(ForkKind.Retried, kind("""{"sessionId":"f","messageId":"m","edited":true,"retried":true}""").forkKind)
        val branched = kind("""{"sessionId":"f","messageId":"m"}""")
        assertEquals(ForkKind.Branched, branched.forkKind)
        assertEquals("f", branched.parentId)
        assertEquals("f", branched.forkedFromSessionId)
    }

    @Test
    fun aSessionMissingARequiredFieldIsRefused() {
        val missingDepth = json(session().toString().replace("\"depth\":1,", ""))
        assertThrows(SerializationException::class.java) { missingDepth.session() }
    }

    @Test
    fun approvalMapsNumbersAndOptionalFields() {
        val approval = json(
            """{"id":"ap","number":7,"sessionId":"s1","sessionTitle":"Plan","agentId":"a","tool":"send","connector":"mail",
               "operation":"send","actionClass":"send","destination":null,"summary":"Send it","argsPreview":"{}",
               "taint":["external"],"lengths":["once","session"],"status":"pending","createdAt":10,"expiresAt":20.0,
               "decidedAt":null,"grantExpiresAt":30}""",
        ).approval()
        assertEquals(7, approval.number)
        assertEquals(20L, approval.expiresAt)
        assertEquals(30L, approval.grantExpiresAt)
        assertEquals(listOf("once", "session"), approval.lengths)
        assertFalse(approval.resumesTool)
        assertEquals(null, approval.decidedAt)
    }

    private fun message(extra: String = "") = json(
        """{"id":"m1","sessionId":"s1","role":"assistant","runId":"r1","text":"Done","status":"complete",
           "createdAt":1.5e12,"finishedAt":1.6e12$extra}""",
    )

    @Test
    fun messageMapsTimesFlagsAttachmentsAndActions() {
        val plain = message(""","forkable":true,"steer":false,"addedLater":1""").message()
        assertEquals(1_500_000_000_000L, plain.createdAt)
        assertEquals(1_600_000_000_000L, plain.finishedAt)
        assertEquals("r1", plain.runId)
        assertTrue(plain.forkable)
        assertFalse(plain.steer)
        assertFalse(plain.editable || plain.internal)
        val steering = message(""","steer":true""").message()
        assertTrue(steering.steer)

        val full = message(
            ""","attachments":[{"id":"a1","fileId":"f1","versionId":"v1","name":"Plan.md","mediaType":"text/markdown","size":12},
               {"id":"a2","name":"Gone.md","mediaType":"text/markdown","size":3,"unavailable":"Not in export"}],
               "error":{"code":"faulted","message":"It stopped."},
               "takeover":{"id":"t","sessionId":"s1","requestedBy":"agent","reason":"Sign in","status":"pending","url":null,
                 "title":"Login","note":null,"createdAt":1,"endedAt":null},
               "surfaceAction":{"surfaceId":"sf","revision":2,"componentId":"go","name":"submit"},
               "selectedSkills":[{"id":"sk","version":3,"name":"Trip"}],
               "versions":{"index":2,"count":3},
               "parts":[{"type":"text","text":"Hi","at":5},{"type":"surface","surface":{"id":"x"}},{"type":"future"}]""",
        ).message()
        assertEquals(listOf("Plan.md", "Gone.md"), full.attachments)
        assertEquals(listOf(AttachmentRef("f1", "v1", "Plan.md", 12, mediaType = "text/markdown")), full.fileReferences)
        assertEquals(ReplyError("faulted", "It stopped."), full.error)
        assertEquals(TakeoverInfo("t", "pending", "Sign in", "Login", null), full.takeover)
        assertEquals("sf" to "go", full.surfaceAction)
        assertEquals(listOf(SkillOption("sk", "Trip", "", 3)), full.skills)
        assertEquals(MessageVersions(2, 3), full.versions)
        assertEquals(2, full.parts.size)
        assertEquals(MessagePart.Text("Hi", 5), full.parts.first())
    }

    @Test
    fun aMessageMissingARequiredFieldIsRefused() {
        assertThrows(SerializationException::class.java) {
            json("""{"id":"m1","role":"assistant","runId":null,"text":"","status":"complete","createdAt":1}""").message()
        }
    }
}
