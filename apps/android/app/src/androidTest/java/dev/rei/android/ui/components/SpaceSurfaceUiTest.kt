package dev.rei.android.ui.components

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextReplacement
import dev.rei.android.data.KnowledgePageData
import dev.rei.android.data.ReiApi
import dev.rei.android.data.SpaceDataOp
import dev.rei.android.data.SpaceDataOpKind
import dev.rei.android.ui.components.chat.SpaceSurfaceView
import dev.rei.android.ui.components.chat.SurfaceHost
import dev.rei.android.ui.theme.ReiTheme
import java.util.concurrent.CopyOnWriteArrayList
import kotlinx.coroutines.CompletableDeferred
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Rule
import org.junit.Test

class SpaceSurfaceUiTest {
    @get:Rule
    val compose = createComposeRule()

    private val api = ReiApi("http://127.0.0.1:1")

    private fun parseComponents(json: String): List<JsonObject> =
        Json.parseToJsonElement(json).jsonArray.map { it.jsonObject }

    private fun parseData(json: String): JsonObject = Json.parseToJsonElement(json).jsonObject

    private fun render(
        components: String,
        data: String = "{}",
        host: SurfaceHost = SurfaceHost(),
        title: String = "Space",
        state: String = "live",
        fallback: String = "",
    ) {
        compose.setContent {
            ReiTheme {
                Column(Modifier.verticalScroll(rememberScrollState())) {
                    SpaceSurfaceView(
                        api = api,
                        surfaceId = "surface-1",
                        title = title,
                        revision = 1,
                        components = parseComponents(components),
                        dataModel = parseData(data),
                        fallback = fallback,
                        host = host,
                        state = state,
                    )
                }
            }
        }
    }

    private val boardComponents = """[
        {"id":"root","component":"Board","title":"Pipeline",
         "columns":[{"id":"todo","title":"Todo"},{"id":"done","title":"Done"}],
         "items":{"@path":"/items"}}
    ]"""

    private val boardData = """{"items":[{"id":"t1","title":"Ship it","subtitle":"Today","badge":"Hot","columnId":"todo"}]}"""

    private val checkboxComponents = """[
        {"id":"root","component":"Column","children":["done"]},
        {"id":"done","component":"CheckBox","label":"Finished","value":{"@path":"/flags/done"}}
    ]"""

    private val checkboxData = """{"flags":{"done":false}}"""

    @Test
    fun metricShowsLabelValueDeltaAndToneText() {
        render(
            """[{"id":"root","component":"Metric","label":"Open tasks","value":"4","delta":"+2 this week","tone":"positive"}]""",
        )
        compose.onNodeWithText("Open tasks").assertIsDisplayed()
        compose.onNodeWithText("4").assertIsDisplayed()
        compose.onNodeWithText("+2 this week").assertIsDisplayed()
        compose.onNodeWithText("Positive").assertIsDisplayed()
    }

    @Test
    fun boardMoveCallsOnMutateWithSetColumnId() {
        val ops = CopyOnWriteArrayList<SpaceDataOp>()
        render(boardComponents, boardData, host = SurfaceHost(onMutate = { op -> ops.add(op) }))
        compose.onNodeWithText("Pipeline").assertIsDisplayed()
        compose.onNodeWithText("Ship it").assertIsDisplayed()
        compose.onNodeWithContentDescription("Move Ship it to column").performClick()
        compose.onNodeWithContentDescription("Move to Done").performClick()
        compose.waitUntil(5_000) { ops.isNotEmpty() }
        val op = ops.single()
        assertEquals(SpaceDataOpKind.Set, op.op)
        assertEquals("/items/0/columnId", op.path)
        assertEquals(JsonPrimitive("done"), op.value)
    }

    @Test
    fun boardMoveFailureShowsInlineErrorAndStaysUsable() {
        val ops = CopyOnWriteArrayList<SpaceDataOp>()
        var fail = true
        render(
            boardComponents,
            boardData,
            host = SurfaceHost(onMutate = { op ->
                ops.add(op)
                if (fail) throw IllegalStateException("This changed since you saw it. Refresh and try again.")
            }),
        )
        compose.onNodeWithContentDescription("Move Ship it to column").performClick()
        compose.onNodeWithContentDescription("Move to Done").performClick()
        compose.waitUntil(5_000) { ops.size == 1 }
        compose.waitUntil(5_000) {
            compose.onAllNodesWithText("This changed since you saw it. Refresh and try again.").fetchSemanticsNodes().isNotEmpty()
        }
        compose.onNodeWithText("This changed since you saw it. Refresh and try again.").assertIsDisplayed()
        fail = false
        compose.onNodeWithContentDescription("Move Ship it to column").performClick()
        compose.onNodeWithContentDescription("Move to Done").performClick()
        compose.waitUntil(5_000) { ops.size == 2 }
    }

