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
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class OfflineCacheCodecsTest {
    @Test
    fun agentRoundTripsLosslessly() {
        val agent = ChatAgent(
            id = "a1",
            name = "Planner",
            homeSessionId = "s-home",
            avatar = "fox",
            model = "openai/gpt-5",
            homeModel = "anthropic/claude",
            thinkingLevel = "high",
            defaultProfile = ChatProfile.Standard,
        )
        assertEquals(agent, OfflineCacheCodecs.decodeAgent(OfflineCacheCodecs.encodeAgent(agent)))
    }

    @Test
    fun sessionRoundTripsLosslessly() {
        val session = Session(
            id = "s1",
            agentId = "a1",
            title = "Trip plan",
            preview = "Let's check flights",
            origin = "chat",
            status = "idle",
            unread = 2,
            pinned = true,
            parentId = "s0",
            updatedAt = 123456L,
            pendingApprovals = 1,
            triggerId = "t1",
            hideInList = false,
            hasBrowser = true,
            takeoverPending = true,
            profile = ChatProfile.Strict,
            forkedFromSessionId = "s0",
            forkKind = ForkKind.Edited,
        )
        assertEquals(session, OfflineCacheCodecs.decodeSession(OfflineCacheCodecs.encodeSession(session)))
    }

    @Test
    fun richMessagesRoundTripLosslessly() {
        val attachment = AttachmentRef("f1", "v1", "report.pdf", 4096L)
        val surface = buildJsonObject {
            put("id", "surf-1")
            put("kind", "card")
            put("value", JsonPrimitive(42))
        }
        val approval = ReiApproval(
            id = "ap1",
            number = 7,
            sessionId = "s1",
            sessionTitle = "Trip plan",
            tool = "send_email",
            connector = "mail",
            operation = "send",
            actionClass = "write",
            destination = "a@b.example",
            summary = "Send confirmation",
            argsPreview = """{"to":"a@b.example"}""",
            lengths = listOf("once", "hours"),
            status = "pending",
            taint = listOf("web"),
            expiresAt = 9999L,
            grantLength = "once",
            grantExpiresAt = 10000L,
            resumesTool = true,
            execution = "sync",
            agentId = "a1",
            groupId = "g1",
            createdAt = 100L,
            decidedAt = 200L,
        )
        val message = Message(
            id = "m1",
            role = "assistant",
            text = "Hello @Page",
            status = "complete",
            requestId = "req-1",
            createdAt = 1000L,
            attachments = listOf("report.pdf"),
            approval = approval,
            parts = listOf(MessagePart.Text("Intro", 1001L), MessagePart.Surface(surface)),
            forkable = true,
            editable = true,
            fileReferences = listOf(attachment),
            runId = "r1",
            versions = MessageVersions(2, 3),
            error = ReplyError("rate_limit", "Slow down"),
            internal = false,
            takeover = TakeoverInfo("tk1", "active", "Captcha", "Login", "https://example.com"),
            trigger = TriggerMessage(TriggerMessage.Kind.Report, "tr1", "Daily", "s1", "All good"),
            report = WorkerReport(
                title = "Research",
                outcome = WorkerReport.Outcome.Completed,
                summary = "Done",
                sessionId = "s-worker",
                resultChars = 512,
                files = listOf(ReportFile("report.pdf", attachment, null), ReportFile("old.txt", null, "missing")),
                memorySuggestions = listOf(
                    ReportMemorySuggestion(ReportMemorySuggestion.Operation.Replace, true, "old", "new"),
                ),
                resultId = "res1",
            ),
            surfaceAction = "surf-1" to "btn-1",
            finishedAt = 1500L,
            mentions = listOf(MessageMention("page", "p1", "Page", 6, 11)),
            skills = listOf(SkillOption("sk1", "Plan", "desc", 2)),
            replyTo = MessageReference("m0", "user", "Original prompt"),
            isBrief = true,
            location = LocationFix(25.033, 121.5654, 12.5, 1234L, "fine"),
        )
        val decoded = OfflineCacheCodecs.decodeMessages(OfflineCacheCodecs.encodeNewestMessages(listOf(message), 1 shl 20).orEmpty())
        assertEquals(listOf(message), decoded)
    }

    @Test
    fun aLongTranscriptKeepsItsNewestMessagesWithinTheLimit() {
        val messages = (1..100).map { Message("m$it", "assistant", "報告".repeat(5_000), "complete") }
        val encoded = OfflineCacheCodecs.encodeNewestMessages(messages, 1024 * 1024).orEmpty()
        assertTrue(encoded.encodeToByteArray().size <= 1024 * 1024)
        val kept = OfflineCacheCodecs.decodeMessages(encoded)
        assertTrue(kept.size in 30..99)
        assertEquals(messages.takeLast(kept.size), kept)

        assertEquals("[]", OfflineCacheCodecs.encodeNewestMessages(emptyList(), 1024))
        assertNull(OfflineCacheCodecs.encodeNewestMessages(messages, 1024))
    }

    @Test
    fun spaceSummaryAndDetailRoundTripLosslessly() {
        val summary = SpaceSummary(
            id = "sp1",
            title = "Kyoto",
            description = "Autumn trip",
            tags = listOf("travel", "japan"),
            status = SpaceStatus.Active,
            pinned = true,
            pinScheduleJson = """{"days":[1,2],"timeZone":"UTC"}""",
            viewKind = SpaceViewKind.Canvas,
            canvasAllowCdn = true,
            canvasCdnHosts = listOf("cdn.jsdelivr.net"),
            revision = 4,
            lastViewedRevision = 3,
            hasUnreadChanges = true,
            taint = listOf("outside"),
            pairedAgentId = "a1",
            pairedSessionId = "s1",
            createdAt = 10L,
            updatedAt = 20L,
            trashedAt = null,
        )
        assertEquals(summary, OfflineCacheCodecs.decodeSpaceSummary(OfflineCacheCodecs.encodeSpaceSummary(summary)))

        val detail = SpaceDetail(
            space = summary,
            catalogId = "cat-1",
            protocolVersion = "1.0",
            components = listOf(buildJsonObject { put("id", "c1"); put("kind", "text") }),
            dataModel = buildJsonObject { put("count", 3) },
            canvasHtml = "<div>Hi</div>",
            fallback = "Fallback text",
            revisions = listOf(
                SpaceRevision(
                    spaceId = "sp1",
                    revision = 4,
                    actor = SpaceActor(SpaceActorKind.Agent, "a1", "Planner"),
                    sessionId = "s1",
                    sessionTitle = "Kyoto chat",
                    runId = "r1",
                    toolCallId = "tc1",
                    hadOutsideContent = true,
                    summary = "Updated hotels",
                    changedPaths = listOf("/hotels"),
                    createdAt = 20L,
                    components = null,
                    dataModel = JsonObject(emptyMap()),
                    canvasHtml = "<div>Hi</div>",
                ),
            ),
            feeds = listOf(
                SpaceFeed(
                    id = "fd1",
                    spaceId = "sp1",
                    targetPath = "/feed",
                    sourceKind = SpaceFeedSourceKind.ConnectorTool,
                    config = SpaceFeedConfig(connectorId = "c1", tool = "list", args = buildJsonObject { put("limit", 5) }),
                    intervalSec = 300,
                    status = SpaceFeedStatus.Idle,
                    lastSyncedAt = 15L,
                    lastError = null,
                    createdAt = 1L,
                    updatedAt = 15L,
                ),
            ),
        )
        assertEquals(detail, OfflineCacheCodecs.decodeSpaceDetail(OfflineCacheCodecs.encodeSpaceDetail(detail)))
    }
}
