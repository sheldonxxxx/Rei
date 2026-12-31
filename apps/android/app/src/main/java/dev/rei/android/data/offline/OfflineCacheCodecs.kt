package dev.rei.android.data.offline

import dev.rei.android.data.AttachmentRef
import dev.rei.android.data.ChatAgent
import dev.rei.android.data.ChatProfile
import dev.rei.android.data.ForkKind
import dev.rei.android.data.LocationFix
import dev.rei.android.data.Message
import dev.rei.android.data.MessageMention
import dev.rei.android.data.MessagePart
import dev.rei.android.data.MessageReference
import dev.rei.android.data.MessageVersions
import dev.rei.android.data.ReiApproval
import dev.rei.android.data.ReplyError
import dev.rei.android.data.ReportFile
import dev.rei.android.data.ReportMemorySuggestion
import dev.rei.android.data.Session
import dev.rei.android.data.SkillOption
import dev.rei.android.data.SpaceActor
import dev.rei.android.data.SpaceActorKind
import dev.rei.android.data.SpaceDetail
import dev.rei.android.data.SpaceFeed
import dev.rei.android.data.SpaceFeedConfig
import dev.rei.android.data.SpaceFeedSourceKind
import dev.rei.android.data.SpaceFeedStatus
import dev.rei.android.data.SpaceRevision
import dev.rei.android.data.SpaceStatus
import dev.rei.android.data.SpaceSummary
import dev.rei.android.data.SpaceViewKind
import dev.rei.android.data.TakeoverInfo
import dev.rei.android.data.TriggerMessage
import dev.rei.android.data.WorkerReport
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject

data class CachedChatTranscript(
    val sessionId: String,
    val beforeCursor: String?,
    val messages: List<Message>,
    val fetchedAt: Long,
)

data class CachedCanvasFrame(
    val spaceId: String,
    val contentKey: String,
    val nonce: String,
    val html: String,
    val csp: String?,
    val fetchedAt: Long,
)

@Serializable
private data class CachedAgentDto(
    val id: String,
    val name: String,
    val homeSessionId: String,
    val avatar: String = "",
    val model: String = "",
    val homeModel: String? = null,
    val thinkingLevel: String = "off",
    val defaultProfile: String = ChatProfile.Standard.wire,
)

@Serializable
private data class CachedSessionDto(
    val id: String,
    val agentId: String,
    val title: String,
    val preview: String,
    val origin: String,
    val status: String,
    val unread: Int,
    val pinned: Boolean = false,
    val parentId: String? = null,
    val updatedAt: Long = 0L,
    val pendingApprovals: Int = 0,
    val triggerId: String? = null,
    val hideInList: Boolean = false,
    val hasBrowser: Boolean = false,
    val takeoverPending: Boolean = false,
    val profile: String = ChatProfile.Standard.wire,
    val forkedFromSessionId: String? = null,
    val forkKind: String = ForkKind.Branched.name,
)

@Serializable
private data class CachedAttachmentDto(
    val fileId: String,
    val versionId: String,
    val name: String,
    val size: Long,
    val mediaType: String? = null,
)

@Serializable
private data class CachedApprovalDto(
    val id: String,
    val number: Int,
    val sessionId: String,
    val sessionTitle: String,
    val tool: String,
    val connector: String,
    val operation: String,
    val actionClass: String,
    val destination: String? = null,
    val summary: String,
    val argsPreview: String,
    val lengths: List<String> = emptyList(),
    val status: String,
    val taint: List<String> = emptyList(),
    val expiresAt: Long,
    val grantLength: String? = null,
    val grantExpiresAt: Long? = null,
    val resumesTool: Boolean = false,
    val execution: String? = null,
    val agentId: String = "",
    val groupId: String? = null,
    val createdAt: Long = 0L,
    val decidedAt: Long? = null,
)

@Serializable
private data class CachedMessagePartDto(
    val type: String,
    val text: String? = null,
    val at: Long? = null,
    val surface: JsonObject? = null,
)

