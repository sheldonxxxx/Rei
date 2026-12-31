package dev.rei.android.feature.chat

import dev.rei.android.data.Message
import dev.rei.android.data.MessagePart
import dev.rei.android.data.ReiApproval
import dev.rei.android.data.ReplyError
import dev.rei.android.data.RunFailure
import dev.rei.android.data.RunTrace
import dev.rei.android.data.Session
import dev.rei.android.data.SessionDetail
import dev.rei.android.data.TraceStep
import dev.rei.android.data.TriggerMessage
import dev.rei.android.data.WorkerReport
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TranscriptTest {
    private fun user(id: String, text: String = "hi") = Message(id, "user", text, "complete")
    private fun reply(id: String, run: String? = null, text: String = "answer", status: String = "complete") =
        Message(id, "assistant", text, status, runId = run)

    private fun approval(id: String, run: String?) = Message(
        id, "system", "", "complete", runId = run,
        approval = ReiApproval(
            "ap-$id", 1, "s", "Chat", "tool", "connector", "op", "write", null, "Do it", "{}",
            listOf("once"), "pending", emptyList(), 0, null, null, false, null,
        ),
    )

    private fun decided(id: String, run: String?, at: Long = 0) =
        approval(id, run).let { it.copy(approval = it.approval!!.copy(status = "approved", createdAt = at)) }

    private fun run(id: String, trigger: String?, status: String = "completed") = RunTrace(
        id, status, trigger,
        listOf(TraceStep("st-$id", "tool.call", "ok", 0, 10, false, "t", null, null, null, null, null, null, null, null, null, null, null)),
        100, 0,
    )

    private fun keys(items: List<TranscriptItem>) = items.map { it.key }

    @Test
    fun activityFollowsItsTriggerAndPrecedesTheReply() {
        val items = buildTranscript(listOf(user("u1"), reply("a1", "r1")), listOf(run("r1", "u1")), null, false)
        assertEquals(listOf("u1", "run:r1", "a1"), keys(items))
    }

    @Test
    fun repliesUseThroughputFromTheirOwnRunEvenWithoutActivity() {
        val replies = listOf(reply("a1", "r1"), reply("a2", "r2"))
        val traces = listOf(run("r1", null).copy(steps = emptyList(), outputTokensPerSecond = 84.3))
        val items = buildTranscript(replies, traces, null, false).filterIsInstance<TranscriptItem.Reply>()
        assertEquals(84.3, items.first().outputTokensPerSecond)
        assertNull(items.last().outputTokensPerSecond)
    }

    @Test
    fun homeResultsUseStableMessageKeysInReadingOrder() {
        val events = TriggerMessage.Kind.entries.map { kind ->
            Message(kind.name, "trigger", "Update", "complete", trigger = TriggerMessage(kind, "t1", "Weather", null, "Update"))
        }
        val messages = listOf(user("u1")) + events + reply("a1")
        for (detail in listOf(false, true)) {
            val items = buildTranscript(messages, emptyList(), null, false, showDetails = detail)
            assertEquals(listOf("u1", "Notify", "Report", "Failed", "Paused", "a1"), keys(items))
            assertTrue(items.filterIsInstance<TranscriptItem.Trigger>().none { it.startsReply })
        }
    }

    @Test
    fun aLiveTriggerUpdateWinsOverTheSameItemInAnOlderPage() {
        val previous = TriggerMessage(TriggerMessage.Kind.Report, "t1", "Weather", null, "Earlier forecast")
        val saved = Message("event", "trigger", previous.text, "complete", trigger = previous)
        val updated = saved.copy(trigger = previous.copy(text = "Updated forecast", sessionId = "source"))
        val session = Session(id = "home", agentId = "agent", title = "Home", preview = "", origin = "home", status = "idle", unread = 0)
        val state = ChatUiState(older = listOf(saved), detail = SessionDetail(session, listOf(updated), null, false))
        val card = buildTranscript(state.messages, emptyList(), null, false).single() as TranscriptItem.Trigger
        assertEquals("event", card.key)
        assertEquals("Updated forecast", card.trigger.text)
        assertEquals("source", card.trigger.sessionId)
    }

    @Test
    fun aBackgroundInputGetsOnlyTheDetailRowWhileItsActivityAndReplyStayInOrder() {
        val payload = TriggerMessage(TriggerMessage.Kind.Report, "t1", "Weather", "source", "Raw input")
        val input = Message("event", "trigger", "Raw input", "complete", runId = "r1", trigger = payload)
        val messages = listOf(user("u1"), input, reply("a1", "r1"))
        val runs = listOf(run("r1", "event"))
        assertEquals(listOf("u1", "run:r1", "a1"), keys(buildTranscript(messages, runs, null, false)))
        val detail = buildTranscript(messages, runs, null, false, showDetails = true)
        assertEquals(listOf("u1", "event", "run:r1", "a1"), keys(detail))
        val row = detail.filterIsInstance<TranscriptItem.Trigger>().single()
        assertTrue(row.startsReply)
        assertEquals("source", row.trigger.sessionId)
    }

    @Test
    fun workerOutcomesKeepTheirOrderAndAreSeparateFromTheHomeAgentReplyInBothModes() {
        val complete = WorkerReport("Find train times", WorkerReport.Outcome.Completed, "Three trains", "worker")
        val failed = WorkerReport("Check fares", WorkerReport.Outcome.Failed, "Prices unavailable")
        val messages = listOf(
            user("ask"),
            Message("complete", "report", "Status", "complete", runId = "reaction", report = complete),
            reply("reaction-reply", "reaction"),
            Message("failed", "report", "Status", "complete", report = failed),
        )
        for (detail in listOf(false, true)) {
            val transcript = buildTranscript(messages, listOf(run("reaction", "complete")), null, false, showDetails = detail)
            assertEquals(listOf("ask", "complete", "run:reaction", "reaction-reply", "failed"), keys(transcript))
            assertEquals(listOf(complete, failed), transcript.filterIsInstance<TranscriptItem.Report>().map { it.report })
            assertNull(transcript.filterIsInstance<TranscriptItem.Reply>().single().retryOf)
        }
    }

    @Test
    fun simpleHomeHidesWorkerCardsAndDismissedActivityAndKeepsTheResultLink() {
        val report = WorkerReport("Check fares", WorkerReport.Outcome.Completed, "Three options", "worker", resultId = "a:worker")
        val messages = listOf(
            Message("result", "report", "Worker finished", "complete", runId = "r1", report = report),
            reply("a1", "r1"),
            Message("quiet", "report", "Worker finished", "complete", runId = "r2", report = report),
        )
        val runs = listOf(run("r1", "result"), run("r2", "quiet").copy(dismissed = true))
        val simple = buildTranscript(messages, runs, null, false, home = true)
        assertEquals(listOf("run:r1", "a1"), keys(simple))
        assertEquals(report, simple.filterIsInstance<TranscriptItem.Reply>().single().workerResult)
        val details = buildTranscript(messages, runs, null, false, showDetails = true, home = true)
        assertEquals(listOf("result", "run:r1", "a1", "quiet", "run:r2"), keys(details))
    }

    @Test
    fun anApprovalSitsAboveAReplyThatOnlyHasItsAnswer() {
        val messages = listOf(user("u1"), decided("p1", "r1"), reply("a1", "r1"))
        val items = buildTranscript(messages, emptyList(), null, false)
        assertEquals(listOf("u1", "p1", "a1"), keys(items))

        // Decided after later chatter, it still sits right above its reply.
        val later = listOf(user("u1"), decided("p1", "r1"), Message("n", "compaction", "", "complete"), reply("a1", "r1"))
        assertEquals(listOf("u1", "notice:n", "p1", "a1"), keys(buildTranscript(later, emptyList(), null, false)))
    }

    @Test
    fun anApprovalSitsBetweenTheUpdatesAroundIt() {
        val one = MessagePart.Text("One", 1)
        val two = MessagePart.Text("Two", 3)
        val running = reply("a1", "r1", text = "One", status = "streaming").copy(parts = listOf(one))
        // Just decided: the card is under what was written so far.
        assertEquals(listOf("u1", "a1", "p1", "thinking"), keys(buildTranscript(listOf(user("u1"), running, decided("p1", "r1", 2)), emptyList(), null, true)))

        val done = reply("a1", "r1", text = "One\n\nTwo").copy(parts = listOf(one, two), forkable = true, finishedAt = 9)
        val items = buildTranscript(listOf(user("u1"), done, decided("p1", "r1", 2)), emptyList(), null, false)
        assertEquals(listOf("u1", "a1", "p1", "a1~1"), keys(items))
        val (head, tail) = items.filterIsInstance<TranscriptItem.Reply>()
        assertEquals(listOf(one), head.message.parts)
        assertTrue(head.continues && !head.message.forkable && !head.isLast)
        assertEquals(listOf(two), tail.message.parts)
        assertTrue(!tail.continues && tail.message.forkable && tail.isLast)
        assertEquals(done, tail.whole)
    }

    @Test
    fun anApprovalWaitingForAnAnswerIsAlwaysLast() {
        val done = reply("a1", "r1", text = "One\n\nTwo").copy(parts = listOf(MessagePart.Text("One", 1), MessagePart.Text("Two", 3)))
        val messages = listOf(user("u1"), done, approval("p1", "r1"), user("u2"))
        assertEquals(listOf("u1", "a1", "u2", "p1"), keys(buildTranscript(messages, emptyList(), null, true)))

        // Requests decided together stay there until every one is answered.
        val group = listOf(decided("p1", "r1", 2), approval("p2", "r1")).map { it.copy(approval = it.approval!!.copy(groupId = "g")) }
        assertEquals(listOf("u1", "a1", "p1", "p2"), keys(buildTranscript(listOf(user("u1"), done) + group, emptyList(), null, true)))
    }

    @Test
    fun theLastReplyIsMarkedForRetryAndKnowsItsMessage() {
        val items = buildTranscript(listOf(user("u1"), reply("a1"), user("u2"), reply("a2")), emptyList(), null, false)
        val replies = items.filterIsInstance<TranscriptItem.Reply>()
        assertEquals(listOf(false, true), replies.map { it.isLast })
        assertEquals("u2", replies.last().retryOf?.id)
    }

    @Test
    fun theReplyBeingWrittenIsDrawnOnce() {
        val messages = listOf(user("u1"), reply("a1", "r1", text = "partial", status = "streaming"))
        val items = buildTranscript(messages, listOf(run("r1", "u1", "running")), null, true)
        assertEquals(listOf("u1", "run:r1", "a1"), keys(items))
    }

    @Test
    fun thinkingShowsUntilTheReplyHasSomethingToSay() {
        val empty = buildTranscript(listOf(user("u1"), reply("a1", "r1", text = "", status = "streaming")), emptyList(), null, true)
        assertEquals(listOf("u1", "thinking"), keys(empty))
        val thinking = buildTranscript(listOf(user("u1")), emptyList(), null, true)
        assertTrue(thinking.last() is TranscriptItem.Thinking)
        val idle = buildTranscript(listOf(user("u1"), reply("a1")), emptyList(), null, false)
        assertTrue(idle.last() is TranscriptItem.Reply)
    }

    @Test
    fun thinkingStaysAwayWhileAReplyIsWrittenAboveAQueuedMessage() {
        val messages = listOf(user("u1"), reply("a1", "r1", text = "partial", status = "streaming"), user("u2"))
        assertEquals(listOf("u1", "a1", "u2"), keys(buildTranscript(messages, emptyList(), null, true)))
    }

    @Test
    fun thinkingNeverShowsWhileAnApprovalWaits() {
        // The approval is last: nothing is thinking, the run waits for the owner.
        val atEnd = buildTranscript(listOf(user("u1"), approval("p1", "r1")), emptyList(), null, true)
        assertTrue(atEnd.none { it is TranscriptItem.Thinking })
        // An older approval is still pending when another message is sent after it.
        val older = buildTranscript(listOf(user("u1"), approval("p1", "r1"), user("u2")), emptyList(), null, true)
        assertTrue(older.none { it is TranscriptItem.Thinking })
        // Once it is decided, the run is thinking again.
        val decided = Message("p1", "system", "", "complete", runId = "r1", approval = approval("p1", "r1").approval!!.copy(status = "approved"))
        val after = buildTranscript(listOf(user("u1"), decided), emptyList(), null, true)
        assertTrue(after.last() is TranscriptItem.Thinking)
    }

    @Test
    fun anUnsentMessageShowsAfterTheTranscriptWithoutThinking() {
        val send = PendingSend("req", "later")
        val items = buildTranscript(listOf(user("u1"), reply("a1")), emptyList(), send, true)
        assertEquals("pending:req", items.last().key)
        assertEquals(1, items.count { it is TranscriptItem.Pending })
        assertTrue(items.none { it is TranscriptItem.Thinking })
    }

    @Test
    fun aLiveRunWhoseMessageIsOffScreenStillShowsItsActivity() {
        val items = buildTranscript(listOf(reply("a0")), listOf(run("r9", "gone", "running")), null, true)
        assertTrue(items.any { it.key == "run:r9" })
    }

    @Test
    fun blankRepliesAndFailuresAreShownOnlyWhenThereIsSomethingToSay() {
        val items = buildTranscript(
            listOf(
                user("u1"),
                reply("empty", text = ""),
                reply("file-only", text = "").copy(attachments = listOf("report.pdf")),
                reply("bad", text = "", status = "error"),
                reply("cut", text = "", status = "aborted"),
            ),
            emptyList(), null, false,
        )
        assertEquals(listOf("u1", "file-only", "bad", "cut"), keys(items))
    }

    @Test
    fun aFailureItsReplyExplainsEndsWithContinueAlone() {
        val error = ReplyError("faulted", "The run hit an internal error and stopped.")
        val failed = reply("a1", "r1", text = "", status = "error").copy(error = error)
        val items = buildTranscript(listOf(user("u1"), failed), emptyList(), null, false, RunFailure("r1", error))
        assertEquals(listOf("u1", "a1", "continue"), keys(items))
        assertEquals(TranscriptItem.Continue(null), items.last())
    }

    @Test
    fun aFailureNothingAboveExplainsSaysWhyBesideContinue() {
        val error = ReplyError("interrupted", "The server stopped while the model was answering.")
        // No reply on screen, a reply of another run, and a reply that words it differently.
        val older = reply("a0", "r0", status = "error").copy(error = error)
        val other = reply("a1", "r1", status = "error").copy(error = ReplyError("internal", "Something else."))
        listOf(emptyList(), listOf(older), listOf(other)).forEach { replies ->
            val items = buildTranscript(listOf(user("u1")) + replies, emptyList(), null, false, RunFailure("r1", error))
            assertEquals(TranscriptItem.Continue(error), items.last())
        }
    }

    @Test
    fun continueIsOfferedOnceAndOnlyForAFailureToResume() {
        val failed = listOf(user("u1"), reply("a1", "r1", status = "error"), user("u2"), reply("a2", "r2", status = "error"))
        assertTrue(buildTranscript(failed, emptyList(), null, false).none { it is TranscriptItem.Continue })
        val items = buildTranscript(failed, emptyList(), PendingSend("req", "again"), false, RunFailure("r2", ReplyError(null, "No.")))
        assertEquals(1, items.count { it is TranscriptItem.Continue })
        assertEquals(listOf("pending:req", "continue"), keys(items).takeLast(2))
    }

    @Test
    fun keysStayStableWhenAReplyArrives() {
        val before = buildTranscript(listOf(user("u1"), reply("a1", text = "part", status = "streaming")), emptyList(), null, true)
        val after = buildTranscript(listOf(user("u1"), reply("a1")), emptyList(), null, false)
        assertEquals(listOf("u1", "a1"), keys(before))
        assertEquals(keys(before), keys(after))
    }

    @Test
    fun aTriggersReplyDoesNotRetryTheMessageBeforeIt() {
        val messages = listOf(
            user("ask"),
            reply("a1", "r1"),
            Message("t1", "trigger", "Every morning", "complete", runId = "r2", trigger = TriggerMessage(TriggerMessage.Kind.Report, "t1", "Morning", null, "Every morning")),
            reply("a2", "r2"),
        )
        val replies = buildTranscript(messages, listOf(run("r1", "ask"), run("r2", null)), null, false, showDetails = true)
            .filterIsInstance<TranscriptItem.Reply>()
        assertEquals(listOf("ask", null), replies.map { it.retryOf?.id })
    }
}
