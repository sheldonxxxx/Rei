package dev.rei.android.data

import dev.rei.android.data.api.SpaceAccessEntry as ApiSpaceAccessEntry
import dev.rei.android.data.api.SpaceActor as ApiSpaceActor
import dev.rei.android.data.api.SpaceBlueprintSummary as ApiSpaceBlueprintSummary
import dev.rei.android.data.api.SpaceDetail as ApiSpaceDetail
import dev.rei.android.data.api.SpaceFeed as ApiSpaceFeed
import dev.rei.android.data.api.SpaceFeedConfig as ApiSpaceFeedConfig
import dev.rei.android.data.api.SpaceRevision as ApiSpaceRevision
import dev.rei.android.data.api.SpaceSummary as ApiSpaceSummary
import java.nio.charset.StandardCharsets
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put

// ---- Spaces protocol models ----------------------------------------------------------------------------------------

enum class SpaceStatus(val wire: String) {
    Active("active"),
    Archived("archived");

    companion object {
        fun fromWire(value: String?): SpaceStatus = entries.firstOrNull { it.wire == value } ?: Active
    }
}

enum class SpaceViewKind(val wire: String) {
    A2ui("a2ui"),
    Canvas("canvas");

    companion object {
        fun fromWire(value: String?): SpaceViewKind = entries.firstOrNull { it.wire == value } ?: A2ui
    }
}

enum class SpaceActorKind(val wire: String) {
    User("user"),
    Agent("agent"),
    Trigger("trigger"),
    Feed("feed");

    companion object {
        fun fromWire(value: String?): SpaceActorKind = entries.firstOrNull { it.wire == value } ?: User
    }
}

enum class SpaceDataOpKind(val wire: String) {
    Set("set"),
    Toggle("toggle"),
    Append("append"),
    Remove("remove");

    companion object {
        fun fromWire(value: String?): SpaceDataOpKind = entries.firstOrNull { it.wire == value } ?: Set
    }
}

enum class SpaceFeedSourceKind(val wire: String) {
    ConnectorTool("connector_tool"),
    WorkerSession("worker_session");

    companion object {
        fun fromWire(value: String?): SpaceFeedSourceKind = entries.firstOrNull { it.wire == value } ?: ConnectorTool
    }
}

enum class SpaceFeedStatus(val wire: String) {
    Idle("idle"),
    Syncing("syncing"),
    Error("error"),
    Paused("paused");

    companion object {
        fun fromWire(value: String?): SpaceFeedStatus = entries.firstOrNull { it.wire == value } ?: Idle
    }
}

data class SpaceActor(
    val kind: SpaceActorKind,
    val id: String?,
    val name: String,
)

data class SpaceDataOp(
    val op: SpaceDataOpKind,
    val path: String,
    val value: JsonElement? = null,
    val clearPath: String? = null,
)

data class SpaceFeedConfig(
    val connectorId: String? = null,
    val tool: String? = null,
    val args: JsonObject? = null,
    val transformPath: String? = null,
    val agentId: String? = null,
    val sessionId: String? = null,
    val prompt: String? = null,
)

data class SpaceFeed(
    val id: String,
    val spaceId: String,
    val targetPath: String,
    val sourceKind: SpaceFeedSourceKind,
    val config: SpaceFeedConfig,
    val intervalSec: Int?,
    val status: SpaceFeedStatus,
    val lastSyncedAt: Long?,
    val lastError: String?,
    val createdAt: Long,
    val updatedAt: Long,
)

data class SpaceSummary(
    val id: String,
    val title: String,
    val description: String,
    val tags: List<String>,
    val status: SpaceStatus,
    val pinned: Boolean,
    val pinScheduleJson: String?,
    val viewKind: SpaceViewKind,
    val canvasAllowCdn: Boolean,
    val canvasCdnHosts: List<String>,
    val revision: Int,
    val lastViewedRevision: Int,
    val hasUnreadChanges: Boolean,
    val taint: List<String>,
    val pairedAgentId: String?,
    val pairedSessionId: String?,
    val createdAt: Long,
    val updatedAt: Long,
    val trashedAt: Long?,
)