@Serializable
private data class CachedVersionsDto(val index: Int, val count: Int)

@Serializable
private data class CachedReplyErrorDto(val code: String? = null, val message: String)

@Serializable
private data class CachedTakeoverDto(
    val id: String,
    val status: String,
    val reason: String? = null,
    val title: String? = null,
    val url: String? = null,
)

@Serializable
private data class CachedTriggerMessageDto(
    val kind: String,
    val triggerId: String,
    val name: String,
    val sessionId: String? = null,
    val text: String,
)

@Serializable
private data class CachedReportFileDto(
    val name: String,
    val reference: CachedAttachmentDto? = null,
    val unavailable: String? = null,
)

@Serializable
private data class CachedReportMemorySuggestionDto(
    val operation: String,
    val profile: Boolean,
    val current: String? = null,
    val text: String? = null,
)

@Serializable
private data class CachedWorkerReportDto(
    val title: String,
    val outcome: String,
    val summary: String,
    val sessionId: String? = null,
    val resultChars: Int? = null,
    val files: List<CachedReportFileDto> = emptyList(),
    val memorySuggestions: List<CachedReportMemorySuggestionDto> = emptyList(),
    val resultId: String? = null,
)

@Serializable
private data class CachedSurfaceActionDto(val surfaceId: String, val componentId: String)

@Serializable
private data class CachedMessageDto(
    val id: String,
    val role: String,
    val text: String,
    val status: String,
    val requestId: String? = null,
    val createdAt: Long = 0L,
    val attachments: List<String> = emptyList(),
    val approval: CachedApprovalDto? = null,
    val parts: List<CachedMessagePartDto> = emptyList(),
    val forkable: Boolean = false,
    val editable: Boolean = false,
    val fileReferences: List<CachedAttachmentDto> = emptyList(),
    val runId: String? = null,
    val versions: CachedVersionsDto? = null,
    val error: CachedReplyErrorDto? = null,
    val internal: Boolean = false,
    val takeover: CachedTakeoverDto? = null,
    val trigger: CachedTriggerMessageDto? = null,
    val report: CachedWorkerReportDto? = null,
    val surfaceAction: CachedSurfaceActionDto? = null,
    val finishedAt: Long? = null,
    val mentions: List<MessageMention> = emptyList(),
    val skills: List<SkillOption> = emptyList(),
    val replyTo: MessageReference? = null,
    val isBrief: Boolean = false,
    val location: CachedLocationDto? = null,
)

@Serializable
private data class CachedLocationDto(
    val latitude: Double,
    val longitude: Double,
    val accuracyMeters: Double,
    val capturedAt: Long,
    val precision: String,
)

@Serializable
private data class CachedSpaceSummaryDto(
    val id: String,
    val title: String,
    val description: String,
    val tags: List<String> = emptyList(),
    val status: String,
    val pinned: Boolean,
    val pinScheduleJson: String? = null,
    val viewKind: String,
    val canvasAllowCdn: Boolean,
    val canvasCdnHosts: List<String> = emptyList(),
    val revision: Int,
    val lastViewedRevision: Int,
    val hasUnreadChanges: Boolean,
    val taint: List<String> = emptyList(),
    val pairedAgentId: String? = null,
    val pairedSessionId: String? = null,
    val createdAt: Long,
    val updatedAt: Long,
    val trashedAt: Long? = null,
)

@Serializable
private data class CachedSpaceActorDto(
    val kind: String,
    val id: String? = null,
    val name: String,
)

@Serializable
private data class CachedSpaceRevisionDto(
    val spaceId: String,
    val revision: Int,
    val actor: CachedSpaceActorDto,
    val sessionId: String? = null,
    val sessionTitle: String? = null,
    val runId: String? = null,
    val toolCallId: String? = null,
    val hadOutsideContent: Boolean = false,
    val summary: String,
    val changedPaths: List<String> = emptyList(),
    val createdAt: Long,
    val components: List<JsonObject>? = null,
    val dataModel: JsonObject? = null,
    val canvasHtml: String? = null,
)