    @Test
    fun boundCheckBoxTogglesThroughOnMutate() {
        val ops = CopyOnWriteArrayList<SpaceDataOp>()
        render(checkboxComponents, checkboxData, host = SurfaceHost(onMutate = { op -> ops.add(op) }))
        compose.onNodeWithText("Finished").performClick()
        compose.waitUntil(5_000) { ops.isNotEmpty() }
        val op = ops.single()
        assertEquals(SpaceDataOpKind.Toggle, op.op)
        assertEquals("/flags/done", op.path)
        assertNull(op.value)
    }

    @Test
    fun actionReceivesUnsentLocalInputState() {
        val received = CopyOnWriteArrayList<Pair<JsonObject, JsonObject>>()
        render(
            """[
              {"id":"root","component":"Column","children":["email","go"]},
              {"id":"email","component":"TextField","label":"Email","value":{"@path":"/email"}},
              {"id":"go","component":"Button","child":"go-label","action":{"event":{"name":"submit"}}},
              {"id":"go-label","component":"Text","text":"Send"}
            ]""",
            """{"email":"old"}""",
            host = SurfaceHost(onAction = { action, model -> received.add(action to model) }),
        )
        compose.onNodeWithText("Email").performTextReplacement("new@example.com")
        compose.onNodeWithText("Send").performClick()
        compose.waitUntil(5_000) { received.isNotEmpty() }
        val (action, model) = received.single()
        assertEquals("submit", action["action"]!!.jsonObject["name"]!!.jsonPrimitive.content)
        assertEquals("new@example.com", model["email"]!!.jsonPrimitive.content)
    }

    @Test
    fun boundCheckBoxRevertsAndShowsErrorWhenMutationFails() {
        val ops = CopyOnWriteArrayList<SpaceDataOp>()
        render(
            checkboxComponents,
            checkboxData,
            host = SurfaceHost(onMutate = { op ->
                ops.add(op)
                throw IllegalStateException("Could not update this Space.")
            }),
        )
        compose.onNodeWithText("Finished").performClick()
        compose.waitUntil(5_000) { ops.size == 1 }
        compose.waitUntil(5_000) {
            compose.onAllNodesWithText("Could not update this Space.").fetchSemanticsNodes().isNotEmpty()
        }
        compose.onNodeWithText("Could not update this Space.").assertIsDisplayed()
        compose.onNodeWithText("Finished").assertIsOff()
    }

    @Test
    fun boundCheckBoxIsDisabledWhenNotInteractive() {
        render(
            checkboxComponents,
            checkboxData,
            host = SurfaceHost(interactive = false, onMutate = { error("must not mutate") }),
        )
        compose.onNodeWithText("Finished").assertIsNotEnabled()
    }

    @Test
    fun reiMutateButtonIsRepeatableAndNeverSends() {
        val ops = CopyOnWriteArrayList<SpaceDataOp>()
        val components = """[
          {"id":"root","component":"Column","children":["advance"]},
          {"id":"advance","component":"Button","child":"advance-label",
           "action":{"event":{"name":"rei:mutate","context":{"op":"set","path":"/count","value":{"@call":"formatString","args":{"value":"${'$'}{/count}"}}}}}},
          {"id":"advance-label","component":"Text","text":"Advance"}
        ]"""
        render(
            components,
            """{"count":4}""",
            host = SurfaceHost(
                onMutate = { op -> ops.add(op) },
                onAction = { _, _ -> error("direct mutation must bypass the agent action") },
            ),
        )
        compose.onNodeWithText("Advance").performClick()
        compose.waitUntil(5_000) { ops.size == 1 }
        compose.waitForIdle()
        compose.onNodeWithText("Advance").performClick()
        compose.waitUntil(5_000) { ops.size == 2 }
        compose.onNodeWithText("Sent").assertDoesNotExist()
        assertEquals(SpaceDataOpKind.Set, ops[0].op)
        assertEquals("/count", ops[0].path)
        assertEquals(JsonPrimitive("4"), ops[0].value)
    }