data class SpaceRevision(
    val spaceId: String,
    val revision: Int,
    val actor: SpaceActor,
    val sessionId: String?,
    val sessionTitle: String?,
    val runId: String?,
    val toolCallId: String?,
    val hadOutsideContent: Boolean,
    val summary: String,
    val changedPaths: List<String>,
    val createdAt: Long,
    /** Present for revisions within the kept snapshot window. */
    val components: List<JsonObject>? = null,
    /** Present for revisions within the kept snapshot window. */
    val dataModel: JsonObject? = null,
    /** Present for canvas revisions within the kept snapshot window. */
    val canvasHtml: String? = null,
)

data class SpaceDetail(
    val space: SpaceSummary,
    val catalogId: String,
    val protocolVersion: String,
    val components: List<JsonObject>,
    val dataModel: JsonObject,
    val canvasHtml: String?,
    val fallback: String,
    val revisions: List<SpaceRevision>,
    val feeds: List<SpaceFeed>,
)

data class SpaceListResponse(val spaces: List<SpaceSummary>, val trashedCount: Int)

data class SpaceBlueprintSummary(
    val id: String,
    val source: String,
    val skillId: String?,
    val name: String,
    val description: String,
    val viewKind: SpaceViewKind,
    val tags: List<String>,
)

data class SpaceAccessEntry(
    val agentId: String,
    val agentName: String,
    val agentAvatar: String,
    val capability: String,
    val scopeMode: String,
    val hasAccess: Boolean,
)

data class SpaceAccessUpdate(val agentId: String, val allow: Boolean)

data class SpaceActionResponse(
    val sessionId: String,
    val messageId: String,
    val runId: String,
)

data class SpacePairedSessionResponse(val sessionId: String, val agentId: String)

data class SpaceCanvasFrame(val html: String, val csp: String?)

data class SpaceExportResult(val bytes: ByteArray, val filename: String, val mediaType: String)

data class DownloadedFile(val bytes: ByteArray, val mediaType: String)

data class CreateSpaceRequest(
    val title: String,
    val description: String? = null,
    val tags: List<String> = emptyList(),
    val pinned: Boolean? = null,
    val pinScheduleJson: String? = null,
    val pairedAgentId: String? = null,
    val viewKind: SpaceViewKind? = null,
    val blueprintId: String? = null,
    val components: List<JsonObject>? = null,
    val dataModel: JsonObject? = null,
    val canvasHtml: String? = null,
    val canvasAllowCdn: Boolean? = null,
    val fallback: String? = null,
)

data class UpdateSpaceRequest(
    val title: String? = null,
    val description: String? = null,
    val tags: List<String>? = null,
    val status: SpaceStatus? = null,
    val pinned: Boolean? = null,
    val pinScheduleJson: String? = null,
    val pairedAgentId: String? = null,
    val canvasAllowCdn: Boolean? = null,
    /** Sends `pinScheduleJson: null` to clear the schedule. */
    val clearPinSchedule: Boolean = false,
    /** Sends `pairedAgentId: null` to unpair the agent. */
    val clearPairedAgentId: Boolean = false,
)

data class CreateSpaceFeedRequest(
    val targetPath: String,
    val sourceKind: SpaceFeedSourceKind,
    val config: SpaceFeedConfig,
    val intervalSec: Int? = null,
    /** Include `intervalSec: null` (manual refresh only) explicitly. */
    val manual: Boolean = false,
)

// ---- Decoding ------------------------------------------------------------------------------------------------------

// Spaces are read with the generated models (`api/ApiModels.kt`, from the published contract): a field the contract
// requires must be there, and fields a newer server adds are ignored. A2UI components stay raw JSON, because the
// contract only names a component's id and kind and the renderer reads every property.

private fun JsonObject.rawObjects(key: String): List<JsonObject> =
    (this[key] as? JsonArray).orEmpty().map { it.jsonObject }

private fun ApiSpaceActor.toActor() = SpaceActor(SpaceActorKind.fromWire(kind), id, name)

internal fun JsonObject.spaceSummary(): SpaceSummary = ApiJson.decodeFromJsonElement<ApiSpaceSummary>(this).toSummary()

