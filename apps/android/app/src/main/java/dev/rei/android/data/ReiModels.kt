package dev.rei.android.data

import dev.rei.android.data.api.Approval as ApiApproval
import dev.rei.android.data.api.Attachment as ApiAttachment
import dev.rei.android.data.api.Message as ApiMessage
import dev.rei.android.data.api.MessageMention as ApiMessageMention
import dev.rei.android.data.api.Session as ApiSession
import dev.rei.android.data.api.SessionReport
import dev.rei.android.data.api.TriggerMessage as ApiTriggerMessage
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.put
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlinx.serialization.json.longOrNull

data class Health(val protocolVersion: Int, val minClientProtocol: Int)

data class AuthState(
    val setupRequired: Boolean,
    val signedIn: Boolean,
    val totpEnabled: Boolean,
    val passkeys: Boolean = false,
)

data class Session(
    val id: String,
    val agentId: String,
    val title: String,
    val preview: String,
    val origin: String,
    val status: String,
    val unread: Int,
    val pinned: Boolean = false,
    val parentId: String? = null,
    val updatedAt: Long = 0,
    /** Approvals waiting in this session. */
    val pendingApprovals: Int = 0,
    val triggerId: String? = null,
    val hideInList: Boolean = false,
    /** The session has a browser window. */
    val hasBrowser: Boolean = false,
    /** The agent asked the user to take over that window. */
    val takeoverPending: Boolean = false,
    /** The chat's permission level; a missing or legacy `relaxed` value reads as Standard. */
    val profile: ChatProfile = ChatProfile.Standard,
    val forkedFromSessionId: String? = null,
    /** How a fork came to be, for the line that says where the chat came from. */
    val forkKind: ForkKind = ForkKind.Branched,
)

enum class ForkKind { Branched, Forked, Edited, Retried }

@Serializable
data class MessageReference(
    val messageId: String,
    val role: String,
    val preview: String,
)

data class Message(
    val id: String,
    val role: String,
    val text: String,
    val status: String,
    val requestId: String? = null,
    val steer: Boolean = false,
    val createdAt: Long = 0,
    val attachments: List<String> = emptyList(),
    val approval: ReiApproval? = null,
    val parts: List<MessagePart> = emptyList(),
    val forkable: Boolean = false,
    val editable: Boolean = false,
    val fileReferences: List<AttachmentRef> = emptyList(),
    val runId: String? = null,
    /** Which version of an edited user message this is (1-based), when it has more than one. */
    val versions: MessageVersions? = null,
    /** Why a reply failed, from the server. */
    val error: ReplyError? = null,
    /** An internal message the chat never shows. */
    val internal: Boolean = false,
    val takeover: TakeoverInfo? = null,
    val trigger: TriggerMessage? = null,
    val report: WorkerReport? = null,
    val surfaceAction: Pair<String, String>? = null,
    val finishedAt: Long? = null,
    /** References to Spaces, Knowledge pages, chats and connectors inside [text], in UTF-16 offsets. */
    val mentions: List<MessageMention> = emptyList(),
    /** The skills this message was sent with, named as they were then. */
    val skills: List<SkillOption> = emptyList(),
    /** Earlier user or assistant message in the same chat that this message replies to. */
    val replyTo: MessageReference? = null,
    /** Optional device location attached to this message. */
    val location: LocationFix? = null,
    /** True when written by another session's agent (brief/follow-up) rather than the user. */
    val isBrief: Boolean = false,
)

private const val ReplyPreviewMaxChars = 200
private val MarkdownLinkPattern = Regex("""\[([^\]]+)\]\([^)]*\)""")
private val MarkdownHeadingPattern = Regex("""(?m)^\s*#{1,6}\s+""")
private val MarkdownMarkerPattern = Regex("""[*`]+""")
private val MarkdownBoundaryUnderscorePattern = Regex("""(?<!\w)_+|_+(?!\w)""")
private val WhitespacePattern = Regex("""\s+""")