@Serializable
private data class CachedSpaceFeedConfigDto(
    val connectorId: String? = null,
    val tool: String? = null,
    val args: JsonObject? = null,
    val transformPath: String? = null,
    val agentId: String? = null,
    val sessionId: String? = null,
    val prompt: String? = null,
)

@Serializable
private data class CachedSpaceFeedDto(
    val id: String,
    val spaceId: String,
    val targetPath: String,
    val sourceKind: String,
    val config: CachedSpaceFeedConfigDto,
    val intervalSec: Int? = null,
    val status: String,
    val lastSyncedAt: Long? = null,
    val lastError: String? = null,
    val createdAt: Long,
    val updatedAt: Long,
)

@Serializable
private data class CachedSpaceDetailDto(
    val space: CachedSpaceSummaryDto,
    val catalogId: String,
    val protocolVersion: String,
    val components: List<JsonObject> = emptyList(),
    val dataModel: JsonObject = JsonObject(emptyMap()),
    val canvasHtml: String? = null,
    val fallback: String,
    val revisions: List<CachedSpaceRevisionDto> = emptyList(),
    val feeds: List<CachedSpaceFeedDto> = emptyList(),
)

/** Lossless JSON codecs for the read-only offline caches in `rei_offline.db`. */
object OfflineCacheCodecs {
    private val json = Json { ignoreUnknownKeys = true }
    private val messageListSerializer = ListSerializer(CachedMessageDto.serializer())

    fun encodeAgent(agent: ChatAgent): String = json.encodeToString(CachedAgentDto.serializer(), agent.toDto())
    fun decodeAgent(raw: String): ChatAgent? =
        runCatching { json.decodeFromString(CachedAgentDto.serializer(), raw).toModel() }.getOrNull()

    fun encodeSession(session: Session): String = json.encodeToString(CachedSessionDto.serializer(), session.toDto())
    fun decodeSession(raw: String): Session? =
        runCatching { json.decodeFromString(CachedSessionDto.serializer(), raw).toModel() }.getOrNull()

    /** The newest [messages] that fit into [maxBytes], or null when not even the last one does. */
    fun encodeNewestMessages(messages: List<Message>, maxBytes: Int): String? {
        val kept = ArrayDeque<String>()
        var size = 2
        for (message in messages.asReversed()) {
            val encoded = json.encodeToString(CachedMessageDto.serializer(), message.toDto())
            size += encoded.encodeToByteArray().size + 1
            if (size > maxBytes) break
            kept.addFirst(encoded)
        }
        return if (kept.isEmpty() && messages.isNotEmpty()) null else kept.joinToString(",", "[", "]")
    }

    fun decodeMessages(raw: String): List<Message> =
        runCatching { json.decodeFromString(messageListSerializer, raw).map { it.toModel() } }.getOrDefault(emptyList())

    fun encodeSpaceSummary(space: SpaceSummary): String =
        json.encodeToString(CachedSpaceSummaryDto.serializer(), space.toDto())
    fun decodeSpaceSummary(raw: String): SpaceSummary? =
        runCatching { json.decodeFromString(CachedSpaceSummaryDto.serializer(), raw).toModel() }.getOrNull()

    fun encodeSpaceDetail(detail: SpaceDetail): String =
        json.encodeToString(CachedSpaceDetailDto.serializer(), detail.toDto())
    fun decodeSpaceDetail(raw: String): SpaceDetail? =
        runCatching { json.decodeFromString(CachedSpaceDetailDto.serializer(), raw).toModel() }.getOrNull()

    private fun ChatAgent.toDto() = CachedAgentDto(
        id = id,
        name = name,
        homeSessionId = homeSessionId,
        avatar = avatar,
        model = model,
        homeModel = homeModel,
        thinkingLevel = thinkingLevel,
        defaultProfile = defaultProfile.wire,
    )

