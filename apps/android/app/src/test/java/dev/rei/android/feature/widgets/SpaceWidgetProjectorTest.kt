package dev.rei.android.feature.widgets

import dev.rei.android.data.SpaceDetail
import dev.rei.android.data.SpaceStatus
import dev.rei.android.data.SpaceSummary
import dev.rei.android.data.SpaceViewKind
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class SpaceWidgetProjectorTest {
    private fun summary(viewKind: SpaceViewKind = SpaceViewKind.A2ui, description: String = "Weekly tracker") =
        SpaceSummary(
            id = "sp-1",
            title = "Focus",
            description = description,
            tags = emptyList(),
            status = SpaceStatus.Active,
            pinned = true,
            pinScheduleJson = null,
            viewKind = viewKind,
            canvasAllowCdn = false,
            canvasCdnHosts = emptyList(),
            revision = 2,
            lastViewedRevision = 1,
            hasUnreadChanges = true,
            taint = emptyList(),
            pairedAgentId = null,
            pairedSessionId = null,
            createdAt = 100L,
            updatedAt = 2000L,
            trashedAt = null,
        )

    @Test
    fun extractsMetricsMeterAndChecklistFromA2uiSpace() {
        val components = listOf(
            buildJsonObject {
                put("id", "root")
                put("component", "Column")
                put("children", buildJsonArray {
                    add(kotlinx.serialization.json.JsonPrimitive("m1"))
                    add(kotlinx.serialization.json.JsonPrimitive("p1"))
                    add(kotlinx.serialization.json.JsonPrimitive("t1"))
                })
            },
            buildJsonObject {
                put("id", "m1")
                put("component", "Metric")
                put("label", "Open tasks")
                put("value", buildJsonObject { put("@path", "/tasksOpen") })
                put("delta", "-2 today")
                put("tone", "attention")
            },
            buildJsonObject {
                put("id", "p1")
                put("component", "Progress")
                put("label", "Sprint")
                put("value", 65)
            },
            buildJsonObject {
                put("id", "t1")
                put("component", "CheckBox")
                put("label", "Review notes")
                put("value", false)
            },
        )
        val detail = SpaceDetail(
            space = summary(),
            catalogId = "rei/catalog/1",
            protocolVersion = "1.0",
            components = components,
            dataModel = buildJsonObject { put("tasksOpen", 4) },
            canvasHtml = null,
            fallback = "",
            revisions = emptyList(),
            feeds = emptyList(),
        )

        val projection = projectSpaceForWidget(detail.space, detail)
        assertEquals("Focus", projection.title)
        assertTrue(projection.hasUnreadChanges)
        assertEquals(1, projection.metrics.size)
        assertEquals("4", projection.metrics[0].value)
        assertEquals("attention", projection.metrics[0].tone)
        assertEquals(65, projection.meters[0].percent)
        assertEquals("Review notes", projection.lines[0].text)
        assertEquals(false, projection.lines[0].checked)
    }

    @Test
    fun fallsBackToCleanLinesForCanvasSpace() {
        val detail = SpaceDetail(
            space = summary(SpaceViewKind.Canvas),
            catalogId = "rei/catalog/1",
            protocolVersion = "1.0",
            components = emptyList(),
            dataModel = JsonObject(emptyMap()),
            canvasHtml = "<div>Hi</div>",
            fallback = "# Summary\n- Ready to ship\n- **All green**",
            revisions = emptyList(),
            feeds = emptyList(),
        )
        val projection = projectSpaceForWidget(detail.space, detail)
        assertEquals(3, projection.lines.size)
        assertEquals("Summary", projection.lines[0].text)
        assertEquals("Ready to ship", projection.lines[1].text)
        assertEquals("All green", projection.lines[2].text)
    }
}
