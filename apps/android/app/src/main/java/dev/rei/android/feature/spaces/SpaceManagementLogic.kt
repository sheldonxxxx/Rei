package dev.rei.android.feature.spaces

import android.content.Context
import androidx.annotation.StringRes
import dev.rei.android.R
import dev.rei.android.data.CreateSpaceFeedRequest
import dev.rei.android.data.PinScheduleField
import dev.rei.android.data.PinScheduleValidationException
import dev.rei.android.data.ReiApiException
import dev.rei.android.data.SpaceAccessEntry
import dev.rei.android.data.SpaceActorKind
import dev.rei.android.data.SpaceFeedConfig
import dev.rei.android.data.SpaceFeedSourceKind
import dev.rei.android.data.SpaceFeedStatus
import dev.rei.android.data.SpacePinSchedule
import dev.rei.android.data.SpaceRevision
import dev.rei.android.data.SpaceStatus
import dev.rei.android.data.SpaceViewKind
import dev.rei.android.data.parsePinSchedule
import dev.rei.android.data.validatePinScheduleJson
import dev.rei.android.ui.UiText
import dev.rei.android.ui.asUiText
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject

// ---- Space details: tags and scheduled pinning ---------------------------------------------------------------

/** Days of week offered by the scheduled-pinning chips, in Sun..Sat order; 0 = Sunday .. 6 = Saturday. */
internal val PinScheduleDayValues: List<Int> = (0..6).toList()

/**
 * The editable fields of a Space pin schedule. Times stay in HH:MM 24-hour form and dates in YYYY-MM-DD, matching
 * [SpacePinSchedule]; empty strings mean "not set". [buildPinScheduleJson] canonicalizes and validates them through
 * [validatePinScheduleJson], so the sheet and the server agree on the stored shape.
 */
internal data class PinScheduleFields(
    val days: List<Int> = emptyList(),
    val startTime: String = "",
    val endTime: String = "",
    val startDate: String = "",
    val endDate: String = "",
    val timeZone: String = "",
) {
    fun isEmpty(): Boolean =
        days.isEmpty() && startTime.isBlank() && endTime.isBlank() && startDate.isBlank() && endDate.isBlank() && timeZone.isBlank()

    fun toggleDay(day: Int): PinScheduleFields =
        copy(days = if (day in days) days - day else (days + day).distinct().sorted())
}

/** Reads the stored pin schedule JSON into editable fields; absent or malformed JSON becomes empty fields. */
internal fun pinScheduleFields(json: String?): PinScheduleFields {
    val schedule = parsePinSchedule(json) ?: return PinScheduleFields()
    return PinScheduleFields(
        days = schedule.days,
        startTime = schedule.startTime.orEmpty(),
        endTime = schedule.endTime.orEmpty(),
        startDate = schedule.startDate.orEmpty(),
        endDate = schedule.endDate.orEmpty(),
        timeZone = schedule.timeZone.orEmpty(),
    )
}

/**
 * Builds the canonical `pinScheduleJson` payload from the fields, or null when nothing is scheduled (which callers send
 * with `clearPinSchedule = true`). Invalid values (bad time/date shape, start after end, unknown time zone) raise
 * [IllegalArgumentException] from [validatePinScheduleJson]; the sheet catches it for live validation.
 */
internal fun buildPinScheduleJson(fields: PinScheduleFields): String? {
    val invalidDay = fields.days.firstOrNull { it !in 0..6 }
    if (invalidDay != null) {
        throw PinScheduleValidationException(
            PinScheduleField.Days,
            "Pin schedule day values must be integers between 0 (Sun) and 6 (Sat).",
        )
    }
    val schedule = SpacePinSchedule(
        days = fields.days.distinct().sorted(),
        startTime = fields.startTime.trim().ifEmpty { null },
        endTime = fields.endTime.trim().ifEmpty { null },
        startDate = fields.startDate.trim().ifEmpty { null },
        endDate = fields.endDate.trim().ifEmpty { null },
        timeZone = fields.timeZone.trim().ifEmpty { null },
    )
    if (schedule.isEmpty()) return null
    return validatePinScheduleJson(schedule.toJsonString())
}