    @Test
    fun reiMutateStaleErrorShowsInlineMessageAndClearsBusy() {
        val ops = CopyOnWriteArrayList<SpaceDataOp>()
        render(
            """[
              {"id":"root","component":"Column","children":["advance"]},
              {"id":"advance","component":"Button","child":"advance-label",
               "action":{"event":{"name":"rei:mutate","context":{"op":"append","path":"/log","value":"x"}}}},
              {"id":"advance-label","component":"Text","text":"Advance"}
            ]""",
            "{}",
            host = SurfaceHost(onMutate = { op ->
                ops.add(op)
                throw IllegalStateException("This changed since you saw it. Refresh and try again.")
            }),
        )
        compose.onNodeWithText("Advance").performClick()
        compose.waitUntil(5_000) { ops.size == 1 }
        compose.waitUntil(5_000) {
            compose.onAllNodesWithText("This changed since you saw it. Refresh and try again.").fetchSemanticsNodes().isNotEmpty()
        }
        compose.onNodeWithText("This changed since you saw it. Refresh and try again.").assertIsDisplayed()
        compose.onNodeWithText("Advance").performClick()
        compose.waitUntil(5_000) { ops.size == 2 }
    }

    @Test
    fun pageEmbedShowsLoadingThenSectionAndOpensPage() {
        val gate = CompletableDeferred<KnowledgePageData>()
        val opened = CopyOnWriteArrayList<Pair<String, String?>>()
        val page = KnowledgePageData(
            id = "p1",
            parentId = null,
            title = "Guide",
            description = "",
            tags = emptyList(),
            revision = 1,
            locked = false,
            pinned = false,
            trashedAt = null,
            updatedAt = 0L,
            updatedBy = "",
            body = "## Intro\nHello **world**\n\n### Deep\nMore detail\n## Other\nIgnored text",
            ancestors = emptyList(),
            children = emptyList(),
        )
        render(
            """[{"id":"root","component":"PageEmbed","pageId":"p1","section":"Intro","maxLines":3}]""",
            host = SurfaceHost(
                loadKnowledgePage = { id -> if (id == "p1") gate.await() else null },
                openPage = { pageId, anchor -> opened.add(pageId to anchor) },
            ),
        )
        compose.onNodeWithText("Loading page…").assertIsDisplayed()
        gate.complete(page)
        compose.waitUntil(5_000) {
            compose.onAllNodesWithText("Hello world", substring = true).fetchSemanticsNodes().isNotEmpty()
        }
        compose.onNodeWithText("Ignored text").assertDoesNotExist()
        compose.onNodeWithContentDescription("Open page: Guide").performClick()
        compose.runOnIdle { assertEquals(listOf("p1" to "Intro"), opened.toList()) }
    }

    @Test
    fun pageEmbedShowsUnavailableWhenLoaderFails() {
        render(
            """[{"id":"root","component":"PageEmbed","pageId":"missing"}]""",
            host = SurfaceHost(loadKnowledgePage = { throw IllegalStateException("nope") }),
        )
        compose.waitUntil(5_000) {
            compose.onAllNodesWithText("Knowledge page unavailable.").fetchSemanticsNodes().isNotEmpty()
        }
        compose.onNodeWithText("Knowledge page unavailable.").assertIsDisplayed()
    }

    @Test
    fun pageEmbedWithoutLoaderInvitesOpeningInKnowledge() {
        render("""[{"id":"root","component":"PageEmbed","pageId":"p1"}]""")
        compose.onNodeWithText("Open in Knowledge to view full page.").assertIsDisplayed()
    }

    @Test
    fun drawBudgetFailureStillShowsFallbackInSpaceSurface() {
        val rows = (1..100).joinToString(",") { """{"cells":[${(1..100).joinToString(",")}]}""" }
        render(
            """[
              {"id":"root","component":"Column","children":{"componentId":"row","path":"/rows"}},
              {"id":"row","component":"Row","children":{"componentId":"cell","path":"cells"}},
              {"id":"cell","component":"Text","text":"x"}
            ]""",
            """{"rows":[$rows]}""",
            title = "Budget",
            fallback = "Space fallback text",
        )
        compose.onNodeWithText("Space fallback text").assertIsDisplayed()
        compose.onNodeWithText("This surface couldn't be drawn here. Inspect it for details.").assertIsDisplayed()
    }
}