internal fun ApiSpaceSummary.toSummary() = SpaceSummary(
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
    revision = revision.toInt(),
    lastViewedRevision = lastViewedRevision.toInt(),
    hasUnreadChanges = hasUnreadChanges,
    taint = taint,
    pairedAgentId = pairedAgentId,
    pairedSessionId = pairedSessionId,
    createdAt = createdAt.toLong(),
    updatedAt = updatedAt.toLong(),
    trashedAt = trashedAt?.toLong(),
)

private fun ApiSpaceFeedConfig.toConfig() = SpaceFeedConfig(
    connectorId = connectorId,
    tool = tool,
    args = args?.let(::JsonObject),
    transformPath = transformPath,
    agentId = agentId,
    sessionId = sessionId,
    prompt = prompt,
)

internal fun JsonObject.spaceFeed(): SpaceFeed = ApiJson.decodeFromJsonElement<ApiSpaceFeed>(this).toFeed()

internal fun ApiSpaceFeed.toFeed() = SpaceFeed(
    id = id,
    spaceId = spaceId,
    targetPath = targetPath,
    sourceKind = SpaceFeedSourceKind.fromWire(sourceKind),
    config = config.toConfig(),
    intervalSec = intervalSec?.toInt(),
    status = SpaceFeedStatus.fromWire(status),
    lastSyncedAt = lastSyncedAt?.toLong(),
    lastError = lastError,
    createdAt = createdAt.toLong(),
    updatedAt = updatedAt.toLong(),
)

internal fun JsonObject.spaceRevision(): SpaceRevision {
    val revision = ApiJson.decodeFromJsonElement<ApiSpaceRevision>(this)
    return SpaceRevision(
        spaceId = revision.spaceId,
        revision = revision.revision.toInt(),
        actor = revision.actor.toActor(),
        sessionId = revision.sessionId,
        sessionTitle = revision.sessionTitle,
        runId = revision.runId,
        toolCallId = revision.toolCallId,
        hadOutsideContent = revision.hadOutsideContent,
        summary = revision.summary,
        changedPaths = revision.changedPaths,
        createdAt = revision.createdAt.toLong(),
        components = revision.components?.let { rawObjects("components") },
        dataModel = revision.dataModel?.let(::JsonObject),
        canvasHtml = revision.canvasHtml,
    )
}

internal fun JsonObject.spaceDetail(): SpaceDetail {
    val detail = ApiJson.decodeFromJsonElement<ApiSpaceDetail>(this)
    return SpaceDetail(
        space = detail.space.toSummary(),
        catalogId = detail.catalogId,
        protocolVersion = detail.protocolVersion,
        components = rawObjects("components"),
        dataModel = JsonObject(detail.dataModel),
        canvasHtml = detail.canvasHtml,
        fallback = detail.fallback,
        revisions = rawObjects("revisions").map { it.spaceRevision() },
        feeds = detail.feeds.map { it.toFeed() },
    )
}

internal fun JsonObject.spaceBlueprint(): SpaceBlueprintSummary =
    ApiJson.decodeFromJsonElement<ApiSpaceBlueprintSummary>(this).let {
        SpaceBlueprintSummary(it.id, it.source, it.skillId, it.name, it.description, SpaceViewKind.fromWire(it.viewKind), it.tags)
    }

internal fun JsonObject.spaceAccessEntry(): SpaceAccessEntry =
    ApiJson.decodeFromJsonElement<ApiSpaceAccessEntry>(this).let {
        SpaceAccessEntry(it.agentId, it.agentName, it.agentAvatar, it.capability, it.scopeMode, it.hasAccess)
    }

internal fun JsonObject.spacePairedSession(): SpacePairedSessionResponse = SpacePairedSessionResponse(
    sessionId = optionalString("sessionId").orEmpty(),
    agentId = optionalString("agentId").orEmpty(),
)

internal fun JsonObject.spaceActionResponse(): SpaceActionResponse = SpaceActionResponse(
    sessionId = optionalString("sessionId").orEmpty(),
    messageId = optionalString("messageId").orEmpty(),
    runId = optionalString("runId").orEmpty(),
)