// ---- Feeds ---------------------------------------------------------------------------------------------------

internal const val FeedConnectorMinIntervalSec: Int = 60
internal const val FeedWorkerMinIntervalSec: Int = 300
internal const val FeedMaxIntervalSec: Int = 86_400
internal const val FeedMaxPromptChars: Int = 4_000
internal const val DefaultConnectorFeedInterval: String = "300"
internal const val DefaultWorkerFeedInterval: String = "900"

/** The fields of the Add feed form; [sourceKind] picks which config fields apply. */
internal data class FeedDraft(
    val targetPath: String = "",
    val sourceKind: SpaceFeedSourceKind = SpaceFeedSourceKind.ConnectorTool,
    val connectorId: String = "",
    val tool: String = "",
    val argsJson: String = "{}",
    val transformPath: String = "",
    val agentId: String = "",
    val prompt: String = "",
    val intervalText: String = "900",
    val manual: Boolean = false,
) {
    /**
     * Switches between connector tools and agent workers. When the current interval is missing or below the new kind's
     * floor, it is replaced with that kind's sensible default so the schedule stays valid.
     */
    fun withSourceKind(kind: SpaceFeedSourceKind): FeedDraft {
        if (kind == sourceKind) return this
        val floor = kind.minIntervalSec
        val parsed = intervalText.trim().toIntOrNull()
        val nextInterval = when {
            parsed != null && parsed >= floor -> intervalText
            kind == SpaceFeedSourceKind.WorkerSession -> DefaultWorkerFeedInterval
            else -> DefaultConnectorFeedInterval
        }
        return copy(sourceKind = kind, intervalText = nextInterval)
    }
}

internal val SpaceFeedSourceKind.minIntervalSec: Int
    get() = if (this == SpaceFeedSourceKind.WorkerSession) FeedWorkerMinIntervalSec else FeedConnectorMinIntervalSec

internal enum class FeedField { TargetPath, Connector, Tool, Args, Prompt, Interval }

internal data class FeedDraftError(val field: FeedField, @StringRes val messageRes: Int, val args: List<Any> = emptyList())

internal sealed interface FeedDraftResult {
    data class Ready(val request: CreateSpaceFeedRequest) : FeedDraftResult
    data class Invalid(val errors: List<FeedDraftError>) : FeedDraftResult
}

/**
 * Validates the Add feed form and builds the create request, mirroring the server's rules in `spaces/feeds.ts`:
 * `targetPath` is a JSON pointer beginning with `/` (never `/` itself for a connector tool), connector feeds need a
 * connector and tool plus an optional JSON-object `args`, worker feeds need a prompt up to 4000 characters, and a
 * scheduled interval is an integer in 60..86400 (connector) or 300..86400 (worker) seconds. `manual` sends no
 * interval. Errors are collected per field so the form can show them live.
 */
