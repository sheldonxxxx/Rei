package dev.rei.android.feature.widgets

import dev.rei.android.data.SpaceActor
import dev.rei.android.data.SpaceActorKind
import dev.rei.android.data.SpaceDetail
import dev.rei.android.data.SpaceRevision
import dev.rei.android.data.SpaceStatus
import dev.rei.android.data.SpaceSummary
import dev.rei.android.data.SpaceViewKind
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SpaceWidgetProjectorTest {
    private fun summary(
        title: String = "Focus",
        viewKind: SpaceViewKind = SpaceViewKind.A2ui,
        description: String = "Weekly tracker",
        tags: List<String> = emptyList(),
        revision: Int = 2,
    ) = SpaceSummary(
        id = "sp-1",
        title = title,
        description = description,
        tags = tags,
        status = SpaceStatus.Active,
        pinned = true,
        pinScheduleJson = null,
        viewKind = viewKind,
        canvasAllowCdn = false,
        canvasCdnHosts = emptyList(),
        revision = revision,
        lastViewedRevision = 1,
        hasUnreadChanges = true,
        taint = emptyList(),
        pairedAgentId = null,
        pairedSessionId = null,
        createdAt = 100L,
        updatedAt = 2000L,
        trashedAt = null,
    )

    private fun canvasDetail(
        summary: SpaceSummary,
        dataModel: JsonObject = JsonObject(emptyMap()),
        canvasHtml: String? = "<div></div>",
        fallback: String = "",
        revisions: List<SpaceRevision> = emptyList(),
    ) = SpaceDetail(
        space = summary,
        catalogId = "rei/catalog/1",
        protocolVersion = "1.0",
        components = emptyList(),
        dataModel = dataModel,
        canvasHtml = canvasHtml,
        fallback = fallback,
        revisions = revisions,
        feeds = emptyList(),
    )

    @Test
    fun extractsMetricsMeterAndChecklistFromA2uiSpace() {
        val components = listOf(
            buildJsonObject {
                put("id", "root")
                put("component", "Column")
                put("children", buildJsonArray {
                    add(JsonPrimitive("m1"))
                    add(JsonPrimitive("p1"))
                    add(JsonPrimitive("t1"))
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
        assertTrue(projection.hasDetail)
        assertEquals(2, projection.revision)
        assertEquals(1, projection.metrics.size)
        assertEquals("4", projection.metrics[0].value)
        assertEquals("attention", projection.metrics[0].tone)
        assertEquals(65, projection.meters[0].percent)
        assertEquals("Review notes", projection.lines[0].text)
        assertEquals(false, projection.lines[0].checked)
    }

    @Test
    fun fallsBackToCleanLinesForCanvasSpace() {
        val detail = canvasDetail(
            summary = summary(viewKind = SpaceViewKind.Canvas),
            canvasHtml = "<div>Hi</div>",
            fallback = "# Summary\n- Ready to ship\n- **All green**",
        )
        val projection = projectSpaceForWidget(detail.space, detail)
        assertEquals(3, projection.lines.size)
        assertEquals("Summary", projection.lines[0].text)
        assertEquals("Ready to ship", projection.lines[1].text)
        assertEquals("All green", projection.lines[2].text)
    }

    @Test
    fun projectsBudgetCalculatorCanvasFromDataModelWithoutRawJson() {
        val data = buildJsonObject {
            put("travelers", 2)
            put("budgetUsd", 2400)
            put("expenses", buildJsonArray {
                add(buildJsonObject {
                    put("id", "flights")
                    put("label", "Flights")
                    put("usd", 960)
                })
                add(buildJsonObject {
                    put("id", "lodging")
                    put("label", "Lodging")
                    put("usd", 740)
                })
            })
        }
        val detail = canvasDetail(
            summary = summary(title = "Trip Budget", viewKind = SpaceViewKind.Canvas, description = ""),
            dataModel = data,
            canvasHtml = "<div class='budget-app'><p class='muted'>Syncing…</p></div>",
            fallback = """
                Trip Budget

                {
                  "travelers": 2,
                  "budgetUsd": 2400,
                  "expenses": [
                    { "id": "flights", "label": "Flights", "usd": 960 }
                  ]
                }
            """.trimIndent(),
        )

        val projection = projectSpaceForWidget(detail.space, detail)
        assertTrue(projection.hasDetail)
        assertEquals(2, projection.metrics.size)
        assertEquals("Travelers", projection.metrics[0].label)
        assertEquals("2", projection.metrics[0].value)
        assertEquals("Budget", projection.metrics[1].label)
        assertEquals("$2,400", projection.metrics[1].value)
        assertEquals(2, projection.lines.size)
        assertEquals("Flights", projection.lines[0].text)
        assertEquals("$960", projection.lines[0].secondary)
        assertEquals("Lodging", projection.lines[1].text)
        assertEquals("$740", projection.lines[1].secondary)
        assertFalse(projection.fallbackText.contains("{"))
        assertFalse(projection.fallbackText.contains("Trip Budget"))
    }

    @Test
    fun stripsNormalizedJsonFallbackAndExtractsStructuredCanvasStatsAndItems() {
        val data = buildJsonObject {
            put("spaceId", "internal-1")
            put("createdAt", 1735000000000L)
            put("paid", 3)
            put("progress", 72)
            put("kpis", buildJsonArray {
                add(buildJsonObject {
                    put("label", "Active")
                    put("value", "12")
                    put("delta", "+2")
                    put("tone", "attention")
                })
            })
            put("tasks", buildJsonArray {
                add(buildJsonObject {
                    put("title", "Book venue")
                    put("due", "Fri")
                    put("done", true)
                })
                add(buildJsonObject {
                    put("title", "Send invites")
                    put("status", "Pending")
                    put("done", false)
                })
            })
        }
        val detail = canvasDetail(
            summary = summary(title = "Launch", viewKind = SpaceViewKind.Canvas, description = "Q1 rollout"),
            dataModel = data,
            canvasHtml = "<canvas id='chart'></canvas>",
            fallback = "Launch\n\nQ1 rollout\n\n{\"kpis\":[{\"label\":\"Active\",\"value\":\"12\"}]}",
        )

        val projection = projectSpaceForWidget(detail.space, detail)
        assertEquals("Active", projection.metrics[0].label)
        assertEquals("12", projection.metrics[0].value)
        assertEquals("+2", projection.metrics[0].delta)
        assertEquals("attention", projection.metrics[0].tone)
        assertTrue("Expected 'Paid' metric to be kept", projection.metrics.any { it.label == "Paid" && it.value == "3" })
        assertFalse(projection.metrics.any { it.label.contains("Created") || it.label.contains("Space") })
        assertEquals(1, projection.meters.size)
        assertEquals(72, projection.meters[0].percent)
        assertEquals(2, projection.lines.size)
        assertEquals("Book venue", projection.lines[0].text)
        assertEquals("Fri", projection.lines[0].secondary)
        assertEquals(true, projection.lines[0].checked)
        assertEquals("Send invites", projection.lines[1].text)
        assertEquals("Pending", projection.lines[1].secondary)
        assertEquals(false, projection.lines[1].checked)
        assertEquals("Q1 rollout", projection.fallbackText)
    }

    @Test
    fun extractsReadableTextFromStaticHtmlCanvasAndDropsChromeAndEntities() {
        val html = """
            <!doctype html>
            <html>
            <head><style>body { color: red; }</style></head>
            <body>
              <!-- secret comment -->
              <h1>Weekly Board</h1>
              <p>Syncing…</p>
              <p>Design &amp; build &#8212; Q1</p>
              <table>
                <tr><th>Track</th><th>Status</th></tr>
                <tr><td>Mobile</td><td>On time</td></tr>
              </table>
              <button>Refresh now</button>
              <input value="ignored" />
              <script>window.__secret = "should not appear";</script>
              <svg><text>svg label</text></svg>
            </body>
            </html>
        """.trimIndent()
        val detail = canvasDetail(
            summary = summary(title = "Weekly Board", viewKind = SpaceViewKind.Canvas, description = ""),
            canvasHtml = html,
            fallback = "",
        )

        val projection = projectSpaceForWidget(detail.space, detail)
        assertTrue(projection.metrics.isEmpty())
        assertTrue(projection.meters.isEmpty())
        assertEquals(
            listOf("Design & build — Q1", "Track · Status", "Mobile · On time"),
            projection.lines.map { it.text },
        )
    }

    @Test
    fun pureVisualCanvasWithBlankFallbackFallsBackToNonBoilerplateRevisionOrTags() {
        val emptyVisual = canvasDetail(
            summary = summary(
                title = "Visualizer",
                viewKind = SpaceViewKind.Canvas,
                description = "",
                tags = listOf("charts", "ops"),
            ),
            canvasHtml = "<canvas id='c'></canvas><script>draw()</script>",
            fallback = "",
            revisions = listOf(
                SpaceRevision(
                    spaceId = "sp-1",
                    revision = 1,
                    actor = SpaceActor(SpaceActorKind.User, null, "You"),
                    sessionId = null,
                    sessionTitle = null,
                    runId = null,
                    toolCallId = null,
                    hadOutsideContent = false,
                    summary = "Created custom canvas workspace",
                    changedPaths = emptyList(),
                    createdAt = 100L,
                ),
            ),
        )
        val withTags = projectSpaceForWidget(emptyVisual.space, emptyVisual)
        assertTrue(withTags.hasDetail)
        assertTrue(withTags.metrics.isEmpty())
        assertTrue(withTags.lines.isEmpty())
        assertEquals("charts · ops", withTags.fallbackText)

        val noTagsNoDesc = emptyVisual.copy(space = emptyVisual.space.copy(tags = emptyList()))
        val emptyProjection = projectSpaceForWidget(noTagsNoDesc.space, noTagsNoDesc)
        assertTrue(emptyProjection.hasDetail)
        assertEquals("", emptyProjection.fallbackText)

        val withRevisionSummary = noTagsNoDesc.copy(
            revisions = listOf(
                SpaceRevision(
                    spaceId = "sp-1",
                    revision = 2,
                    actor = SpaceActor(SpaceActorKind.Agent, "a-1", "Rei"),
                    sessionId = null,
                    sessionTitle = null,
                    runId = null,
                    toolCallId = null,
                    hadOutsideContent = false,
                    summary = "Added revenue heatmap chart",
                    changedPaths = emptyList(),
                    createdAt = 200L,
                ),
            ),
        )
        assertEquals("Added revenue heatmap chart", projectSpaceForWidget(withRevisionSummary.space, withRevisionSummary).fallbackText)
    }

    @Test
    fun offlineCanvasWithNullDetailSetsHasDetailFalse() {
        val s = summary(title = "Offline Canvas", viewKind = SpaceViewKind.Canvas, description = "")
        val projection = projectSpaceForWidget(s, detail = null)
        assertFalse(projection.hasDetail)
        assertEquals("Offline Canvas", projection.title)
        assertTrue(projection.metrics.isEmpty())
        assertTrue(projection.lines.isEmpty())
        assertEquals("", projection.fallbackText)
    }
}
