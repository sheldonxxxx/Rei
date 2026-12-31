package dev.rei.android.feature.widgets

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class WidgetIntentsTest {
    @Test
    fun roundTripsAllTargetVariants() {
        val targets = listOf(
            WidgetLaunchTarget.NewChat(),
            WidgetLaunchTarget.NewChat(agentId = "agent-1"),
            WidgetLaunchTarget.OpenChat(sessionId = "sess-1"),
            WidgetLaunchTarget.OpenChat(sessionId = "sess-2", messageId = "msg-9"),
            WidgetLaunchTarget.OpenAgent(agentId = "agent-2"),
            WidgetLaunchTarget.OpenActivity,
            WidgetLaunchTarget.OpenSpace(spaceId = "space-1"),
            WidgetLaunchTarget.OpenKnowledgePage(pageId = "page-1"),
            WidgetLaunchTarget.OpenKnowledge,
            WidgetLaunchTarget.OpenLibrary(),
            WidgetLaunchTarget.OpenLibrary(folderId = "folder-1"),
        )
        for (target in targets) {
            val encoded = encodeWidgetLaunch(target)
            val decoded = decodeWidgetLaunch(ACTION_WIDGET_LAUNCH, encoded)
            assertEquals(target, decoded)
        }
    }

    @Test
    fun rejectsWrongActionOrMissingRequiredIds() {
        assertNull(decodeWidgetLaunch("other.action", mapOf(EXTRA_WIDGET_KIND to "open_activity")))
        assertNull(decodeWidgetLaunch(ACTION_WIDGET_LAUNCH, mapOf(EXTRA_WIDGET_KIND to "open_chat")))
        assertNull(decodeWidgetLaunch(ACTION_WIDGET_LAUNCH, mapOf(EXTRA_WIDGET_KIND to "open_space", EXTRA_WIDGET_ID to "  ")))
        assertNull(decodeWidgetLaunch(ACTION_WIDGET_LAUNCH, mapOf(EXTRA_WIDGET_KIND to "unknown_kind")))
    }

    @Test
    fun relativeAgeFormatsConciseBuckets() {
        val now = 1_000_000_000L
        assertEquals("Just now", formatRelativeAge(now - 30_000L, now))
        assertEquals("5m", formatRelativeAge(now - 5 * 60_000L, now))
        assertEquals("2h", formatRelativeAge(now - 2 * 3_600_000L, now))
        assertEquals("3d", formatRelativeAge(now - 3 * 86_400_000L, now))
        assertEquals("", formatRelativeAge(0L, now))
    }
}