private fun Message.referenceText(): String {
    if (parts.isNotEmpty()) {
        return parts.mapNotNull { part ->
            when (part) {
                is MessagePart.Text -> part.text.trim().takeIf(String::isNotEmpty)
                is MessagePart.Surface -> (part.value["fallback"] as? JsonPrimitive)?.content?.trim()?.takeIf(String::isNotEmpty)
            }
        }.joinToString("\n\n")
    }
    return text.trim()
}

/** Whether a message can be selected as a single whole-message reply target. */
fun Message.canReference(): Boolean {
    if (internal) return false
    return when (role) {
        "user" -> !isBrief && status != "pending" && status != "aborted"
        "assistant" -> (status == "complete" || status == "aborted") &&
            (referenceText().isNotEmpty() || attachments.isNotEmpty())
        else -> false
    }
}

/** Builds a compact [MessageReference] preview (up to 200 chars), falling back to attachment names. */
fun Message.toReference(canonicalId: String = id): MessageReference {
    val stripped = referenceText()
        .replace(MarkdownLinkPattern, "$1")
        .replace(MarkdownHeadingPattern, "")
        .replace(MarkdownMarkerPattern, "")
        .replace(MarkdownBoundaryUnderscorePattern, "")
        .replace(WhitespacePattern, " ")
        .trim()
    val rawPreview = when {
        stripped.isNotEmpty() -> stripped
        attachments.size == 1 -> attachments.first()
        attachments.size > 1 -> "${attachments.first()} (+${attachments.size - 1})"
        else -> ""
    }
    val codePoints = rawPreview.codePointCount(0, rawPreview.length)
    val preview = if (codePoints <= ReplyPreviewMaxChars) rawPreview else {
        val end = rawPreview.offsetByCodePoints(0, ReplyPreviewMaxChars - 1)
        rawPreview.substring(0, end).trimEnd() + "…"
    }
    return MessageReference(
        messageId = canonicalId,
        role = if (role == "assistant") "assistant" else "user",
        preview = preview,
    )
}

/** A scheduled or event-driven reminder, result, or problem posted in Home chat. */
data class TriggerMessage(
    val kind: Kind,
    val triggerId: String,
    val name: String,
    val sessionId: String?,
    val text: String,
) {
    enum class Kind { Notify, Report, Failed, Paused }
}

/** The result delivered to the conversation that started a worker. */
data class WorkerReport(
    val title: String,
    val outcome: Outcome,
    val summary: String,
    val sessionId: String? = null,
    val resultChars: Int? = null,
    val files: List<ReportFile> = emptyList(),
    val memorySuggestions: List<ReportMemorySuggestion> = emptyList(),
    val resultId: String? = null,
) {
    enum class Outcome { Completed, Failed, Cancelled }
}

data class ReportFile(val name: String, val reference: AttachmentRef?, val unavailable: String?)

data class ReportMemorySuggestion(val operation: Operation, val profile: Boolean, val current: String?, val text: String?) {
    enum class Operation { Add, Replace, Remove }
}

/** A failure as the server words it: [message] is plain language, [code] is stable. */
data class ReplyError(val code: String?, val message: String)

/** The last run failed and the chat can be continued from where it stopped. [runId] names the run, when known. */
data class RunFailure(val runId: String?, val error: ReplyError)

data class MessageVersions(val index: Int, val count: Int)

data class TakeoverInfo(val id: String, val status: String, val reason: String?, val title: String?, val url: String?)

data class LocationRequestInfo(
    val id: String,
    val sessionId: String,
    val purpose: String,
    val precision: String,
    val autoFulfill: Boolean,
    val status: String,
    val createdAt: Long,
)

sealed interface MessagePart {
    /** [at] is when the agent began writing it, if the server says. */
    data class Text(val text: String, val at: Long? = null) : MessagePart
    data class Surface(val value: JsonObject) : MessagePart
}

