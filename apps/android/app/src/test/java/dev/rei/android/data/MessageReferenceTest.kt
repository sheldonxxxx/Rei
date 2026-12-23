package dev.rei.android.data

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class MessageReferenceTest {
    @Test
    fun decodesReplyToAndBriefFlagFromApiMessage() {
        val raw = """
            {
              "id": "u2",
              "sessionId": "s1",
              "role": "user",
              "runId": "r2",
              "text": "Follow-up",
              "status": "complete",
              "createdAt": 2,
              "replyTo": {
                "messageId": "a1",
                "role": "assistant",
                "preview": "Original reply"
              },
              "from": {
                "sessionId": "parent",
                "title": "Parent"
              }
            }
        """.trimIndent()
        val msg = Json.parseToJsonElement(raw).jsonObject.message()
        assertEquals(MessageReference("a1", "assistant", "Original reply"), msg.replyTo)
        assertTrue(msg.isBrief)
        assertFalse(msg.canReference())
    }

    @Test
    fun enforcesEligibilityAndFormatsPreviews() {
        val own = Message(id = "u1", role = "user", text = "My question", status = "complete")
        assertTrue(own.canReference())
        assertEquals(MessageReference("u1", "user", "My question"), own.toReference())

        assertFalse(own.copy(status = "pending").canReference())
        assertFalse(own.copy(status = "aborted").canReference())
        assertFalse(own.copy(isBrief = true).canReference())
        assertFalse(own.copy(internal = true).canReference())

        val reply = Message(
            id = "a1",
            role = "assistant",
            text = "# Title\n\nSee **bold**, _italic_, message_id, run_01, and [docs](https://example.com) with `code`.",
            status = "complete",
        )
        assertTrue(reply.canReference())
        assertEquals(
            MessageReference("a1", "assistant", "Title See bold, italic, message_id, run_01, and docs with code."),
            reply.toReference(),
        )
        assertTrue(reply.copy(status = "aborted").canReference())
        assertFalse(reply.copy(status = "streaming").canReference())
        assertFalse(reply.copy(status = "error").canReference())
        assertFalse(reply.copy(text = "   ").canReference())

        val attachmentOnly = reply.copy(text = "", attachments = listOf("a.png", "b.png", "c.png"))
        assertTrue(attachmentOnly.canReference())
        assertEquals("a.png (+2)", attachmentOnly.toReference().preview)

        val longReply = reply.copy(text = "x".repeat(250))
        val preview = longReply.toReference().preview
        assertEquals(200, preview.codePointCount(0, preview.length))
        assertTrue(preview.endsWith("…"))

        assertFalse(Message(id = "n1", role = "notice", text = "Changed", status = "complete").canReference())
        assertFalse(Message(id = "t1", role = "trigger", text = "Cron", status = "complete").canReference())
        assertFalse(Message(id = "r1", role = "report", text = "Done", status = "complete").canReference())
    }
}
