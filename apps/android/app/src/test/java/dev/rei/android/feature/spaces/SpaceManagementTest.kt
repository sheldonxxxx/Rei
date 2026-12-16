package dev.rei.android.feature.spaces

import dev.rei.android.R
import dev.rei.android.data.SpaceAccessEntry
import dev.rei.android.data.SpaceActor
import dev.rei.android.data.SpaceActorKind
import dev.rei.android.data.SpaceFeedSourceKind
import dev.rei.android.data.SpaceFeedStatus
import dev.rei.android.data.SpaceRevision
import dev.rei.android.data.SpaceStatus
import dev.rei.android.data.SpaceViewKind
import dev.rei.android.data.parseSpaceTags
import dev.rei.android.data.parsePinSchedule
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class SpaceManagementTest {
    // ---- Pin schedule draft ---------------------------------------------------------------------------------

    @Test
    fun pinScheduleDraftRoundTripsThroughCanonicalJson() {
        val draft = PinScheduleFields(
            days = listOf(6, 0, 1, 1),
            startTime = "09:00",
            endTime = "17:30",
            startDate = "2026-01-05",
            endDate = "2026-12-31",
            timeZone = "Asia/Macau",
        )
        val json = buildPinScheduleJson(draft)
        assertNotNull(json)
        val parsed = parsePinSchedule(json)
        assertNotNull(parsed)
        assertEquals(listOf(0, 1, 6), parsed!!.days)
        assertEquals("09:00", parsed.startTime)
        assertEquals("17:30", parsed.endTime)
        assertEquals("2026-01-05", parsed.startDate)
        assertEquals("2026-12-31", parsed.endDate)
        assertEquals("Asia/Macau", parsed.timeZone)

        val fields = pinScheduleFields(json)
        assertEquals(
            PinScheduleFields(listOf(0, 1, 6), "09:00", "17:30", "2026-01-05", "2026-12-31", "Asia/Macau"),
            fields,
        )
        assertEquals(json, buildPinScheduleJson(fields))
    }

    @Test
    fun emptyOrBlankPinScheduleBuildsNullToClear() {
        assertNull(buildPinScheduleJson(PinScheduleFields()))
        assertNull(buildPinScheduleJson(PinScheduleFields(startTime = "  ", timeZone = " ")))
        assertTrue(PinScheduleFields().isEmpty())
        assertFalse(PinScheduleFields(days = listOf(0)).isEmpty())
        assertEquals(PinScheduleFields(), pinScheduleFields(null))
        assertEquals(PinScheduleFields(), pinScheduleFields(""))
        assertEquals(PinScheduleFields(), pinScheduleFields("not json"))
    }

    @Test
    fun pinScheduleDaysUseSundayZeroThroughSaturdaySix() {
        assertEquals(listOf(0, 1, 2, 3, 4, 5, 6), PinScheduleDayValues)
        val fields = PinScheduleFields(days = listOf(0, 6)).toggleDay(3).toggleDay(6)
        assertEquals(listOf(0, 3), fields.days)
        val json = buildPinScheduleJson(fields)
        assertEquals(listOf(0, 3), parsePinSchedule(json)!!.days)
        assertEquals(listOf(0, 3), pinScheduleFields(json).days)
    }

    @Test
    fun pinScheduleRejectsInvalidDatesTimesDayValuesAndTimeZones() {
        fun fails(fields: PinScheduleFields) {
            try {
                buildPinScheduleJson(fields)
                fail("expected IllegalArgumentException for " + fields)
            } catch (_: IllegalArgumentException) {
                // expected
            }
        }
        fails(PinScheduleFields(startDate = "2026-02-01", endDate = "2026-01-01"))
        fails(PinScheduleFields(startTime = "9:00"))
        fails(PinScheduleFields(endTime = "24:00"))
        fails(PinScheduleFields(startDate = "2026-1-5"))
        fails(PinScheduleFields(timeZone = "Mars/Olympus"))
        fails(PinScheduleFields(days = listOf(7)))
        fails(PinScheduleFields(days = listOf(-1)))
    }

    // ---- Tags -----------------------------------------------------------------------------------------------

    @Test
    fun tagsAreTrimmedAndDeduplicated() {
        assertEquals(listOf("work", "planning"), parseSpaceTags(" work, , planning , work "))
        assertEquals(emptyList<String>(), parseSpaceTags("  "))
    }

    // ---- Feeds ----------------------------------------------------------------------------------------------

    private fun connectorDraft(
        targetPath: String = "/feed",
        connectorId: String = "c1",
        tool: String = "search",
        argsJson: String = "{\"limit\": 5}",
        transformPath: String = "/items",
        intervalText: String = "60",
        manual: Boolean = false,
    ) = FeedDraft(
        targetPath = targetPath,
        sourceKind = SpaceFeedSourceKind.ConnectorTool,
        connectorId = connectorId,
        tool = tool,
        argsJson = argsJson,
        transformPath = transformPath,
        intervalText = intervalText,
        manual = manual,
    )

    private fun workerDraft(
        targetPath: String = "/summary",
        agentId: String = "",
        prompt: String = "Check open PRs.",
        intervalText: String = "300",
        manual: Boolean = false,
    ) = FeedDraft(
        targetPath = targetPath,
        sourceKind = SpaceFeedSourceKind.WorkerSession,
        agentId = agentId,
        prompt = prompt,
        intervalText = intervalText,
        manual = manual,
    )

    private fun invalidErrors(draft: FeedDraft): List<FeedDraftError> {
        val result = feedDraftRequest(draft)
        assertTrue("expected invalid for " + draft + " but was " + result, result is FeedDraftResult.Invalid)
        return (result as FeedDraftResult.Invalid).errors
    }

    @Test
    fun connectorFeedBuildsRequestWithParsedArgsAndInterval() {
        val result = feedDraftRequest(connectorDraft())
        assertTrue(result is FeedDraftResult.Ready)
        val request = (result as FeedDraftResult.Ready).request
        assertEquals("/feed", request.targetPath)
        assertEquals(SpaceFeedSourceKind.ConnectorTool, request.sourceKind)
        assertEquals("c1", request.config.connectorId)
        assertEquals("search", request.config.tool)
        assertEquals(JsonPrimitive(5), request.config.args?.get("limit"))
        assertEquals("/items", request.config.transformPath)
        assertEquals(60, request.intervalSec)
        assertFalse(request.manual)
        assertNull(request.config.agentId)
        assertNull(request.config.prompt)
    }

    @Test
    fun blankArgsBecomeEmptyObjectAndTransformIsOptional() {
        val result = feedDraftRequest(connectorDraft(argsJson = "  ", transformPath = "  "))
        assertTrue(result is FeedDraftResult.Ready)
        val request = (result as FeedDraftResult.Ready).request
        assertEquals(JsonObject(emptyMap()), request.config.args)
        assertNull(request.config.transformPath)
    }

    @Test
    fun feedTargetPathMustStartWithSlashAndConnectorNeedsAnInnerPath() {
        assertTrue(
            invalidErrors(connectorDraft(targetPath = "feed"))
                .any { it.field == FeedField.TargetPath && it.messageRes == R.string.space_mgmt_feed_target_slash },
        )
        assertTrue(
            invalidErrors(connectorDraft(targetPath = ""))
                .any { it.field == FeedField.TargetPath && it.messageRes == R.string.space_mgmt_feed_target_required },
        )
        assertTrue(
            invalidErrors(connectorDraft(targetPath = "/"))
                .any { it.field == FeedField.TargetPath && it.messageRes == R.string.space_mgmt_feed_target_root },
        )
        // A worker feed may target the root, and surrounding whitespace is trimmed.
        assertTrue(feedDraftRequest(workerDraft(targetPath = "/")) is FeedDraftResult.Ready)
        val ready = feedDraftRequest(connectorDraft(targetPath = " /feed ")) as FeedDraftResult.Ready
        assertEquals("/feed", ready.request.targetPath)
    }

    @Test
    fun connectorArgsMustBeAJsonObject() {
        assertTrue(
            invalidErrors(connectorDraft(argsJson = "{bad"))
                .any { it.field == FeedField.Args && it.messageRes == R.string.space_mgmt_feed_args_invalid_json },
        )
        assertTrue(
            invalidErrors(connectorDraft(argsJson = "[1, 2]"))
                .any { it.field == FeedField.Args && it.messageRes == R.string.space_mgmt_feed_args_object },
        )
        assertTrue(
            invalidErrors(connectorDraft(argsJson = "\"text\""))
                .any { it.field == FeedField.Args && it.messageRes == R.string.space_mgmt_feed_args_object },
        )
        val nested = feedDraftRequest(connectorDraft(argsJson = "{\"a\": {\"b\": true}}"))
        assertTrue(nested is FeedDraftResult.Ready)
        val args = (nested as FeedDraftResult.Ready).request.config.args
        assertEquals(buildJsonObject { put("a", buildJsonObject { put("b", true) }) }, args)
    }

    @Test
    fun connectorIntervalFloorIsSixtySeconds() {
        assertTrue(feedDraftRequest(connectorDraft(intervalText = "60")) is FeedDraftResult.Ready)
        assertTrue(feedDraftRequest(connectorDraft(intervalText = "86400")) is FeedDraftResult.Ready)
        val below = invalidErrors(connectorDraft(intervalText = "59"))
        val error = below.single { it.field == FeedField.Interval }
        assertEquals(R.string.space_mgmt_feed_interval_range, error.messageRes)
        assertEquals(listOf(60, 86_400), error.args)
        assertTrue(invalidErrors(connectorDraft(intervalText = "abc")).any { it.field == FeedField.Interval })
        assertTrue(invalidErrors(connectorDraft(intervalText = "")).any { it.field == FeedField.Interval })
        assertTrue(invalidErrors(connectorDraft(intervalText = "86401")).any { it.field == FeedField.Interval })
    }

    @Test
    fun workerIntervalFloorIsThreeHundredSeconds() {
        assertTrue(feedDraftRequest(workerDraft(intervalText = "300")) is FeedDraftResult.Ready)
        val below = invalidErrors(workerDraft(intervalText = "299"))
        val error = below.single { it.field == FeedField.Interval }
        assertEquals(R.string.space_mgmt_feed_interval_range, error.messageRes)
        assertEquals(listOf(300, 86_400), error.args)
    }

    @Test
    fun manualFeedsSendNoInterval() {
        val connector = feedDraftRequest(connectorDraft(intervalText = "5", manual = true)) as FeedDraftResult.Ready
        assertNull(connector.request.intervalSec)
        assertTrue(connector.request.manual)
        val worker = feedDraftRequest(workerDraft(intervalText = "5", manual = true)) as FeedDraftResult.Ready
        assertNull(worker.request.intervalSec)
        assertTrue(worker.request.manual)
    }

    @Test
    fun connectorFeedRequiresConnectorAndTool() {
        val missing = invalidErrors(connectorDraft(connectorId = " ", tool = "  "))
        assertTrue(
            missing.any { it.field == FeedField.Connector && it.messageRes == R.string.space_mgmt_feed_connector_required },
        )
        assertTrue(
            missing.any { it.field == FeedField.Tool && it.messageRes == R.string.space_mgmt_feed_tool_required },
        )
    }

    @Test
    fun workerFeedRequiresPromptAndOptionalAgent() {
        val paired = feedDraftRequest(workerDraft(agentId = " ", prompt = "  Check open PRs.  ")) as FeedDraftResult.Ready
        assertEquals("Check open PRs.", paired.request.config.prompt)
        assertNull(paired.request.config.agentId)
        assertNull(paired.request.config.connectorId)
        assertNull(paired.request.config.args)
        assertEquals("/summary", paired.request.targetPath)
        assertEquals(300, paired.request.intervalSec)

        val chosen = feedDraftRequest(workerDraft(agentId = " a1 ")) as FeedDraftResult.Ready
        assertEquals("a1", chosen.request.config.agentId)

        val missing = invalidErrors(workerDraft(prompt = "   "))
        assertTrue(
            missing.any { it.field == FeedField.Prompt && it.messageRes == R.string.space_mgmt_feed_prompt_required },
        )
        val long = invalidErrors(workerDraft(prompt = "x".repeat(4001)))
        assertTrue(
            long.any { it.field == FeedField.Prompt && it.messageRes == R.string.space_mgmt_feed_prompt_too_long },
        )
        assertTrue(feedDraftRequest(workerDraft(prompt = "x".repeat(4000))) is FeedDraftResult.Ready)
    }

    @Test
    fun switchingSourceKindKeepsOrRaisesIntervalAboveTheNewFloor() {
        val connector = connectorDraft(intervalText = "120")
        assertEquals("900", connector.withSourceKind(SpaceFeedSourceKind.WorkerSession).intervalText)
        assertEquals(60, SpaceFeedSourceKind.ConnectorTool.minIntervalSec)
        assertEquals(300, SpaceFeedSourceKind.WorkerSession.minIntervalSec)

        val worker = workerDraft(intervalText = "900")
        assertEquals("900", worker.withSourceKind(SpaceFeedSourceKind.ConnectorTool).intervalText)
        // 100s is above the connector floor (60s), so switching a worker feed to a connector keeps it.
        val lowWorker = workerDraft(intervalText = "100")
        assertEquals("100", lowWorker.withSourceKind(SpaceFeedSourceKind.ConnectorTool).intervalText)
        // Below the new floor, switching raises to the kind's default interval.
        val tooLow = workerDraft(intervalText = "30")
        assertEquals("300", tooLow.withSourceKind(SpaceFeedSourceKind.ConnectorTool).intervalText)
        assertEquals(SpaceFeedSourceKind.WorkerSession, connector.withSourceKind(SpaceFeedSourceKind.WorkerSession).sourceKind)
    }

    @Test
    fun feedStatusSourceAndActorLabelsMapToResources() {
        assertEquals(R.string.space_mgmt_feed_status_idle, spaceFeedStatusRes(SpaceFeedStatus.Idle))
        assertEquals(R.string.space_mgmt_feed_status_syncing, spaceFeedStatusRes(SpaceFeedStatus.Syncing))
        assertEquals(R.string.space_mgmt_feed_status_error, spaceFeedStatusRes(SpaceFeedStatus.Error))
        assertEquals(R.string.space_mgmt_feed_status_paused, spaceFeedStatusRes(SpaceFeedStatus.Paused))
        assertEquals(R.string.space_mgmt_feed_source_connector, spaceFeedSourceRes(SpaceFeedSourceKind.ConnectorTool))
        assertEquals(R.string.space_mgmt_feed_source_worker, spaceFeedSourceRes(SpaceFeedSourceKind.WorkerSession))
        assertEquals(R.string.space_mgmt_actor_user, spaceActorKindRes(SpaceActorKind.User))
        assertEquals(R.string.space_mgmt_actor_agent, spaceActorKindRes(SpaceActorKind.Agent))
        assertEquals(R.string.space_mgmt_actor_trigger, spaceActorKindRes(SpaceActorKind.Trigger))
        assertEquals(R.string.space_mgmt_actor_feed, spaceActorKindRes(SpaceActorKind.Feed))
    }

    // ---- Access ---------------------------------------------------------------------------------------------

    private fun access(capability: String, scopeMode: String, hasAccess: Boolean = false) =
        SpaceAccessEntry("a1", "Rei", "bot:sprout", capability, scopeMode, hasAccess)

    @Test
    fun accessRowsLockOffAndAllSpacesWithGuidance() {
        val off = access("off", "selected")
        assertTrue(spaceAccessRowLocked(off))
        assertEquals(R.string.space_mgmt_access_off, spaceAccessSummaryRes(off))
        assertEquals(R.string.space_mgmt_access_off_hint, spaceAccessHintRes(off))

        val allWrite = access("read_write", "all", hasAccess = true)
        assertTrue(spaceAccessRowLocked(allWrite))
        assertEquals(R.string.space_mgmt_access_all_rw, spaceAccessSummaryRes(allWrite))
        assertEquals(R.string.space_mgmt_access_all_hint, spaceAccessHintRes(allWrite))

        val allRead = access("read", "all", hasAccess = true)
        assertTrue(spaceAccessRowLocked(allRead))
        assertEquals(R.string.space_mgmt_access_all_ro, spaceAccessSummaryRes(allRead))

        val selectedWrite = access("read_write", "selected")
        assertFalse(spaceAccessRowLocked(selectedWrite))
        assertEquals(R.string.space_mgmt_access_selected_rw, spaceAccessSummaryRes(selectedWrite))
        assertNull(spaceAccessHintRes(selectedWrite))

        val selectedRead = access("read", "selected")
        assertFalse(spaceAccessRowLocked(selectedRead))
        assertEquals(R.string.space_mgmt_access_selected_ro, spaceAccessSummaryRes(selectedRead))
        assertNull(spaceAccessHintRes(selectedRead))
    }

    // ---- History --------------------------------------------------------------------------------------------

    private fun revision(
        number: Int,
        components: List<JsonObject>? = null,
        html: String? = null,
        outside: Boolean = false,
    ) = SpaceRevision(
        spaceId = "s1",
        revision = number,
        actor = SpaceActor(SpaceActorKind.Agent, "a1", "Rei"),
        sessionId = "sess-1",
        sessionTitle = "Chat",
        runId = null,
        toolCallId = null,
        hadOutsideContent = outside,
        summary = "Edited",
        changedPaths = listOf("/items"),
        createdAt = 0L,
        components = components,
        dataModel = if (components != null || html != null) JsonObject(emptyMap()) else null,
        canvasHtml = html,
    )

    @Test
    fun revisionPreviewChoosesSurfaceCanvasOrPruned() {
        val components = listOf(buildJsonObject { put("type", "Markdown") })
        assertEquals(RevisionPreviewKind.A2ui, revisionPreviewKind(revision(1, components = components), SpaceViewKind.A2ui))
        assertEquals(RevisionPreviewKind.Canvas, revisionPreviewKind(revision(1, html = "<div></div>"), SpaceViewKind.Canvas))
        assertEquals(RevisionPreviewKind.Pruned, revisionPreviewKind(revision(1), SpaceViewKind.A2ui))
        assertEquals(RevisionPreviewKind.Pruned, revisionPreviewKind(revision(1), SpaceViewKind.Canvas))
        // An A2UI Space whose retained snapshot only has Canvas HTML still previews as Canvas.
        assertEquals(RevisionPreviewKind.Canvas, revisionPreviewKind(revision(1, html = "<p></p>"), SpaceViewKind.A2ui))
    }

    @Test
    fun restoreOnlyOfferedForOlderRevisionOfActiveSpace() {
        assertTrue(canRestoreRevision(2, 3, SpaceStatus.Active, RevisionPreviewKind.A2ui))
        assertTrue(canRestoreRevision(2, 3, SpaceStatus.Active, RevisionPreviewKind.Canvas))
        assertFalse(canRestoreRevision(2, 3, SpaceStatus.Active, RevisionPreviewKind.Pruned))
        assertFalse(canRestoreRevision(3, 3, SpaceStatus.Active, RevisionPreviewKind.A2ui))
        assertFalse(canRestoreRevision(2, 3, SpaceStatus.Archived, RevisionPreviewKind.A2ui))
    }

    // ---- Export ---------------------------------------------------------------------------------------------

    @Test
    fun exportFilenameSlugsTitleAndPicksExtension() {
        assertEquals("quarterly-report.md", spaceExportFilename("Quarterly Report", "md"))
        assertEquals("q4-2026.html", spaceExportFilename("Q4 / 2026", "html"))
        assertEquals("space.md", spaceExportFilename("   ", "md"))
        assertEquals("space.html", spaceExportFilename("!!!", "html"))
        assertEquals("space.md", spaceExportFilename("日本語", "md"))
        assertEquals("x.html", spaceExportFilename("x", "HTML"))
        assertEquals(63, spaceExportFilename("a".repeat(100), "md").length)
        assertEquals("a".repeat(60) + ".md", spaceExportFilename("a".repeat(100), "md"))
    }

    @Test
    fun exportMimeTypeAndFormatFollowSelection() {
        assertEquals("md", spaceExportFormat("md"))
        assertEquals("md", spaceExportFormat("pdf"))
        assertEquals("html", spaceExportFormat("html"))
        assertEquals("html", spaceExportFormat("HTML"))
        assertEquals("text/markdown", spaceExportMimeType("md"))
        assertEquals("text/markdown", spaceExportMimeType("something"))
        assertEquals("text/html", spaceExportMimeType("html"))
        assertEquals("text/html", spaceExportMimeType(" Html "))
    }
}