    private fun CachedAgentDto.toModel() = ChatAgent(
        id = id,
        name = name,
        homeSessionId = homeSessionId,
        avatar = avatar,
        model = model,
        homeModel = homeModel,
        thinkingLevel = thinkingLevel,
        defaultProfile = ChatProfile.fromWire(defaultProfile),
    )

    private fun Session.toDto() = CachedSessionDto(
        id = id,
        agentId = agentId,
        title = title,
        preview = preview,
        origin = origin,
        status = status,
        unread = unread,
        pinned = pinned,
        parentId = parentId,
        updatedAt = updatedAt,
        pendingApprovals = pendingApprovals,
        triggerId = triggerId,
        hideInList = hideInList,
        hasBrowser = hasBrowser,
        takeoverPending = takeoverPending,
        profile = profile.wire,
        forkedFromSessionId = forkedFromSessionId,
        forkKind = forkKind.name,
    )

    private fun CachedSessionDto.toModel() = Session(
        id = id,
        agentId = agentId,
        title = title,
        preview = preview,
        origin = origin,
        status = status,
        unread = unread,
        pinned = pinned,
        parentId = parentId,
        updatedAt = updatedAt,
        pendingApprovals = pendingApprovals,
        triggerId = triggerId,
        hideInList = hideInList,
        hasBrowser = hasBrowser,
        takeoverPending = takeoverPending,
        profile = ChatProfile.fromWire(profile),
        forkedFromSessionId = forkedFromSessionId,
        forkKind = ForkKind.entries.firstOrNull { it.name == forkKind } ?: ForkKind.Branched,
    )

    private fun AttachmentRef.toDto() = CachedAttachmentDto(fileId, versionId, name, size, mediaType)
    private fun CachedAttachmentDto.toModel() = AttachmentRef(fileId, versionId, name, size, mediaType)

    private fun ReiApproval.toDto() = CachedApprovalDto(
        id = id,
        number = number,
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
        expiresAt = expiresAt,
        grantLength = grantLength,
        grantExpiresAt = grantExpiresAt,
        resumesTool = resumesTool,
        execution = execution,
        agentId = agentId,
        groupId = groupId,
        createdAt = createdAt,
        decidedAt = decidedAt,
    )

    private fun CachedApprovalDto.toModel() = ReiApproval(
        id = id,
        number = number,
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
        expiresAt = expiresAt,
        grantLength = grantLength,
        grantExpiresAt = grantExpiresAt,
        resumesTool = resumesTool,
        execution = execution,
        agentId = agentId,
        groupId = groupId,
        createdAt = createdAt,
        decidedAt = decidedAt,
    )

    private fun MessagePart.toDto() = when (this) {
        is MessagePart.Text -> CachedMessagePartDto(type = "text", text = text, at = at)
        is MessagePart.Surface -> CachedMessagePartDto(type = "surface", surface = value)
    }

    private fun CachedMessagePartDto.toModel(): MessagePart? = when (type) {
        "text" -> MessagePart.Text(text.orEmpty(), at)
        "surface" -> surface?.let(MessagePart::Surface)
        else -> null
    }

    private fun TriggerMessage.toDto() = CachedTriggerMessageDto(kind.name, triggerId, name, sessionId, text)
    private fun CachedTriggerMessageDto.toModel(): TriggerMessage? {
        val parsed = TriggerMessage.Kind.entries.firstOrNull { it.name == kind } ?: return null
        return TriggerMessage(parsed, triggerId, name, sessionId, text)
    }

    private fun WorkerReport.toDto() = CachedWorkerReportDto(
        title = title,
        outcome = outcome.name,
        summary = summary,
        sessionId = sessionId,
        resultChars = resultChars,
        files = files.map { CachedReportFileDto(it.name, it.reference?.toDto(), it.unavailable) },
        memorySuggestions = memorySuggestions.map {
            CachedReportMemorySuggestionDto(it.operation.name, it.profile, it.current, it.text)
        },
        resultId = resultId,
    )

