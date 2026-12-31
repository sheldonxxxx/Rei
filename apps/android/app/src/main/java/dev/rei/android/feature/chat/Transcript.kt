package dev.rei.android.feature.chat

import dev.rei.android.R
import dev.rei.android.data.Message
import dev.rei.android.data.MessagePart
import dev.rei.android.data.ReplyError
import dev.rei.android.data.RunFailure
import dev.rei.android.data.RunTrace
import dev.rei.android.data.TriggerMessage
import dev.rei.android.data.WorkerReport
import dev.rei.android.ui.UiText

/** One thing in the transcript, in reading order. [key] is stable across updates so the list never jumps. */
sealed interface TranscriptItem {
    val key: String

    data class User(val message: Message) : TranscriptItem {
        override val key get() = message.id
    }

    /** An assistant reply: being written, finished, stopped or failed. [retryOf] is your message it answers, for Retry on the last reply. */
    data class Reply(
        val message: Message,
        val isLast: Boolean,
        val retryOf: Message?,
        val workerResult: WorkerReport? = null,
        val outputTokensPerSecond: Double? = null,
        /** The reply [message] is a stretch of, when approval cards cut it: what Copy, Branch and Fork act on. */
        val whole: Message = message,
        /** More of the reply follows under a card, so this piece does not say how it ended. */
        val continues: Boolean = false,
    ) : TranscriptItem {
        override val key get() = message.id
    }

    data class Activity(val run: RunTrace) : TranscriptItem {
        override val key get() = "run:${run.runId}"
    }

    data class Approval(val message: Message) : TranscriptItem {
        override val key get() = message.id
    }

    data class Takeover(val message: Message) : TranscriptItem {
        override val key get() = message.id
    }

    data class Trigger(val id: String, val trigger: TriggerMessage, val startsReply: Boolean) : TranscriptItem {
        override val key get() = id
    }

    data class Report(val id: String, val report: WorkerReport, val assetsOnly: Boolean = false) : TranscriptItem {
        override val key get() = id
    }

    data class Notice(val id: String, val text: UiText) : TranscriptItem {
        override val key get() = "notice:$id"
    }

    data class Pending(val send: PendingSend) : TranscriptItem {
        override val key get() = "pending:${send.requestId}"
    }

    /** The last run failed and can be continued. [error] is null when its reply above already says why. */
    data class Continue(val error: ReplyError?) : TranscriptItem {
        override val key get() = "continue"
    }

    /** A run is working and nothing has appeared yet. */
    data object Thinking : TranscriptItem {
        override val key get() = "thinking"
    }
}

/**
 * Turns the chat's messages and the runs' traces into the items the transcript draws, oldest first.
 *
 * - A run's activity row sits right after the message that started it, above the reply.
 * - A card waiting for your answer is always the last thing in the chat, so you can't miss it. A decided one sits where it
 *   was asked for, as on web: under the updates written before it and above what followed.
 * - The reply being written is the run's own assistant message, with status `streaming`; it is drawn once, in its place.
 * - Your unsent message comes after the messages.
 * - A run that failed and can be continued ends the list with Continue, once.
 */