// ---- Encoding ------------------------------------------------------------------------------------------------------

internal fun SpaceFeedConfig.toJson(): JsonObject = buildJsonObject {
    connectorId?.let { put("connectorId", it) }
    tool?.let { put("tool", it) }
    args?.let { put("args", it) }
    transformPath?.let { put("transformPath", it) }
    agentId?.let { put("agentId", it) }
    sessionId?.let { put("sessionId", it) }
    prompt?.let { put("prompt", it) }
}

internal fun SpaceDataOp.toJson(): JsonObject = buildJsonObject {
    put("op", op.wire)
    put("path", path)
    if (value != null) put("value", value)
    clearPath?.let { put("clearPath", it) }
}

/** Comma-separated tags, trimmed, with blank entries and duplicates removed in first-seen order. */
fun parseSpaceTags(text: String): List<String> =
    text.split(',').map { it.trim() }.filter { it.isNotEmpty() }.distinct()

private fun CreateSpaceRequest.toJson(): JsonObject = buildJsonObject {
    put("title", title.trim())
    description?.let { put("description", it) }
    if (tags.isNotEmpty()) put("tags", JsonArray(tags.map(::JsonPrimitive)))
    pinned?.let { put("pinned", it) }
    pinScheduleJson?.let { put("pinScheduleJson", it) }
    pairedAgentId?.let { put("pairedAgentId", it) }
    viewKind?.let { put("viewKind", it.wire) }
    blueprintId?.let { put("blueprintId", it) }
    components?.let { list -> put("components", JsonArray(list)) }
    dataModel?.let { put("dataModel", it) }
    canvasHtml?.let { put("canvasHtml", it) }
    canvasAllowCdn?.let { put("canvasAllowCdn", it) }
    fallback?.let { put("fallback", it) }
}

private fun UpdateSpaceRequest.toJson(): JsonObject = buildJsonObject {
    title?.let { put("title", it) }
    description?.let { put("description", it) }
    tags?.let { list -> put("tags", JsonArray(list.map(::JsonPrimitive))) }
    status?.let { put("status", it.wire) }
    pinned?.let { put("pinned", it) }
    when {
        clearPinSchedule -> put("pinScheduleJson", JsonNull)
        pinScheduleJson != null -> put("pinScheduleJson", pinScheduleJson)
    }
    when {
        clearPairedAgentId -> put("pairedAgentId", JsonNull)
        pairedAgentId != null -> put("pairedAgentId", pairedAgentId)
    }
    canvasAllowCdn?.let { put("canvasAllowCdn", it) }
}

private fun CreateSpaceFeedRequest.toJson(): JsonObject = buildJsonObject {
    put("targetPath", targetPath)
    put("sourceKind", sourceKind.wire)
    put("config", config.toJson())
    if (intervalSec != null) put("intervalSec", intervalSec) else if (manual) put("intervalSec", JsonNull)
}

private fun SpaceAccessUpdate.toJson(): JsonObject = buildJsonObject {
    put("agentId", agentId)
    put("allow", allow)
}

private fun parseDownloadFilename(disposition: String?, fallback: String): String {
    if (disposition.isNullOrBlank()) return fallback
    val encoded = Regex("filename\\*=UTF-8''([^;]+)", RegexOption.IGNORE_CASE).find(disposition)?.groupValues?.getOrNull(1)
    if (encoded != null) {
        return runCatching { java.net.URLDecoder.decode(encoded.replace("+", "%2B"), "UTF-8") }.getOrNull() ?: fallback
    }
    val plain = Regex("filename=\"?([^\";]+)\"?", RegexOption.IGNORE_CASE).find(disposition)?.groupValues?.getOrNull(1)?.trim()
    return plain?.takeIf { it.isNotEmpty() } ?: fallback
}

// ---- ReiApi endpoints ----------------------------------------------------------------------------------------------

private fun ReiApi.spacePath(vararg segments: String): List<String> = listOf("api", "spaces") + segments