data class AttachmentRef(
    val fileId: String,
    val versionId: String,
    val name: String,
    val size: Long,
    val mediaType: String? = null,
) {
    fun toJson() = buildJsonObject {
        put("fileId", fileId)
        put("versionId", versionId)
        put("name", name)
        put("size", size)
        mediaType?.let { put("mediaType", it) }
    }

    companion object {
        const val MaxCount = 10
        const val MaxTotalBytes = 2L * 1024 * 1024 * 1024

        fun fromJson(value: JsonObject): AttachmentRef = AttachmentRef(
            fileId = value.string("fileId"),
            versionId = value.string("versionId"),
            name = value.string("name"),
            size = value.getValue("size").jsonPrimitive.long,
            mediaType = value.optionalString("mediaType"),
        )
    }
}

data class LibraryPage(val files: List<AttachmentRef>, val nextCursor: String?)

data class ReiApproval(
    val id: String,
    val number: Int,
    val sessionId: String,
    val sessionTitle: String,
    val tool: String,
    val connector: String,
    val operation: String,
    val actionClass: String,
    val destination: String?,
    val summary: String,
    val argsPreview: String,
    val lengths: List<String>,
    val status: String,
    val taint: List<String>,
    val expiresAt: Long,
    val grantLength: String?,
    val grantExpiresAt: Long?,
    val resumesTool: Boolean,
    val execution: String?,
    /** The agent that asked. */
    val agentId: String = "",
    /** Reads requested in the same tool round can be decided together. */
    val groupId: String? = null,
    val createdAt: Long = 0,
    val decidedAt: Long? = null,
)

data class SessionsPage(val sessions: List<Session>, val nextCursor: String?)

data class TranscriptPage(val items: List<Message>, val before: String?)

data class SessionDetail(
    val session: Session,
    val messages: List<Message>,
    val before: String?,
    val busy: Boolean,
    /** Set while there is a failed run to continue. */
    val failure: RunFailure? = null,
)

sealed interface SessionEvent {
    /** [fresh]: a new base (the first view, a reconnect, or a rewind that replaced the conversation), not a change to the last one. */
    data class Updated(val detail: SessionDetail, val fresh: Boolean = false) : SessionEvent
    data object Removed : SessionEvent
}

sealed interface GlobalEvent {
    data class Snapshot(
        val sessions: List<Session>,
        val defaultAgentId: String,
        val homeSessionId: String,
        val agents: List<ChatAgent> = emptyList(),
        /** Pending approvals in every session, oldest first. */
        val approvals: List<ReiApproval> = emptyList(),
        /** Sessions with a browser takeover waiting for the user. */
        val takeoverSessionIds: Set<String> = emptySet(),
        /** Pending device location requests across sessions. */
        val locationRequests: List<LocationRequestInfo> = emptyList(),
    ) : GlobalEvent

    /** An approval was created or changed; once it is no longer pending it leaves the waiting list. */
    data class ApprovalUpserted(val approval: ReiApproval) : GlobalEvent

    /** A takeover was created or changed; [open] while it is pending or active. */
    data class TakeoverUpserted(val id: String, val sessionId: String, val open: Boolean) : GlobalEvent

    /** A device location request was created or changed; once no longer pending it leaves the list. */
    data class LocationRequestUpserted(val request: LocationRequestInfo) : GlobalEvent

    /**
     * A change notice with no payload: `background.changed`, `triggers.changed`, `memory.changed`. Pages that show those
     * things fetch again. Also sent as `snapshot` (an initial or reconnect snapshot) by the view model, for the same reason.
     */
    data class Changed(val type: String) : GlobalEvent

    data class Upserted(val session: Session) : GlobalEvent
    data class Removed(val id: String) : GlobalEvent
    data class AgentUpdated(val agent: ChatAgent) : GlobalEvent
    data class AgentRemoved(val id: String) : GlobalEvent

