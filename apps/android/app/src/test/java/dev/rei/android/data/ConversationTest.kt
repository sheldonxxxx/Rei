package dev.rei.android.data

import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test

class ConversationTest {
    @Test
    fun patchReordersUpsertsRemovesAndClearsHistoryCursor() {
        val state = ConversationStream()
        state.apply("snapshot", json(
            """{"epoch":"e","rev":0,"view":{"version":2,"session":$SessionJson,"items":[${item("one")},${item("two")}],"before":"older","runs":[],"live":{"runId":null}}}""",
        ))
        val update = state.apply("patch", json(
            """{"epoch":"e","rev":1,"upsert":[${item("two", "updated", finishedAt = 10)},${item("three")}],"remove":["one"],"order":["three","missing","two"],"before":null}""",
        )) as SessionEvent.Updated
        assertEquals(listOf("three", "two"), update.detail.messages.map { it.id })
        assertEquals("updated", update.detail.messages.last().text)
        assertEquals(10L, update.detail.messages.last().finishedAt)
        assertNull(update.detail.messages.first().finishedAt)
        assertNull(update.detail.before)
        assertNull(state.apply("patch", json("""{"epoch":"another","rev":2}""")))
    }

    @Test
    fun triggerMessagesDecodeOnHistoryAndStayUniqueAcrossUpdatesAndReconnect() {
        val reminder = triggerItem("reminder", "notify", "Take an umbrella")
        val result = triggerItem("result", "report", "Rain after lunch", source = "source-session")
        val history = json("""{"session":$SessionJson,"messages":[$reminder,$result],"runs":[]}""")
            .conversation("messages").detail().messages
        assertEquals(TriggerMessage(TriggerMessage.Kind.Notify, "t1", "Weather check", null, "Take an umbrella"), history.first().trigger)
        assertEquals(TriggerMessage(TriggerMessage.Kind.Report, "t1", "Weather check", "source-session", "Rain after lunch"), history.last().trigger)

        val stream = ConversationStream()
        val snapshot = json("""{"epoch":"e","rev":0,"view":{"session":$SessionJson,"items":[$result],"runs":[]}}""")
        stream.apply("snapshot", snapshot)
        val failure = triggerItem("result", "failed", "Could not check the forecast", source = "source-session")
        val updated = stream.apply("patch", json("""{"epoch":"e","rev":1,"upsert":[$failure]}""")) as SessionEvent.Updated
        assertEquals(listOf("result"), updated.detail.messages.map(Message::id))
        assertEquals(TriggerMessage.Kind.Failed, updated.detail.messages.single().trigger?.kind)
        val reconnected = stream.apply("snapshot", snapshot) as SessionEvent.Updated
        assertEquals(history.last(), reconnected.detail.messages.single())
    }

    @Test
    fun unknownOrIncompleteTriggerMetadataDoesNotBreakTheTranscript() {
        assertNull(json(triggerItem("future", "unknown", "Ignore")).message().trigger)
        // The contract requires every trigger field, so an incomplete one is refused with the message.
        assertThrows(SerializationException::class.java) {
            json("""{"id":"m","sessionId":"s1","runId":null,"role":"trigger","text":"Raw input","status":"complete","createdAt":5,"trigger":{"kind":"report"}}""").message()
        }
    }

    @Test
    fun workerReportPreservesDetailsAcrossHistoryAndStreamUpdates() {
        val item = """{"id":"report","sessionId":"s1","runId":null,"role":"report","text":"Worker status","status":"complete","createdAt":5,
            "report":{"title":"Research flight options","outcome":"completed","summary":"Two routes","sessionId":"worker",
                "resultChars":30,"files":[{"id":"f1","fileId":"file","versionId":"v2","name":"Routes.md","mediaType":"text/markdown","size":18},
                {"id":"f2","name":"Old notes.md","mediaType":"text/markdown","size":0,"unavailable":"Not in export"}],"memorySuggestions":[
                    {"id":"ms1","op":"replace","doc":"profile","agentId":null,"lineId":"l1","current":"Morning flights","text":"Evening flights",
                    "sessionId":"worker","status":"reported","createdAt":4,"reportedAt":5}]}}"""
        val report = json(item).message().report!!
        assertEquals("worker", report.sessionId)
        assertEquals(30, report.resultChars)
        assertEquals(AttachmentRef("file", "v2", "Routes.md", 18, mediaType = "text/markdown"), report.files.first().reference)
        assertEquals(ReportFile("Old notes.md", null, "Not in export"), report.files.last())
        assertEquals(ReportMemorySuggestion(ReportMemorySuggestion.Operation.Replace, true, "Morning flights", "Evening flights"), report.memorySuggestions.single())

        val stream = ConversationStream()
        val snapshot = json("""{"epoch":"e","rev":0,"view":{"session":$SessionJson,"items":[$item],"runs":[]}}""")
        stream.apply("snapshot", snapshot)
        val failure = item.replace("\"completed\"", "\"failed\"")
        val update = stream.apply("patch", json("""{"epoch":"e","rev":1,"upsert":[$failure]}""")) as SessionEvent.Updated
        assertEquals("report", update.detail.messages.single().id)
        assertEquals(WorkerReport.Outcome.Failed, update.detail.messages.single().report?.outcome)
        val reconnect = stream.apply("snapshot", snapshot) as SessionEvent.Updated
        assertEquals(report, reconnect.detail.messages.single().report)

        val minimal = json("""{"id":"m","sessionId":"s1","runId":null,"role":"report","text":"","status":"complete","createdAt":5,"report":{"outcome":"cancelled","title":"Research","summary":"","sessionId":""}}""").message()
        assertEquals(WorkerReport("Research", WorkerReport.Outcome.Cancelled, ""), minimal.report)
    }

    private fun json(value: String) = Json.parseToJsonElement(value).jsonObject

    private fun item(id: String, text: String = id, finishedAt: Long? = null) =
        """{"id":"$id","sessionId":"s1","runId":null,"role":"assistant","text":"$text","status":"complete","createdAt":5,"finishedAt":$finishedAt}"""

    private fun triggerItem(id: String, kind: String, text: String, source: String? = null): String {
        val sourceJson = source?.let { "\"$it\"" } ?: "null"
        return """{"id":"$id","sessionId":"s1","runId":null,"role":"trigger","text":"$text","status":"complete","createdAt":5,"trigger":{"kind":"$kind","triggerId":"t1","triggerName":"Weather check","triggerRunId":null,"sessionId":$sourceJson,"text":"$text"}}"""
    }

    private companion object {
        const val SessionJson = """{"id":"s1","agentId":"a","origin":"user","pinned":false,"title":"Chat","status":"idle","preview":"","parentSessionId":null,"forkedFrom":null,"depth":0,"profile":"standard","taint":[],"pendingApprovals":0,"unread":0,"browser":null,"createdAt":1,"updatedAt":1}"""
    }
}