internal fun feedDraftRequest(draft: FeedDraft): FeedDraftResult {
    val errors = mutableListOf<FeedDraftError>()
    val path = draft.targetPath.trim()
    when {
        path.isEmpty() -> errors += FeedDraftError(FeedField.TargetPath, R.string.space_mgmt_feed_target_required)
        !path.startsWith("/") -> errors += FeedDraftError(FeedField.TargetPath, R.string.space_mgmt_feed_target_slash)
        draft.sourceKind == SpaceFeedSourceKind.ConnectorTool && path == "/" ->
            errors += FeedDraftError(FeedField.TargetPath, R.string.space_mgmt_feed_target_root)
    }
    val intervalSec: Int? = if (draft.manual) {
        null
    } else {
        val floor = draft.sourceKind.minIntervalSec
        val parsed = draft.intervalText.trim().toIntOrNull()
        if (parsed == null || parsed !in floor..FeedMaxIntervalSec) {
            errors += FeedDraftError(FeedField.Interval, R.string.space_mgmt_feed_interval_range, listOf(floor, FeedMaxIntervalSec))
            null
        } else {
            parsed
        }
    }
    val config: SpaceFeedConfig = when (draft.sourceKind) {
        SpaceFeedSourceKind.ConnectorTool -> {
            val connectorId = draft.connectorId.trim()
            val tool = draft.tool.trim()
            if (connectorId.isEmpty()) errors += FeedDraftError(FeedField.Connector, R.string.space_mgmt_feed_connector_required)
            if (tool.isEmpty()) errors += FeedDraftError(FeedField.Tool, R.string.space_mgmt_feed_tool_required)
            val argsText = draft.argsJson.trim()
            val args: JsonObject? = if (argsText.isEmpty()) {
                JsonObject(emptyMap())
            } else {
                when (val parsed = runCatching { Json.parseToJsonElement(argsText) }.getOrNull()) {
                    is JsonObject -> parsed
                    null -> {
                        errors += FeedDraftError(FeedField.Args, R.string.space_mgmt_feed_args_invalid_json)
                        null
                    }
                    else -> {
                        errors += FeedDraftError(FeedField.Args, R.string.space_mgmt_feed_args_object)
                        null
                    }
                }
            }
            SpaceFeedConfig(
                connectorId = connectorId.ifEmpty { null },
                tool = tool.ifEmpty { null },
                args = args,
                transformPath = draft.transformPath.trim().ifEmpty { null },
            )
        }
        SpaceFeedSourceKind.WorkerSession -> {
            val prompt = draft.prompt.trim()
            if (prompt.isEmpty()) {
                errors += FeedDraftError(FeedField.Prompt, R.string.space_mgmt_feed_prompt_required)
            } else if (prompt.length > FeedMaxPromptChars) {
                errors += FeedDraftError(FeedField.Prompt, R.string.space_mgmt_feed_prompt_too_long, listOf(FeedMaxPromptChars))
            }
            SpaceFeedConfig(
                agentId = draft.agentId.trim().ifEmpty { null },
                prompt = prompt,
            )
        }
    }
    if (errors.isNotEmpty()) return FeedDraftResult.Invalid(errors)
    return FeedDraftResult.Ready(
        CreateSpaceFeedRequest(
            targetPath = path,
            sourceKind = draft.sourceKind,
            config = config,
            intervalSec = intervalSec,
            manual = draft.manual,
        ),
    )
}

// ---- Agent access --------------------------------------------------------------------------------------------

/** Mirrors Web `SpaceView.tsx`: Off and All Spaces rows are changed in Agent Settings, not here. */
internal fun spaceAccessRowLocked(entry: SpaceAccessEntry): Boolean =
    entry.capability == "off" || entry.scopeMode == "all"

@StringRes
internal fun spaceAccessSummaryRes(entry: SpaceAccessEntry): Int = when {
    entry.capability == "off" -> R.string.space_mgmt_access_off
    entry.scopeMode == "all" -> if (entry.capability == "read_write") R.string.space_mgmt_access_all_rw else R.string.space_mgmt_access_all_ro
    entry.capability == "read_write" -> R.string.space_mgmt_access_selected_rw
    else -> R.string.space_mgmt_access_selected_ro
}

/** Why a locked row cannot be toggled here, or null for a row the user controls. */
@StringRes
internal fun spaceAccessHintRes(entry: SpaceAccessEntry): Int? = when {
    entry.capability == "off" -> R.string.space_mgmt_access_off_hint
    entry.scopeMode == "all" -> R.string.space_mgmt_access_all_hint
    else -> null
}

// ---- Revision history ----------------------------------------------------------------------------------------

internal enum class RevisionPreviewKind { A2ui, Canvas, Pruned }