    /** A Space changed (created, updated, mutated, archived, trashed, or restored); null means any Space. */
    data class SpacesChanged(val spaceId: String?) : GlobalEvent
}

internal fun JsonObject.obj(key: String) = getValue(key).jsonObject
internal fun JsonObject.array(key: String) = this[key] as? JsonArray
internal fun JsonObject.objects(key: String) = array(key).orEmpty().map { it.jsonObject }
internal fun JsonObject.string(key: String) = getValue(key).jsonPrimitive.content
internal fun JsonObject.optionalString(key: String) =
    this[key]?.takeUnless { it == JsonNull }?.jsonPrimitive?.content

/**
 * Reads the server's shapes with the generated models (`api/ApiModels.kt`, from the published contract). Fields a newer
 * server adds are ignored; a field the contract requires must be there.
 */
internal val ApiJson = Json { ignoreUnknownKeys = true }

internal fun JsonObject.session(): Session = ApiJson.decodeFromJsonElement<ApiSession>(this).toSession()

internal fun ApiSession.toSession() = Session(
    id = id,
    agentId = agentId,
    title = title,
    preview = preview,
    origin = origin,
    status = status,
    unread = unread.toInt(),
    pinned = pinned,
    parentId = forkedFrom?.sessionId ?: parentSessionId,
    updatedAt = updatedAt.toLong(),
    pendingApprovals = pendingApprovals.toInt(),
    triggerId = triggerId,
    hideInList = hideInList == true,
    hasBrowser = browser != null,
    takeoverPending = browser?.takeover?.status == "pending",
    profile = ChatProfile.fromWire(profile),
    forkedFromSessionId = forkedFrom?.sessionId,
    forkKind = forkedFrom.let { from ->
        when {
            from?.edited == true -> if (from.retried == true) ForkKind.Retried else ForkKind.Edited
            from?.stepId != null -> ForkKind.Forked
            else -> ForkKind.Branched
        }
    },
)

internal fun JsonObject.message(): Message = ApiJson.decodeFromJsonElement<ApiMessage>(this).toMessage()

internal fun ApiMessage.toMessage() = Message(
    id = id,
    role = role,
    text = text,
    status = status,
    requestId = requestId,
    steer = steer == true,
    createdAt = createdAt.toLong(),
    finishedAt = finishedAt?.toLong(),
    attachments = attachments.orEmpty().map { it.name },
    approval = approval?.toApproval(),
    parts = parts.orEmpty().mapNotNull { (it as? JsonObject)?.messagePart() },
    forkable = forkable == true,
    editable = editable == true,
    fileReferences = attachments.orEmpty().mapNotNull { it.reference() },
    runId = runId,
    versions = versions?.let { v ->
        val count = (v["count"] as? JsonPrimitive)?.intOrNull ?: 0
        if (count > 1) MessageVersions((v["index"] as? JsonPrimitive)?.intOrNull ?: 1, count) else null
    },
    error = error?.let { ReplyError(it.code, it.message) },
    internal = this.internal == true,
    takeover = takeover?.let { TakeoverInfo(it.id, it.status, it.reason, it.title, it.url) },
    trigger = trigger?.toTriggerMessage(),
    report = report?.toWorkerReport(),
    surfaceAction = surfaceAction?.let { it.surfaceId to it.componentId },
    mentions = mentions.orEmpty().mapNotNull { it.toMention() },
    skills = selectedSkills.orEmpty().map { SkillOption(it.id, it.name, "", it.version.toInt()) },
    replyTo = replyTo?.let { MessageReference(it.messageId, it.role, it.preview) },
    location = location?.let { LocationFix(it.latitude, it.longitude, it.accuracyMeters, it.capturedAt.toLong(), it.precision) },
    isBrief = from != null,
)

/** A part is a union the contract keeps as raw JSON: text and surfaces are shown, other kinds are skipped. */
private fun JsonObject.messagePart(): MessagePart? = when (optionalString("type")) {
    "text" -> MessagePart.Text(optionalString("text").orEmpty(), (get("at") as? JsonPrimitive)?.longOrNull)
    "surface" -> (get("surface") as? JsonObject)?.let(MessagePart::Surface)
    else -> null
}

