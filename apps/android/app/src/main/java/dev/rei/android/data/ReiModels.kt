package dev.rei.android.data

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.int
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

data class Message(
    val id: String,
    val role: String,
    val text: String,
    val status: String,
    val requestId: String? = null,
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
)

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
) {
    fun toJson() = buildJsonObject {
        put("fileId", fileId)
        put("versionId", versionId)
        put("name", name)
        put("size", size)
    }

    companion object {
        const val MaxCount = 10
        const val MaxTotalBytes = 2L * 1024 * 1024 * 1024

        fun fromJson(value: JsonObject): AttachmentRef = AttachmentRef(
            fileId = value.string("fileId"),
            versionId = value.string("versionId"),
            name = value.string("name"),
            size = value.getValue("size").jsonPrimitive.long,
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
    data class Updated(val detail: SessionDetail) : SessionEvent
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
    ) : GlobalEvent

    /** An approval was created or changed; once it is no longer pending it leaves the waiting list. */
    data class ApprovalUpserted(val approval: ReiApproval) : GlobalEvent

    /** A takeover was created or changed; [open] while it is pending or active. */
    data class TakeoverUpserted(val id: String, val sessionId: String, val open: Boolean) : GlobalEvent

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

internal fun JsonObject.session() = Session(
    id = string("id"),
    agentId = string("agentId"),
    title = string("title"),
    preview = string("preview"),
    origin = string("origin"),
    status = string("status"),
    unread = getValue("unread").jsonPrimitive.int,
    pinned = this["pinned"]?.jsonPrimitive?.boolean == true,
    parentId = (get("forkedFrom") as? JsonObject)?.optionalString("sessionId") ?: optionalString("parentSessionId"),
    updatedAt = this["updatedAt"]?.jsonPrimitive?.long ?: 0,
    pendingApprovals = this["pendingApprovals"]?.jsonPrimitive?.int ?: 0,
    triggerId = optionalString("triggerId"),
    hideInList = this["hideInList"]?.jsonPrimitive?.boolean == true,
    hasBrowser = (this["browser"] as? JsonObject) != null,
    takeoverPending = ((this["browser"] as? JsonObject)?.get("takeover") as? JsonObject)?.optionalString("status") == "pending",
    profile = ChatProfile.fromWire(optionalString("profile")),
    forkedFromSessionId = (get("forkedFrom") as? JsonObject)?.optionalString("sessionId"),
    forkKind = (get("forkedFrom") as? JsonObject).let { from ->
        when {
            from?.optionalString("edited") == "true" -> if (from.optionalString("retried") == "true") ForkKind.Retried else ForkKind.Edited
            from?.optionalString("stepId") != null -> ForkKind.Forked
            else -> ForkKind.Branched
        }
    },
)

internal fun JsonObject.message() = Message(
    id = string("id"),
    role = string("role"),
    text = string("text"),
    status = string("status"),
    requestId = optionalString("requestId"),
    createdAt = getValue("createdAt").jsonPrimitive.long,
    finishedAt = get("finishedAt")?.jsonPrimitive?.longOrNull,
    attachments = objects("attachments").map { it.string("name") },
    approval = (get("approval") as? JsonObject)?.approval(),
    parts = objects("parts").mapNotNull { part ->
        when (part.string("type")) {
            "text" -> MessagePart.Text(part.string("text"), part["at"]?.jsonPrimitive?.longOrNull)
            "surface" -> (part["surface"] as? JsonObject)?.let(MessagePart::Surface)
            else -> null
        }
    },
    forkable = optionalString("forkable") == "true",
    editable = optionalString("editable") == "true",
    fileReferences = objects("attachments")
        .filter { it.optionalString("fileId") != null && it.optionalString("versionId") != null }
        .map(AttachmentRef::fromJson),
    runId = optionalString("runId"),
    versions = (get("versions") as? JsonObject)?.let { v ->
        val count = v["count"]?.jsonPrimitive?.int ?: 0
        if (count > 1) MessageVersions(v["index"]?.jsonPrimitive?.int ?: 1, count) else null
    },
    error = (get("error") as? JsonObject)?.replyError(),
    internal = this["internal"]?.jsonPrimitive?.boolean == true,
    takeover = (get("takeover") as? JsonObject)?.let { t ->
        TakeoverInfo(t.string("id"), t.string("status"), t.optionalString("reason"), t.optionalString("title"), t.optionalString("url"))
    },
    trigger = (get("trigger") as? JsonObject)?.triggerMessage(),
    report = (get("report") as? JsonObject)?.workerReport(),
    surfaceAction = (get("surfaceAction") as? JsonObject)?.let { action ->
        val surface = action.optionalString("surfaceId")
        val component = action.optionalString("componentId")
        if (surface != null && component != null) surface to component else null
    },
    mentions = array("mentions").orEmpty().mapNotNull { (it as? JsonObject)?.messageMention() },
    skills = array("selectedSkills").orEmpty().mapNotNull { (it as? JsonObject)?.messageSkill() },
)

/** One skill on a message; like mentions, a malformed entry is skipped. */
private fun JsonObject.messageSkill(): SkillOption? {
    val id = (get("id") as? JsonPrimitive)?.takeIf { it.isString }?.content ?: return null
    val name = (get("name") as? JsonPrimitive)?.takeIf { it.isString }?.content ?: return null
    val version = (get("version") as? JsonPrimitive)?.intOrNull ?: return null
    return SkillOption(id, name, "", version)
}

/** One mention on a message; malformed entries are skipped so an odd payload never hides the message. */
private fun JsonObject.messageMention(): MessageMention? {
    val kind = (get("kind") as? JsonPrimitive)?.takeIf { it.isString }?.content ?: return null
    val id = (get("id") as? JsonPrimitive)?.takeIf { it.isString }?.content ?: return null
    val label = (get("label") as? JsonPrimitive)?.takeIf { it.isString }?.content ?: return null
    val start = (get("start") as? JsonPrimitive)?.takeIf { !it.isString }?.intOrNull ?: return null
    val end = (get("end") as? JsonPrimitive)?.takeIf { !it.isString }?.intOrNull ?: return null
    if (kind.isBlank() || id.isBlank() || label.isEmpty() || start < 0 || end < start) return null
    return MessageMention(kind, id, label, start, end)
}

private fun JsonObject.workerReport(): WorkerReport? {
    val outcome = when (optionalString("outcome")) {
        "completed" -> WorkerReport.Outcome.Completed
        "failed" -> WorkerReport.Outcome.Failed
        "cancelled" -> WorkerReport.Outcome.Cancelled
        else -> return null
    }
    return WorkerReport(
        title = optionalString("title").orEmpty(),
        outcome = outcome,
        summary = optionalString("summary").orEmpty(),
        sessionId = optionalString("sessionId")?.takeIf(String::isNotBlank),
        resultChars = optionalString("resultChars")?.toIntOrNull(),
        resultId = optionalString("resultId"),
        files = objects("files").map { file ->
            val name = file.string("name")
            val unavailable = file.optionalString("unavailable")
            val reference = if (unavailable == null && file.optionalString("fileId") != null && file.optionalString("versionId") != null) {
                AttachmentRef.fromJson(file)
            } else null
            ReportFile(name, reference, unavailable)
        },
        memorySuggestions = objects("memorySuggestions").mapNotNull { suggestion ->
            val operation = when (suggestion.optionalString("op")) {
                "add" -> ReportMemorySuggestion.Operation.Add
                "replace" -> ReportMemorySuggestion.Operation.Replace
                "remove" -> ReportMemorySuggestion.Operation.Remove
                else -> return@mapNotNull null
            }
            ReportMemorySuggestion(operation, suggestion.optionalString("doc") == "profile", suggestion.optionalString("current"), suggestion.optionalString("text"))
        },
    )
}

private fun JsonObject.triggerMessage(): TriggerMessage? {
    val kind = when (optionalString("kind")) {
        "notify" -> TriggerMessage.Kind.Notify
        "report" -> TriggerMessage.Kind.Report
        "failed" -> TriggerMessage.Kind.Failed
        "paused" -> TriggerMessage.Kind.Paused
        else -> return null
    }
    val id = optionalString("triggerId")?.takeIf(String::isNotBlank) ?: return null
    val name = optionalString("triggerName") ?: return null
    val text = optionalString("text") ?: return null
    return TriggerMessage(kind, id, name, optionalString("sessionId"), text)
}

internal fun JsonObject.replyError() = ReplyError(optionalString("code"), optionalString("message").orEmpty())

internal fun JsonObject.authState() = AuthState(
    setupRequired = getValue("setupRequired").jsonPrimitive.boolean,
    signedIn = getValue("signedIn").jsonPrimitive.boolean,
    totpEnabled = getValue("totpEnabled").jsonPrimitive.boolean,
    passkeys = this["passkeys"]?.jsonPrimitive?.boolean == true,
)

internal fun JsonObject.approval() = ReiApproval(
    id = string("id"),
    number = getValue("number").jsonPrimitive.int,
    sessionId = string("sessionId"),
    sessionTitle = string("sessionTitle"),
    tool = string("tool"),
    connector = string("connector"),
    operation = string("operation"),
    actionClass = string("actionClass"),
    destination = optionalString("destination"),
    summary = string("summary"),
    argsPreview = string("argsPreview"),
    lengths = array("lengths").orEmpty().map { it.jsonPrimitive.content },
    status = string("status"),
    taint = array("taint").orEmpty().map { it.jsonPrimitive.content },
    expiresAt = getValue("expiresAt").jsonPrimitive.long,
    grantLength = optionalString("grantLength"),
    grantExpiresAt = optionalString("grantExpiresAt")?.toLong(),
    resumesTool = this["resumesTool"]?.jsonPrimitive?.boolean == true,
    execution = optionalString("execution"),
    agentId = optionalString("agentId").orEmpty(),
    groupId = optionalString("groupId"),
    createdAt = this["createdAt"]?.jsonPrimitive?.long ?: 0,
    decidedAt = optionalString("decidedAt")?.toLongOrNull(),
)