/** GET /api/spaces. */
suspend fun ReiApi.spaces(status: String? = "active", query: String? = null, tag: String? = null): SpaceListResponse {
    val params = buildMap {
        if (!status.isNullOrBlank()) put("status", status)
        if (!query.isNullOrBlank()) put("q", query.trim())
        if (!tag.isNullOrBlank()) put("tag", tag)
    }
    val body = request("GET", spacePath(), query = params)
    return SpaceListResponse(
        spaces = body.objects("spaces").map { it.spaceSummary() },
        trashedCount = (body["trashedCount"] as? JsonPrimitive)?.intOrNull ?: 0,
    )
}

/** GET /api/spaces/blueprints. */
suspend fun ReiApi.spaceBlueprints(): List<SpaceBlueprintSummary> =
    request("GET", spacePath("blueprints")).objects("blueprints").map { it.spaceBlueprint() }

/** GET /api/spaces/trash. */
suspend fun ReiApi.spaceTrash(): List<SpaceSummary> =
    request("GET", spacePath("trash")).objects("spaces").map { it.spaceSummary() }

/** GET /api/spaces/tags. */
suspend fun ReiApi.spaceTags(): List<String> =
    (request("GET", spacePath("tags"))["tags"] as? JsonArray).orEmpty().mapNotNull { (it as? JsonPrimitive)?.content }

/** POST /api/spaces. */
suspend fun ReiApi.createSpace(request: CreateSpaceRequest): SpaceDetail =
    this.request("POST", spacePath(), request.toJson()).obj("space").spaceDetail()

/** GET /api/spaces/:id. */
suspend fun ReiApi.space(id: String): SpaceDetail =
    request("GET", spacePath(id)).obj("space").spaceDetail()

/** GET /api/spaces/:id/canvas — raw wrapped HTML and its Content-Security-Policy header. */
suspend fun ReiApi.spaceCanvasFrame(id: String, nonce: String, frameKey: String, scheme: String): SpaceCanvasFrame {
    val query = buildMap {
        put("nonce", nonce)
        if (frameKey.isNotBlank()) put("k", frameKey.take(120))
        put("scheme", scheme)
    }
    val raw = rawResponse(authenticatedRequest(spacePath(id, "canvas"), query).build())
    return SpaceCanvasFrame(
        html = raw.bytes.toString(StandardCharsets.UTF_8),
        csp = raw.header("Content-Security-Policy"),
    )
}

/** GET /api/spaces/:id/export?format=md|html. */
suspend fun ReiApi.spaceExport(id: String, format: String): SpaceExportResult {
    val normalized = if (format == "html") "html" else "md"
    val raw = rawResponse(authenticatedRequest(spacePath(id, "export"), mapOf("format" to normalized)).build())
    val filename = parseDownloadFilename(raw.header("Content-Disposition"), "space.$normalized")
    return SpaceExportResult(
        bytes = raw.bytes,
        filename = filename,
        mediaType = raw.header("Content-Type")?.substringBefore(';')?.trim().orEmpty().ifEmpty {
            if (normalized == "html") "text/html" else "text/markdown"
        },
    )
}

/** GET /api/spaces/:id/revisions/:revision. */
suspend fun ReiApi.spaceRevision(id: String, revision: Int): SpaceRevision =
    request("GET", spacePath(id, "revisions", revision.toString())).obj("revision").spaceRevision()

/** PATCH /api/spaces/:id. */
suspend fun ReiApi.updateSpace(id: String, patch: UpdateSpaceRequest): SpaceDetail =
    request("PATCH", spacePath(id), patch.toJson()).obj("space").spaceDetail()

/** POST /api/spaces/:id/mutate. One-shot body so retries cannot reuse a consumed request body. */
suspend fun ReiApi.mutateSpace(id: String, requestId: String, baseRevision: Int, op: SpaceDataOp): SpaceDetail {
    val body = buildJsonObject {
        put("requestId", requestId)
        put("baseRevision", baseRevision)
        put("op", op.op.wire)
        put("path", op.path)
        if (op.value != null) put("value", op.value)
        op.clearPath?.let { put("clearPath", it) }
    }
    return request("POST", spacePath(id, "mutate"), body, oneShot = true).obj("space").spaceDetail()
}

