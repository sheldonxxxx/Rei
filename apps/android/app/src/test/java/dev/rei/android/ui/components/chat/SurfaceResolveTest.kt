package dev.rei.android.ui.components.chat

import dev.rei.android.ui.UiText
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class SurfaceResolveTest {
    private fun components(json: String): Map<String, JsonObject> =
        Json.parseToJsonElement(json).jsonArray.associate { it.jsonObject["id"].toString().trim('"') to it.jsonObject }

    private fun data(json: String) = Json.parseToJsonElement(json).jsonObject

    @Test
    fun resolvesBoundTextAndButtonsIntoReadyValues() {
        val spec = resolveSurface(
            components(
                """[
                  {"id":"root","component":"Column","children":["greeting","go"]},
                  {"id":"greeting","component":"Text","text":{"@call":"formatString","args":{"value":"Hi ${'$'}{/name}"}}},
                  {"id":"go","component":"Button","child":"go-label","action":{"event":{"name":"go"}}},
                  {"id":"go-label","component":"Text","text":"Start"}
                ]""",
            ),
            data("""{"name":"Rei"}"""),
        ) as SurfaceSpec.Stack
        assertEquals(SurfaceSpec.Markdown("Hi Rei"), spec.children[0])
        assertEquals(UiText.Literal("Start"), (spec.children[1] as SurfaceSpec.Action).label)
    }

    @Test
    fun refusesSurfacesThatRepeatIntoTooManyParts() {
        val rows = (1..100).joinToString(",") { """{"cells":[${(1..100).joinToString(",")}]}""" }
        val surface = components(
            """[
              {"id":"root","component":"Column","children":{"componentId":"row","path":"/rows"}},
              {"id":"row","component":"Row","children":{"componentId":"cell","path":"cells"}},
              {"id":"cell","component":"Text","text":"x"}
            ]""",
        )
        assertThrows(SurfaceTooLarge::class.java) { resolveSurface(surface, data("""{"rows":[$rows]}""")) }
    }

    @Test
    fun refusesTablesThatExpandPastTheDrawBudget() {
        val columns = (1..25).joinToString(",") { """{"key":"cell$it","label":"Cell $it"}""" }
        val rows = (1..100).joinToString(",") { "{}" }
        val surface = components(
            """[{"id":"root","component":"Table","columns":[$columns],"rows":{"@path":"/rows"}}]""",
        )
        assertThrows(SurfaceTooLarge::class.java) { resolveSurface(surface, data("""{"rows":[$rows]}""")) }
    }

    @Test
    fun boundsTextExpandedByFormatString() {
        val template = "${'$'}{/content}".repeat(300)
        val surface = components(
            """[{"id":"root","component":"Text","text":{"@call":"formatString","args":{"value":"$template"}}}]""",
        )
        val model = JsonObject(mapOf("content" to JsonPrimitive("x".repeat(1_000))))
        assertThrows(SurfaceTooLarge::class.java) { resolveSurface(surface, model) }
    }

    @Test
    fun dropsPartsWithValuesItCannotDraw() {
        val spec = resolveSurface(
            components(
                """[
                  {"id":"root","component":"Column","children":["slider","chart","missing","card"]},
                  {"id":"slider","component":"Slider","min":10,"max":1,"value":5},
                  {"id":"chart","component":"Chart","labels":["a"],"series":[{"name":"s","values":["NaN","x"]}]},
                  {"id":"card","component":"Card","child":"card"}
                ]""",
            ),
            data("{}"),
        ) as SurfaceSpec.Stack
        assertEquals(SurfaceSpec.Empty, spec.children[0])
        assertEquals(listOf<Float?>(null, null), (spec.children[1] as SurfaceSpec.Chart).series.single().second)
        assertEquals(SurfaceSpec.Empty, spec.children[2])
        // A card that contains itself stops at the depth limit instead of recursing forever.
        assertTrue(spec.children[3] is SurfaceSpec.Boxed)
    }

    @Test
    fun typedCellsSortNumericallyAndLocalChecksUseResolvedValues() {
        val input = listOf(JsonPrimitive(100), JsonPrimitive(2), JsonPrimitive(20))
        assertEquals(listOf(2, 20, 100).map(::JsonPrimitive), input.sortedWith(::compareSurfaceCells))
        val field = components("""[
          {"id":"root","component":"TextField","value":{"@path":"/email"},
           "@checks":[{"condition":{"@call":"and","args":{"values":[
             {"@call":"email","args":{"value":{"@path":"/email"}}},
             {"@call":"required","args":{"value":{"@path":"/email"}}}
           ]}},"message":"Enter an email."}]}
        ]""").getValue("root")
        assertEquals(listOf("Enter an email."), surfaceErrors(field, data("""{"email":"wrong"}"""), ""))
        assertEquals(emptyList<String>(), surfaceErrors(field, data("""{"email":"a@b.co"}"""), ""))
    }


    @Test
    fun resolvesSpaceCatalogComponentsAndBoundItems() {
        val spec = resolveSurface(
            components(
                """[
                  {"id":"root","component":"Column","children":["md","metric","board","embed"]},
                  {"id":"md","component":"Markdown","text":{"@call":"formatString","args":{"value":"# ${'$'}{/title}"}}},
                  {"id":"metric","component":"Metric","label":"Open","value":{"@path":"/count"},"delta":"+2","tone":{"@path":"/tone"}},
                  {"id":"board","component":"Board","title":"Pipeline",
                    "columns":[{"id":"todo","title":"Todo"},{"id":"done","title":"Done"}],
                    "items":{"@path":"/items"}},
                  {"id":"embed","component":"PageEmbed","pageId":"page-1","section":"Intro","maxLines":4}
                ]""",
            ),
            data(
                """{"title":"Board","count":"7","tone":"attention",
                    "items":[
                      {"id":"a","title":"Task","subtitle":"Now","badge":"Hot","columnId":"todo"},
                      {"id":"b","title":"Shipped","columnId":"done"}
                    ]}""",
            ),
        ) as SurfaceSpec.Stack
        assertEquals(SurfaceSpec.Markdown("# Board"), spec.children[0])
        assertEquals(SurfaceSpec.Metric("Open", "7", "+2", "attention"), spec.children[1])
        val board = spec.children[2] as SurfaceSpec.Board
        assertEquals("Pipeline", board.title)
        assertEquals(listOf(SurfaceBoardColumn("todo", "Todo"), SurfaceBoardColumn("done", "Done")), board.columns)
        assertEquals("/items", board.itemsPath)
        assertEquals(SurfaceBoardItem("a", "Task", "Now", "Hot", "todo"), board.items[0])
        assertEquals(SurfaceBoardItem("b", "Shipped", "", "", "done"), board.items[1])
        val embed = spec.children[3] as SurfaceSpec.PageEmbed
        assertEquals("page-1", embed.pageId)
        assertEquals("Intro", embed.section)
        assertEquals(4, embed.maxLines)
    }

    @Test
    fun spaceComponentsUseDefaultsAndNeutralToneForUnknownValues() {
        val spec = resolveSurface(
            components(
                """[
                  {"id":"root","component":"Column","children":["metric","embed","board"]},
                  {"id":"metric","component":"Metric","label":"Score","value":42,"tone":"loud"},
                  {"id":"embed","component":"PageEmbed","pageId":{"@path":"/page"}},
                  {"id":"board","component":"Board","title":"Static",
                    "columns":[{"id":"a","title":"A"}],
                    "items":[{"id":"1","title":"One","columnId":"a"}]}
                ]""",
            ),
            data("""{"page":"p-9"}"""),
        ) as SurfaceSpec.Stack
        assertEquals(SurfaceSpec.Metric("Score", "42", "", "neutral"), spec.children[0])
        assertEquals(SurfaceSpec.PageEmbed("p-9", null, 14), spec.children[1])
        val board = spec.children[2] as SurfaceSpec.Board
        assertEquals(null, board.itemsPath)
        assertEquals(listOf(SurfaceBoardItem("1", "One", "", "", "a")), board.items)
    }

    @Test
    fun metricResolvesLiteralToneAndRejectsUnknownTokens() {
        val spec = resolveSurface(
            components("""[{"id":"root","component":"Metric","label":"Delta","value":"+5","tone":"positive"}]"""),
            data("{}"),
        ) as SurfaceSpec.Metric
        assertEquals("positive", spec.tone)
        assertEquals("", spec.delta)
    }

    @Test
    fun boardColumnsAndItemsCountAgainstTheDrawBudget() {
        val columns = """[{"id":"a","title":"A"},{"id":"b","title":"B"}]"""
        // Each repeated Board counts itself, its columns and its items, so 700 boards exceed the 2,000-part budget.
        val boards = (1..700).joinToString(",") { "{}" }
        val repeated = components(
            """[
              {"id":"root","component":"Column","children":{"componentId":"board","path":"/boards"}},
              {"id":"board","component":"Board","columns":$columns,"items":[{"id":"x","title":"x","columnId":"a"}]}
            ]""",
        )
        assertThrows(SurfaceTooLarge::class.java) { resolveSurface(repeated, data("""{"boards":[$boards]}""")) }
        // A single Board with more than the budget in items is refused as a whole.
        val items = (1..2100).joinToString(",") { """{"id":"$it","title":"t","columnId":"a"}""" }
        val manyItems = components("""[{"id":"root","component":"Board","columns":$columns,"items":[$items]}]""")
        assertThrows(SurfaceTooLarge::class.java) { resolveSurface(manyItems, data("{}")) }
        // A board under the budget still resolves with all of its items and columns.
        val smallItems = (1..5).joinToString(",") { """{"id":"$it","title":"t","columnId":"a"}""" }
        val small = components("""[{"id":"root","component":"Board","columns":$columns,"items":[$smallItems]}]""")
        assertTrue(resolveSurface(small, data("{}")) is SurfaceSpec.Board)
    }
}