/** Chooses how a historical snapshot is previewed; a revision with neither components nor canvas HTML is pruned. */
internal fun revisionPreviewKind(revision: SpaceRevision, viewKind: SpaceViewKind): RevisionPreviewKind = when {
    revision.components == null && revision.canvasHtml == null -> RevisionPreviewKind.Pruned
    viewKind == SpaceViewKind.Canvas -> RevisionPreviewKind.Canvas
    revision.components != null -> RevisionPreviewKind.A2ui
    else -> RevisionPreviewKind.Canvas
}

/**
 * Restore is offered only for a non-head revision of an active Space whose snapshot was kept (pruned snapshots
 * cannot be restored; archived Spaces are read-only).
 */
internal fun canRestoreRevision(
    revision: Int,
    headRevision: Int,
    status: SpaceStatus,
    previewKind: RevisionPreviewKind,
): Boolean = revision != headRevision && status != SpaceStatus.Archived && previewKind != RevisionPreviewKind.Pruned

@StringRes
internal fun spaceActorKindRes(kind: SpaceActorKind): Int = when (kind) {
    SpaceActorKind.User -> R.string.space_mgmt_actor_user
    SpaceActorKind.Agent -> R.string.space_mgmt_actor_agent
    SpaceActorKind.Trigger -> R.string.space_mgmt_actor_trigger
    SpaceActorKind.Feed -> R.string.space_mgmt_actor_feed
}

// ---- Export --------------------------------------------------------------------------------------------------

internal const val SpaceExportMarkdownFormat: String = "md"
internal const val SpaceExportHtmlFormat: String = "html"
internal const val SpaceExportMaxBaseLength: Int = 60

/** Export format sent to the server and used for the suggested filename: only "html" is HTML, everything else is Markdown. */
internal fun spaceExportFormat(format: String): String =
    if (format.trim().equals(SpaceExportHtmlFormat, ignoreCase = true)) SpaceExportHtmlFormat else SpaceExportMarkdownFormat

/** The MIME type a CreateDocument picker uses for [format]. */
internal fun spaceExportMimeType(format: String): String =
    if (spaceExportFormat(format) == SpaceExportHtmlFormat) "text/html" else "text/markdown"

/**
 * The suggested filename for a Space export: a lowercase ASCII slug of the title (runs of non-alphanumerics become one
 * hyphen, trimmed, at most 60 characters) plus `.md` or `.html`, falling back to `space` when nothing remains.
 */
internal fun spaceExportFilename(title: String, format: String): String {
    val base = title.trim().lowercase()
        .replace(Regex("[^a-z0-9]+"), "-")
        .trim('-')
        .take(SpaceExportMaxBaseLength)
        .trim('-')
        .ifEmpty { "space" }
    return base + "." + spaceExportFormat(format)
}

// ---- Feed labels ---------------------------------------------------------------------------------------------

@StringRes
internal fun spaceFeedStatusRes(status: SpaceFeedStatus): Int = when (status) {
    SpaceFeedStatus.Idle -> R.string.space_mgmt_feed_status_idle
    SpaceFeedStatus.Syncing -> R.string.space_mgmt_feed_status_syncing
    SpaceFeedStatus.Error -> R.string.space_mgmt_feed_status_error
    SpaceFeedStatus.Paused -> R.string.space_mgmt_feed_status_paused
}

@StringRes
internal fun spaceFeedSourceRes(kind: SpaceFeedSourceKind): Int = when (kind) {
    SpaceFeedSourceKind.ConnectorTool -> R.string.space_mgmt_feed_source_connector
    SpaceFeedSourceKind.WorkerSession -> R.string.space_mgmt_feed_source_worker
}
/** Localized failure text shared by the Space management sheets. */
internal fun spaceErrorMessage(context: Context, failure: Exception, @StringRes fallbackRes: Int): String =
    failure.asUiText(UiText.Resource(fallbackRes)).asString(context)

/** Reports sign-out/upgrade failures through the session instead of leaving only an inline sheet error. */
internal fun reportSpaceAuthFailure(failure: Exception, onAuthFailure: (ReiApiException) -> Unit) {
    if (failure is ReiApiException && failure.status in setOf(401, 426)) onAuthFailure(failure)
}