/** The file behind an attachment, when the server still has it. */
private fun ApiAttachment.reference(): AttachmentRef? {
    if (unavailable != null) return null
    return AttachmentRef(fileId ?: return null, versionId ?: return null, name, size, mediaType = mediaType)
}

/** A mention whose span does not fit is skipped, so the message still shows. */
private fun ApiMessageMention.toMention(): MessageMention? {
    if (kind.isBlank() || id.isBlank() || label.isEmpty() || start < 0 || end < start) return null
    return MessageMention(kind, id, label, start.toInt(), end.toInt())
}

/** A report with an outcome this app does not know is not shown as a report. */
private fun SessionReport.toWorkerReport(): WorkerReport? {
    val result = when (this.outcome) {
        "completed" -> WorkerReport.Outcome.Completed
        "failed" -> WorkerReport.Outcome.Failed
        "cancelled" -> WorkerReport.Outcome.Cancelled
        else -> return null
    }
    return WorkerReport(
        title = title,
        outcome = result,
        summary = summary,
        sessionId = sessionId.takeIf(String::isNotBlank),
        resultChars = resultChars?.toInt(),
        resultId = resultId,
        files = files.orEmpty().map { file -> ReportFile(file.name, file.reference(), file.unavailable) },
        memorySuggestions = memorySuggestions.orEmpty().mapNotNull { suggestion ->
            val operation = when (suggestion.op) {
                "add" -> ReportMemorySuggestion.Operation.Add
                "replace" -> ReportMemorySuggestion.Operation.Replace
                "remove" -> ReportMemorySuggestion.Operation.Remove
                else -> return@mapNotNull null
            }
            ReportMemorySuggestion(operation, suggestion.doc == "profile", suggestion.current, suggestion.text)
        },
    )
}

/** A trigger message of a kind this app does not know is shown as a plain message. */
private fun ApiTriggerMessage.toTriggerMessage(): TriggerMessage? {
    val known = when (this.kind) {
        "notify" -> TriggerMessage.Kind.Notify
        "report" -> TriggerMessage.Kind.Report
        "failed" -> TriggerMessage.Kind.Failed
        "paused" -> TriggerMessage.Kind.Paused
        else -> return null
    }
    if (triggerId.isBlank()) return null
    return TriggerMessage(known, triggerId, triggerName, sessionId, text)
}

internal fun JsonObject.replyError() = ReplyError(optionalString("code"), optionalString("message").orEmpty())

internal fun JsonObject.authState() = AuthState(
    setupRequired = getValue("setupRequired").jsonPrimitive.boolean,
    signedIn = getValue("signedIn").jsonPrimitive.boolean,
    totpEnabled = getValue("totpEnabled").jsonPrimitive.boolean,
    passkeys = this["passkeys"]?.jsonPrimitive?.boolean == true,
)

internal fun JsonObject.approval(): ReiApproval = ApiJson.decodeFromJsonElement<ApiApproval>(this).toApproval()

internal fun ApiApproval.toApproval() = ReiApproval(
    id = id,
    number = number.toInt(),
    sessionId = sessionId,
    sessionTitle = sessionTitle,
    tool = tool,
    connector = connector,
    operation = operation,
    actionClass = actionClass,
    destination = destination,
    summary = summary,
    argsPreview = argsPreview,
    lengths = lengths,
    status = status,
    taint = taint,
    expiresAt = expiresAt.toLong(),
    grantLength = grantLength,
    grantExpiresAt = grantExpiresAt?.toLong(),
    resumesTool = resumesTool == true,
    execution = execution,
    agentId = agentId,
    groupId = groupId,
    createdAt = createdAt.toLong(),
    decidedAt = decidedAt?.toLong(),
)
