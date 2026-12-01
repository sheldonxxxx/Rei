package dev.rei.android.ui.components

import androidx.compose.foundation.layout.Column
import androidx.compose.material3.Text
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import dev.rei.android.data.ReiApi
import dev.rei.android.ui.components.chat.InlineSurface
import dev.rei.android.ui.theme.ReiTheme
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import org.junit.Rule
import org.junit.Test

class SurfaceFallbackTest {
    @get:Rule
    val compose = createComposeRule()

    private val api = ReiApi("http://127.0.0.1:1")

    private fun surface(components: String, dataModel: String): JsonObject = Json.parseToJsonElement(
        """{
          "surfaceId":"s1","state":"frozen","sessionId":"ses1","title":"Plan","revision":1,"protocolVersion":"1.0",
          "fallback":"Plan: three steps",
          "message":{"createSurface":{"catalogId":"rei/catalog/1","components":$components,"dataModel":$dataModel}}
        }""",
    ).jsonObject

    @Test
    fun drawsAWorkingSurface() {
        compose.setContent {
            ReiTheme {
                InlineSurface(api, "ses1", surface("""[{"id":"root","component":"Text","text":"First step"}]""", "{}"))
            }
        }
        compose.onNodeWithText("First step").assertIsDisplayed()
    }

    @Test
    fun drawsNestedHorizontalRows() {
        compose.setContent {
            ReiTheme {
                InlineSurface(
                    api,
                    "ses1",
                    surface(
                        """[
                          {"id":"root","component":"Row","children":["inner"]},
                          {"id":"inner","component":"Row","children":["text"]},
                          {"id":"text","component":"Text","text":"Nested row"}
                        ]""",
                        "{}",
                    ),
                )
            }
        }
        compose.onNodeWithText("Nested row").assertIsDisplayed()
    }

    @Test
    fun drawsScrollableMarkdownAndTablesInsideARow() {
        compose.setContent {
            ReiTheme {
                InlineSurface(
                    api,
                    "ses1",
                    surface(
                        """[
                          {"id":"root","component":"Row","children":["group"]},
                          {"id":"group","component":"Column","children":["code","table"]},
                          {"id":"code","component":"Text","text":"~~~\ncode in row\n~~~"},
                          {"id":"table","component":"Table","columns":[{"key":"name","label":"Name"}],"rows":[{"name":"Visible cell"}]}
                        ]""",
                        "{}",
                    ),
                )
            }
        }
        compose.onNodeWithText("code in row", substring = true).assertIsDisplayed()
        compose.onNodeWithText("Visible cell").assertIsDisplayed()
    }

    @Test
    fun malformedComponentsLeaveTheFallbackAndNearbyContentVisible() {
        val malformed = JsonObject(surface("""[null]""", "{}") + ("title" to JsonArray(emptyList())))
        compose.setContent {
            ReiTheme {
                Column {
                    InlineSurface(api, "ses1", malformed)
                    Text("Next message")
                }
            }
        }
        compose.onNodeWithText("Plan: three steps").assertIsDisplayed()
        compose.onNodeWithText("Next message").assertIsDisplayed()
    }

    @Test
    fun showsTheFallbackTextWhenASurfaceCannotBeDrawn() {
        val rows = (1..100).joinToString(",") { """{"cells":[${(1..100).joinToString(",")}]}""" }
        compose.setContent {
            ReiTheme {
                InlineSurface(
                    api,
                    "ses1",
                    surface(
                        """[
                          {"id":"root","component":"Column","children":{"componentId":"row","path":"/rows"}},
                          {"id":"row","component":"Row","children":{"componentId":"cell","path":"cells"}},
                          {"id":"cell","component":"Text","text":"x"}
                        ]""",
                        """{"rows":[$rows]}""",
                    ),
                )
            }
        }
        compose.onNodeWithText("Plan: three steps").assertIsDisplayed()
        compose.onNodeWithText("This surface couldn't be drawn here. Inspect it for details.").assertIsDisplayed()
    }
}