fun buildTranscript(
    messages: List<Message>,
    runs: List<RunTrace>,
    pending: PendingSend?,
    busy: Boolean,
    failure: RunFailure? = null,
    showDetails: Boolean = false,
    home: Boolean = false,
): List<TranscriptItem> {
    val pieces = placeApprovals(messages)
    val ordered = pieces.map(Piece::message)
    val traceRuns = runs.filter { showDetails || !it.dismissed }
    val runsById = runs.associateBy(RunTrace::runId)
    val runsByTrigger = traceRuns.filter { it.triggerMessageId != null && it.steps.isNotEmpty() }.groupBy { it.triggerMessageId }
    val hideWorkerCards = home && !showDetails
    val reports = if (hideWorkerCards) messages.mapNotNull { message ->
        val run = message.runId
        if (run != null && message.report != null) run to message.report else null
    }.toMap() else emptyMap()
    val shownIds = ordered.map(Message::id).toSet()
    val items = mutableListOf<TranscriptItem>()
    val lastReply = ordered.lastOrNull { it.role == "assistant" && it.isWorthShowing() }?.id
    var lastUser: Message? = null
    for (piece in pieces) {
        val message = piece.message
        when {
            message.approval != null -> items += TranscriptItem.Approval(message)
            message.takeover != null -> items += TranscriptItem.Takeover(message)
            message.role == "user" -> {
                lastUser = message
                items += TranscriptItem.User(message)
                runsByTrigger[message.id]?.forEach { items += TranscriptItem.Activity(it) }
            }
            message.role == "trigger" -> {
                val startsReply = message.runId != null
                // The reply that follows answers the trigger, so Retry on it must not run your older message.
                if (startsReply) lastUser = null
                if (message.trigger != null && (!startsReply || showDetails)) {
                    items += TranscriptItem.Trigger(message.id, message.trigger, startsReply)
                }
                runsByTrigger[message.id]?.forEach { items += TranscriptItem.Activity(it) }
            }
            message.role == "report" -> {
                if (message.runId != null) lastUser = null
                message.report?.let { report ->
                    if (!hideWorkerCards || report.files.isNotEmpty() || report.memorySuggestions.isNotEmpty()) {
                        items += TranscriptItem.Report(message.id, report, assetsOnly = hideWorkerCards)
                    }
                }
                runsByTrigger[message.id]?.forEach { items += TranscriptItem.Activity(it) }
            }
            message.role == "assistant" -> if (message.isWorthShowing()) {
                items += TranscriptItem.Reply(
                    message, isLast = message.id == lastReply, retryOf = lastUser,
                    workerResult = message.runId?.let(reports::get),
                    outputTokensPerSecond = runsById[message.runId]?.outputTokensPerSecond,
                    whole = piece.whole, continues = piece.continues,
                )
            }
            message.role == "compaction" -> items += TranscriptItem.Notice(
                message.id,
                if (message.text.isNotBlank()) UiText.Literal(message.text) else UiText.Resource(R.string.chat_notice_compacted),
            )
            message.role == "reset" -> items += TranscriptItem.Notice(
                message.id,
                if (message.text.isNotBlank()) UiText.Literal(message.text) else UiText.Resource(R.string.chat_notice_reset),
            )
        }
    }
    // A live run whose message is not on screen (the trigger scrolled out of the window) still shows its activity.
    val live = traceRuns.filter { it.live && it.steps.isNotEmpty() && it.triggerMessageId !in shownIds }
    live.forEach { items += TranscriptItem.Activity(it) }
    if (pending != null) items += TranscriptItem.Pending(pending)
    // Any approval still waiting, wherever it sits (an older one stays pending when you send another message).
    val awaitingApproval = ordered.any { it.approval?.status == "pending" }
    // A message sent meanwhile sits below the reply being written; the reply itself shows the run is working.
    val writing = ordered.any { it.role == "assistant" && it.status == "streaming" && it.isWorthShowing() }
    // Not while an approval waits: nothing is "thinking" then, the run is waiting for you.
    if (busy && pending == null && !writing && !awaitingApproval && items.lastOrNull().let {
            it is TranscriptItem.User || it is TranscriptItem.Report || it == null || it is TranscriptItem.Approval
        }
    ) items += TranscriptItem.Thinking
    if (failure != null) {
        val explained = failure.runId != null && ordered.any {
            it.runId == failure.runId && it.status == "error" && it.error?.message == failure.error.message
        }
        items += TranscriptItem.Continue(failure.error.takeUnless { explained })
    }
    return items
}

/** An empty reply is shown only when how it ended is the news. */
private fun Message.isWorthShowing() =
    text.isNotBlank() || parts.isNotEmpty() || attachments.isNotEmpty() || status == "error" || status == "aborted"

/** A message as drawn: itself, or the stretch of a reply ([whole]) between two approval cards. */
private class Piece(val message: Message, val whole: Message = message, val continues: Boolean = false)

/** The first part written after [card] was asked for. A part that does not say when it was written counts as after. */
private fun Message.partAfter(card: Message): Int {
    val asked = card.approval?.createdAt?.takeIf { it > 0 } ?: card.createdAt
    val at = parts.indexOfFirst { it is MessagePart.Text && (it.at == null || it.at > asked) }
    return if (at == -1) parts.size else at
}

/**
 * Cards waiting for an answer go last; requests decided together wait until every one is answered. The server files a run's
 * cards after its last item, so each run's reply is cut at its decided cards. The first piece keeps the reply's id; only
 * the last one carries how the reply ended, its files and its actions. A decided card whose run has no reply in view stays
 * where it is.
 */
private fun placeApprovals(messages: List<Message>): List<Piece> {
    val replyAt = HashMap<String, Int>()
    messages.forEachIndexed { index, message -> if (message.role == "assistant" && message.runId != null) replyAt[message.runId] = index }
    val groups = messages.mapNotNull { it.approval?.takeIf { card -> card.status == "pending" }?.groupId }.toSet()
    val waiting = messages.filter { it.approval?.status == "pending" || it.approval?.groupId?.let(groups::contains) == true }
    val byRun = (messages - waiting.toSet()).filter { it.approval != null && it.runId != null && it.runId in replyAt }.groupBy { it.runId }
    if (byRun.isEmpty() && waiting.isEmpty()) return messages.map { Piece(it) }
    val placed = (waiting + byRun.values.flatten()).map(Message::id).toSet()
    val out = mutableListOf<Piece>()
    messages.forEachIndexed { index, message ->
        if (message.id in placed) return@forEachIndexed
        val cards = byRun[message.runId].takeIf { message.role == "assistant" && replyAt[message.runId] == index }
        if (cards == null) {
            out += Piece(message)
            return@forEachIndexed
        }
        var start = 0
        fun id() = if (start == 0) message.id else "${message.id}~$start"
        for (card in cards) {
            val end = message.partAfter(card)
            if (end > start) {
                val head = message.copy(
                    id = id(), text = "", parts = message.parts.subList(start, end), status = "complete", runId = null,
                    forkable = false, finishedAt = null, attachments = emptyList(), fileReferences = emptyList(), error = null,
                )
                out += Piece(head, message, continues = true)
                start = end
            }
            out += Piece(card)
        }
        val left = message.parts.drop(start)
        out += if (start == 0) Piece(message)
        else Piece(message.copy(id = id(), parts = left, text = if (left.isEmpty()) "" else message.text), message)
    }
    return out + waiting.map { Piece(it) }
}
