package dev.rei.android.feature.widgets

import dev.rei.android.data.ReiApproval
import dev.rei.android.feature.activity.ActivityFeed
import dev.rei.android.feature.activity.ApprovalRow
import dev.rei.android.feature.activity.FailureRow
import dev.rei.android.feature.activity.ReportRow
import dev.rei.android.feature.activity.RunningRow
import dev.rei.android.ui.UiText
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ActivityWidgetModelTest {
    private fun approval(id: String, agentId: String = "a1") = ReiApproval(
        id = id,
        number = 1,
        sessionId = "s-$id",
        sessionTitle = "Session $id",
        tool = "http",
        connector = "web",
        operation = "GET",
        actionClass = "network",
        destination = "example.com",
        summary = "Fetch status",
        argsPreview = "{}",
        lengths = listOf("once"),
        status = "pending",
        taint = emptyList(),
        expiresAt = 0L,
        grantLength = null,
        grantExpiresAt = null,
        resumesTool = false,
        execution = null,
        agentId = agentId,
        createdAt = 1000L,
    )

    @Test
    fun ordersNeedsThenRunningThenReportsAndCapsItems() {
        val feed = ActivityFeed(
            needs = listOf(
                ApprovalRow(approval("1")),
                FailureRow("fail:1", UiText.Literal("Sync failed"), UiText.Literal("Timeout"), "s-fail", null),
            ),
            running = listOf(
                RunningRow("run:1", UiText.Literal("Digest"), UiText.Literal("Working"), 500L, "s-run"),
            ),
            done = listOf(
                ReportRow("rep:1", "Daily check", "# All good\nDetails here", 2000L, "s-rep"),
            ),
        )
        val snapshot = buildActivityWidgetSnapshot(
            feed = feed,
            agentNames = mapOf("a1" to "Scout"),
            resolveText = { (it as UiText.Literal).value },
            nowMs = 5000L,
            maxItems = 3,
        )
        assertEquals(2, snapshot.needsCount)
        assertEquals(1, snapshot.runningCount)
        assertEquals(3, snapshot.items.size)
        assertEquals(WidgetActivityKind.Approval, snapshot.items[0].kind)
        assertTrue(snapshot.items[0].subtitle.contains("Scout"))
        assertEquals(WidgetActivityKind.Failure, snapshot.items[1].kind)
        assertEquals(WidgetActivityKind.Running, snapshot.items[2].kind)
    }

    @Test
    fun reportHeadlineStripsMarkdownHeadingPrefix() {
        val feed = ActivityFeed(
            done = listOf(ReportRow("rep:1", "Morning brief", "# Markets opened flat\nMore text", 1234L, "s-1")),
        )
        val snapshot = buildActivityWidgetSnapshot(
            feed = feed,
            agentNames = emptyMap(),
            resolveText = { (it as UiText.Literal).value },
            nowMs = 2000L,
        )
        assertEquals(WidgetActivityKind.Report, snapshot.items.single().kind)
        assertEquals("Markets opened flat", snapshot.items.single().subtitle)
    }

    @Test
    fun theSameActivityIsStoredAgainOnlyForItsAge() {
        val saved = WidgetActivitySnapshot(needsCount = 1, updatedAt = 1_000)
        assertTrue(activityChanged(null, saved))
        assertFalse(activityChanged(saved, saved.copy(updatedAt = 60_000)))
        assertTrue(activityChanged(saved, saved.copy(needsCount = 2, updatedAt = 1_001)))
        assertTrue(activityChanged(saved, saved.copy(updatedAt = 1_000 + 5 * 60_000)))
    }

    @Test
    fun aRefreshWritesNothingOnceItsAccountIsCleared() {
        val began = WidgetAccount.current()
        var writes = 0
        assertTrue(WidgetAccount.write(began) { writes++ })
        WidgetAccount.end()
        assertFalse(WidgetAccount.write(began) { writes++ })
        assertEquals(1, writes)
        assertTrue(WidgetAccount.write(WidgetAccount.current()) { writes++ })
    }

    @Test
    fun aWidgetReloadsOnlyForItsOwnData() {
        val space = WidgetUpdater.revision(WidgetKind.Space).value
        val chats = WidgetUpdater.revision(WidgetKind.Chats).value
        WidgetUpdater.bumpRevision(WidgetKind.Chats)
        assertEquals(space, WidgetUpdater.revision(WidgetKind.Space).value)
        assertEquals(chats + 1, WidgetUpdater.revision(WidgetKind.Chats).value)
        WidgetUpdater.bumpRevision()
        assertEquals(space + 1, WidgetUpdater.revision(WidgetKind.Space).value)
    }
}