    private fun CachedWorkerReportDto.toModel(): WorkerReport? {
        val parsed = WorkerReport.Outcome.entries.firstOrNull { it.name == outcome } ?: return null
        return WorkerReport(
            title = title,
            outcome = parsed,
            summary = summary,
            sessionId = sessionId,
            resultChars = resultChars,
            files = files.map { ReportFile(it.name, it.reference?.toModel(), it.unavailable) },
            memorySuggestions = memorySuggestions.mapNotNull { suggestion ->
                val op = ReportMemorySuggestion.Operation.entries.firstOrNull { it.name == suggestion.operation }
                    ?: return@mapNotNull null
                ReportMemorySuggestion(op, suggestion.profile, suggestion.current, suggestion.text)
            },
            resultId = resultId,
        )
    }

    private fun Message.toDto() = CachedMessageDto(
        id = id,
        role = role,
        text = text,
        status = status,
        requestId = requestId,
        createdAt = createdAt,
        attachments = attachments,
        approval = approval?.toDto(),
        parts = parts.map { it.toDto() },
        forkable = forkable,
        editable = editable,
        fileReferences = fileReferences.map { it.toDto() },
        runId = runId,
        versions = versions?.let { CachedVersionsDto(it.index, it.count) },
        error = error?.let { CachedReplyErrorDto(it.code, it.message) },
        internal = internal,
        takeover = takeover?.let { CachedTakeoverDto(it.id, it.status, it.reason, it.title, it.url) },
        trigger = trigger?.toDto(),
        report = report?.toDto(),
        surfaceAction = surfaceAction?.let { CachedSurfaceActionDto(it.first, it.second) },
        finishedAt = finishedAt,
        mentions = mentions,
        skills = skills,
        replyTo = replyTo,
        isBrief = isBrief,
        location = location?.let { CachedLocationDto(it.latitude, it.longitude, it.accuracyMeters, it.capturedAt, it.precision) },
    )

    private fun CachedMessageDto.toModel() = Message(
        id = id,
        role = role,
        text = text,
        status = status,
        requestId = requestId,
        createdAt = createdAt,
        attachments = attachments,
        approval = approval?.toModel(),
        parts = parts.mapNotNull { it.toModel() },
        forkable = forkable,
        editable = editable,
        fileReferences = fileReferences.map { it.toModel() },
        runId = runId,
        versions = versions?.let { MessageVersions(it.index, it.count) },
        error = error?.let { ReplyError(it.code, it.message) },
        internal = internal,
        takeover = takeover?.let { TakeoverInfo(it.id, it.status, it.reason, it.title, it.url) },
        trigger = trigger?.toModel(),
        report = report?.toModel(),
        surfaceAction = surfaceAction?.let { it.surfaceId to it.componentId },
        finishedAt = finishedAt,
        mentions = mentions,
        skills = skills,
        replyTo = replyTo,
        isBrief = isBrief,
        location = location?.let { LocationFix(it.latitude, it.longitude, it.accuracyMeters, it.capturedAt, it.precision) },
    )

    private fun SpaceSummary.toDto() = CachedSpaceSummaryDto(
        id = id,
        title = title,
        description = description,
        tags = tags,
        status = status.wire,
        pinned = pinned,
        pinScheduleJson = pinScheduleJson,
        viewKind = viewKind.wire,
        canvasAllowCdn = canvasAllowCdn,
        canvasCdnHosts = canvasCdnHosts,
        revision = revision,
        lastViewedRevision = lastViewedRevision,
        hasUnreadChanges = hasUnreadChanges,
        taint = taint,
        pairedAgentId = pairedAgentId,
        pairedSessionId = pairedSessionId,
        createdAt = createdAt,
        updatedAt = updatedAt,
        trashedAt = trashedAt,
    )

