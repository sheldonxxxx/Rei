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

/** Sessions and approvals are read with the generated models and mapped to the app's own types. */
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
}