/** POST /api/spaces/:id/actions. */
suspend fun ReiApi.spaceAction(
    id: String,
    requestId: String,
    revision: Int,
    action: JsonObject,
    dataModel: JsonObject,
): SpaceActionResponse = request("POST", spacePath(id, "actions"), buildJsonObject {
    put("requestId", requestId)
    put("revision", revision)
    put("action", action)
    put("dataModel", dataModel)
}, oneShot = true).spaceActionResponse()

/** POST /api/spaces/:id/viewed. */
suspend fun ReiApi.markSpaceViewed(id: String): SpaceDetail =
    request("POST", spacePath(id, "viewed")).obj("space").spaceDetail()

/** POST /api/spaces/:id/restore-revision. */
suspend fun ReiApi.restoreSpaceRevision(id: String, revision: Int): SpaceDetail =
    request("POST", spacePath(id, "restore-revision"), buildJsonObject { put("revision", revision) }).obj("space").spaceDetail()

/** POST /api/spaces/:id/trash. */
suspend fun ReiApi.trashSpace(id: String): SpaceDetail =
    request("POST", spacePath(id, "trash")).obj("space").spaceDetail()

/** POST /api/spaces/:id/restore. */
suspend fun ReiApi.restoreSpace(id: String): SpaceDetail =
    request("POST", spacePath(id, "restore")).obj("space").spaceDetail()

/** DELETE /api/spaces/:id with explicit confirmation. */
suspend fun ReiApi.purgeSpace(id: String) {
    request("DELETE", spacePath(id), buildJsonObject { put("confirm", true) })
}

/** GET /api/spaces/:id/access. */
suspend fun ReiApi.spaceAccess(id: String): List<SpaceAccessEntry> =
    request("GET", spacePath(id, "access")).objects("agents").map { it.spaceAccessEntry() }

/** PATCH /api/spaces/:id/access. */
suspend fun ReiApi.updateSpaceAccess(id: String, updates: List<SpaceAccessUpdate>): List<SpaceAccessEntry> =
    request("PATCH", spacePath(id, "access"), buildJsonObject {
        put("updates", JsonArray(updates.map { it.toJson() }))
    }).objects("agents").map { it.spaceAccessEntry() }

/** GET /api/spaces/:id/feeds. */
suspend fun ReiApi.spaceFeeds(id: String): List<SpaceFeed> =
    request("GET", spacePath(id, "feeds")).objects("feeds").map { it.spaceFeed() }

/** POST /api/spaces/:id/feeds. */
suspend fun ReiApi.createSpaceFeed(id: String, request: CreateSpaceFeedRequest): SpaceFeed =
    this.request("POST", spacePath(id, "feeds"), request.toJson()).obj("feed").spaceFeed()

/** DELETE /api/spaces/:id/feeds/:feedId. */
suspend fun ReiApi.deleteSpaceFeed(id: String, feedId: String) {
    request("DELETE", spacePath(id, "feeds", feedId))
}

/** POST /api/spaces/:id/feeds/:feedId/refresh. */
suspend fun ReiApi.refreshSpaceFeed(id: String, feedId: String): SpaceFeed =
    request("POST", spacePath(id, "feeds", feedId, "refresh")).obj("feed").spaceFeed()

/** POST /api/spaces/:id/paired-session. */
suspend fun ReiApi.ensureSpacePairedSession(id: String, agentId: String? = null): SpacePairedSessionResponse =
    request("POST", spacePath(id, "paired-session"), buildJsonObject {
        if (!agentId.isNullOrBlank()) put("agentId", agentId)
    }).spacePairedSession()

/** Fetches authenticated bytes for a library file version (optionally its thumbnail), bounded when [maxBytes] is set. */
suspend fun ReiApi.fetchFileBytes(
    fileId: String,
    versionId: String,
    thumbnail: Boolean = false,
    maxBytes: Long? = null,
): DownloadedFile {
    val raw = rawResponse(fileRequest(fileId, versionId, thumbnail), maxBytes)
    return DownloadedFile(raw.bytes, raw.header("Content-Type")?.substringBefore(';')?.trim().orEmpty().ifEmpty { "application/octet-stream" })
}
