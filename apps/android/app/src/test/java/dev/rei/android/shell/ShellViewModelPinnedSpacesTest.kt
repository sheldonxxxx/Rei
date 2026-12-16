package dev.rei.android.shell

import dev.rei.android.data.SpaceStatus
import dev.rei.android.data.SpaceSummary
import dev.rei.android.data.SpaceViewKind
import dev.rei.android.data.pinnedSpacesAt
import java.time.ZoneOffset
import java.time.ZonedDateTime
import org.junit.Assert.assertEquals
import org.junit.Test

class ShellViewModelPinnedSpacesTest {
    private fun space(
        id: String,
        pinned: Boolean = true,
        status: SpaceStatus = SpaceStatus.Active,
        pinScheduleJson: String? = null,
        trashedAt: Long? = null,
    ) = SpaceSummary(
        id = id,
        title = id,
        description = "",
        tags = emptyList(),
        status = status,
        pinned = pinned,
        pinScheduleJson = pinScheduleJson,
        viewKind = SpaceViewKind.A2ui,
        canvasAllowCdn = false,
        canvasCdnHosts = emptyList(),
        revision = 1,
        lastViewedRevision = 1,
        hasUnreadChanges = false,
        taint = emptyList(),
        pairedAgentId = null,
        pairedSessionId = null,
        createdAt = 1L,
        updatedAt = 1L,
        trashedAt = trashedAt,
    )

    @Test
    fun pinnedSpacesAtKeepsOnlyActiveInWindowAndUnscheduledPinsInOrder() {
        // Monday 2026-01-05 12:00 UTC.
        val now = ZonedDateTime.of(2026, 1, 5, 12, 0, 0, 0, ZoneOffset.UTC).toInstant().toEpochMilli()
        val active = """{"days":[1],"startTime":"09:00","endTime":"17:00","timeZone":"UTC"}"""
        val outsideDay = """{"days":[2],"timeZone":"UTC"}"""
        val outsideTime = """{"days":[1],"startTime":"18:00","endTime":"20:00","timeZone":"UTC"}"""
        val spaces = listOf(
            space("unscheduled"),
            space("scheduled-active", pinScheduleJson = active),
            space("scheduled-outside-day", pinScheduleJson = outsideDay),
            space("scheduled-outside-time", pinScheduleJson = outsideTime),
            space("archived", status = SpaceStatus.Archived, pinScheduleJson = active),
            space("trashed", pinScheduleJson = active, trashedAt = now),
            space("unpinned", pinned = false, pinScheduleJson = active),
            space("malformed", pinScheduleJson = "{not-json"),
        )
        assertEquals(
            listOf("unscheduled", "scheduled-active"),
            pinnedSpacesAt(spaces, now).map { it.id },
        )
    }

    @Test
    fun spacesDestinationSitsBetweenKnowledgeAndActivity() {
        val entries = Destination.entries
        val spaces = entries.indexOf(Destination.Spaces)
        assertEquals(entries.indexOf(Destination.Knowledge) + 1, spaces)
        assertEquals(entries.indexOf(Destination.Activity) - 1, spaces)
    }
}