    private fun CachedSpaceSummaryDto.toModel() = SpaceSummary(
        id = id,
        title = title,
        description = description,
        tags = tags,
        status = SpaceStatus.fromWire(status),
        pinned = pinned,
        pinScheduleJson = pinScheduleJson,
        viewKind = SpaceViewKind.fromWire(viewKind),
        canvasAllowCdn = canvasAllowCdn,
        canvasCdnHosts = canvasCdnHosts,
        revision = revision,
        lastViewedRevision = lastViewedRevision,
        hasUnreadChanges = hasUnreadChanges,
        taint = taint,
        pairedAgentId = pairedAgentId,
        pairedSessionId = pairedSessionId,
        createdAt = createdAt,
        updatedAt = updatedAt,
        trashedAt = trashedAt,
    )

    private fun SpaceRevision.toDto() = CachedSpaceRevisionDto(
        spaceId = spaceId,
        revision = revision,
        actor = CachedSpaceActorDto(actor.kind.wire, actor.id, actor.name),
        sessionId = sessionId,
        sessionTitle = sessionTitle,
        runId = runId,
        toolCallId = toolCallId,
        hadOutsideContent = hadOutsideContent,
        summary = summary,
        changedPaths = changedPaths,
        createdAt = createdAt,
        components = components,
        dataModel = dataModel,
        canvasHtml = canvasHtml,
    )

    private fun CachedSpaceRevisionDto.toModel() = SpaceRevision(
        spaceId = spaceId,
        revision = revision,
        actor = SpaceActor(SpaceActorKind.fromWire(actor.kind), actor.id, actor.name),
        sessionId = sessionId,
        sessionTitle = sessionTitle,
        runId = runId,
        toolCallId = toolCallId,
        hadOutsideContent = hadOutsideContent,
        summary = summary,
        changedPaths = changedPaths,
        createdAt = createdAt,
        components = components,
        dataModel = dataModel,
        canvasHtml = canvasHtml,
    )

    private fun SpaceFeed.toDto() = CachedSpaceFeedDto(
        id = id,
        spaceId = spaceId,
        targetPath = targetPath,
        sourceKind = sourceKind.wire,
        config = CachedSpaceFeedConfigDto(
            connectorId = config.connectorId,
            tool = config.tool,
            args = config.args,
            transformPath = config.transformPath,
            agentId = config.agentId,
            sessionId = config.sessionId,
            prompt = config.prompt,
        ),
        intervalSec = intervalSec,
        status = status.wire,
        lastSyncedAt = lastSyncedAt,
        lastError = lastError,
        createdAt = createdAt,
        updatedAt = updatedAt,
    )

    private fun CachedSpaceFeedDto.toModel() = SpaceFeed(
        id = id,
        spaceId = spaceId,
        targetPath = targetPath,
        sourceKind = SpaceFeedSourceKind.fromWire(sourceKind),
        config = SpaceFeedConfig(
            connectorId = config.connectorId,
            tool = config.tool,
            args = config.args,
            transformPath = config.transformPath,
            agentId = config.agentId,
            sessionId = config.sessionId,
            prompt = config.prompt,
        ),
        intervalSec = intervalSec,
        status = SpaceFeedStatus.fromWire(status),
        lastSyncedAt = lastSyncedAt,
        lastError = lastError,
        createdAt = createdAt,
        updatedAt = updatedAt,
    )

    private fun SpaceDetail.toDto() = CachedSpaceDetailDto(
        space = space.toDto(),
        catalogId = catalogId,
        protocolVersion = protocolVersion,
        components = components,
        dataModel = dataModel,
        canvasHtml = canvasHtml,
        fallback = fallback,
        revisions = revisions.map { it.toDto() },
        feeds = feeds.map { it.toDto() },
    )

    private fun CachedSpaceDetailDto.toModel() = SpaceDetail(
        space = space.toModel(),
        catalogId = catalogId,
        protocolVersion = protocolVersion,
        components = components,
        dataModel = dataModel,
        canvasHtml = canvasHtml,
        fallback = fallback,
        revisions = revisions.map { it.toModel() },
        feeds = feeds.map { it.toModel() },
    )
}
