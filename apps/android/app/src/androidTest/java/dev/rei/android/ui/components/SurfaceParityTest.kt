package dev.rei.android.ui.components

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextInput
import dev.rei.android.data.ReiApi
import dev.rei.android.ui.components.chat.InlineSurface
import dev.rei.android.ui.components.chat.LocalSubmittedSurfaceActions
import dev.rei.android.ui.components.chat.LocalSurfaceDrafts
import dev.rei.android.ui.components.chat.SurfaceDrafts
import dev.rei.android.ui.theme.ReiTheme
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test

class SurfaceParityTest {
    @get:Rule
    val compose = createComposeRule()

    private fun render(
        components: String,
        data: String = "{}",
        api: ReiApi = ReiApi("http://127.0.0.1:1"),
        submitted: Set<Pair<String, String>> = emptySet(),
    ) = compose.setContent {
        ReiTheme {
            CompositionLocalProvider(LocalSubmittedSurfaceActions provides submitted) {
                Column(Modifier.verticalScroll(rememberScrollState())) {
                    InlineSurface(api, "chat", Json.parseToJsonElement(
                        """{
                          "surfaceId":"surface","state":"idle","sessionId":"chat","title":"Plan","revision":1,"protocolVersion":"1.0",
                          "fallback":"Plain fallback",
                          "message":{"createSurface":{"catalogId":"rei/catalog/1","components":$components,"dataModel":$data}}
                        }""",
                    ).jsonObject)
                }
            }
        }
    }

    @Test
    fun chartOffersItsValuesWithoutColorAndRepeatedListReachesTheLastItem() {
        val data = (1..107).joinToString(",", "{\"items\":[", "]}") { "\"Item $it\"" }
        render("""
            [
              {"id":"root","component":"Column","children":["chart","list"]},
              {"id":"chart","component":"Chart","variant":"pie","unit":"JPY","labels":["Food","Travel"],
                "series":[{"name":"Budget","values":[20,100]}]},
              {"id":"list","component":"List","children":{"componentId":"label","path":"/items"}},
              {"id":"label","component":"Text","text":{"@path":"."}}
            ]
        """, data)
        val chart = compose.onNodeWithContentDescription("Pie chart").assertIsDisplayed()
        val nextValue = chart.fetchSemanticsNode().config[SemanticsActions.CustomActions].single { it.label == "Next value" }
        compose.runOnIdle { assertTrue(nextValue.action()) }
        compose.onNodeWithText("Food: 20 JPY (17%)").assertIsDisplayed()
        compose.onNodeWithText("Show data").performClick()
        compose.onNodeWithText("Budget JPY").performScrollTo().assertIsDisplayed()
        repeat(4) { compose.onNodeWithText("Next").performScrollTo().performClick() }
        compose.onNodeWithText("Item 107").performScrollTo().assertIsDisplayed()
    }

    @Test
    fun invalidFormStaysInPlaceAndValidFormSubmitsExactlyOnce() {
        MockWebServer().use { server ->
            server.enqueue(MockResponse().setBody("""{"messageId":"sent","runId":"run"}""")
                .setHeader("Content-Type", "application/json"))
            render(form, """{"email":""}""", ReiApi(server.url("/").toString()))
            compose.onNodeWithText("Next").performClick()
            compose.onNodeWithText("Email is required.").assertIsDisplayed()
            assertEquals(0, server.requestCount)
            compose.onNodeWithText("Email").performTextInput("reader@example.com")
            compose.onNodeWithText("Next").performClick()
            compose.onNodeWithText("Submit").performClick()
            compose.waitUntil(5_000) { compose.onAllNodesWithText("Sent").fetchSemanticsNodes().isNotEmpty() }
            compose.onNodeWithText("Sent").assertIsDisplayed()
            assertEquals(1, server.requestCount)
            assertTrue(server.takeRequest().body.readUtf8().contains("reader@example.com"))
        }
    }

    @Test
    fun transcriptSubmissionRestoresSentAfterReopen() {
        render(form, """{"email":""}""", submitted = setOf("surface" to "root"))
        compose.onNodeWithText("Sent").assertIsDisplayed()
        compose.onNodeWithText("Next").assertDoesNotExist()
    }

    private val form = """
        [
          {"id":"root","component":"Steps","variant":"form","steps":[{"title":"Contact","child":"tabs"},{"title":"Confirm","child":"review"}],
            "action":{"event":{"name":"send","context":{"email":{"@path":"/email"}}}}},
          {"id":"tabs","component":"Tabs","tabs":[{"title":"About","child":"info"},{"title":"Contact info","child":"email"}]},
          {"id":"info","component":"Text","text":"Confirm the contact information."},
          {"id":"email","component":"TextField","label":"Email","value":{"@path":"/email"},
            "@checks":[{"condition":{"@call":"required","args":{"value":{"@path":"/email"}}},"message":"Email is required."}]},
          {"id":"review","component":"Text","text":"Review details"}
        ]
    """

    @Test
    fun aHalfFilledFormSurvivesLeavingTheScreen() {
        val drafts = SurfaceDrafts()
        var shown by mutableStateOf(true)
        val form = Json.parseToJsonElement("""{
          "surfaceId":"surface","state":"live","sessionId":"chat","title":"Plan","revision":1,"protocolVersion":"1.0","fallback":"Plain fallback",
          "message":{"createSurface":{"catalogId":"rei/catalog/1","dataModel":{"name":"","city":""},"components":[
            {"id":"root","component":"Steps","steps":[{"title":"Who","child":"who"},{"title":"Where","child":"where"}],"submitAction":{"id":"save","label":"Save"}},
            {"id":"who","component":"TextField","label":"Name","value":{"@path":"/name"}},
            {"id":"where","component":"TextField","label":"City","value":{"@path":"/city"}}
          ]}}
        }""").jsonObject
        compose.setContent {
            ReiTheme {
                CompositionLocalProvider(LocalSurfaceDrafts provides drafts) {
                    if (shown) InlineSurface(ReiApi("http://127.0.0.1:1"), "chat", form)
                }
            }
        }
        compose.onNodeWithText("Name").performTextInput("Ana")
        compose.onNodeWithText("Next").performClick()
        compose.onNodeWithText("City").performTextInput("Taipei")

        // Scrolled away, or the phone turned: the form's own state is gone.
        compose.runOnIdle { shown = false }
        compose.onNodeWithText("City").assertDoesNotExist()
        compose.runOnIdle { shown = true }

        compose.onNodeWithText("Taipei").assertExists()
        compose.onNodeWithText("Back").performClick()
        compose.onNodeWithText("Ana").assertExists()
    }
}
