package dev.rei.android.feature.settings

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import dev.rei.android.data.ReiApi
import dev.rei.android.ui.theme.ReiTheme
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

/** The trigger editor's optional Target Space picker follows the agent's Spaces access and scope. */
class TriggerSpacePickerTest {
    @get:Rule
    val compose = createComposeRule()

    private fun json(body: String) = MockResponse().setBody(body).setHeader("Content-Type", "application/json")

    private fun dispatcher(agentBody: String) = object : Dispatcher() {
        override fun dispatch(request: RecordedRequest): MockResponse = when (request.path) {
            "/api/agents" -> json(agentBody)
            "/api/spaces?status=active" -> json("""{"spaces":[{"id":"spc_1","title":"Trip"},{"id":"spc_2","title":"Budget"}],"trashedCount":0}""")
            else -> MockResponse().setResponseCode(404).setBody("{}")
        }
    }

    @Test
    fun pickerListsOnlySpacesTheAgentCanWriteToAndSavesTheChoice() {
        MockWebServer().use { server ->
            server.dispatcher = dispatcher("""{"agents":[{"id":"a1","name":"Rei","capabilities":{"spaces":"read_write"},"allowedSpaceIds":["spc_1"]}]}""")
            val api = ReiApi(server.url("/").toString(), "token")
            var current = TriggerDraft(agentId = "a1", name = "Weather", text = "Update")
            compose.setContent {
                var draft by remember { mutableStateOf(TriggerDraft(agentId = "a1", name = "Weather", text = "Update")) }
                ReiTheme {
                    Column(Modifier.verticalScroll(rememberScrollState())) {
                        val agentAccess = rememberResource("trigger.editor.agentAccess", api) { api.triggerAgentAccess() }
                        TriggerTargetSpaceField(api, draft, { draft = it; current = it }, enabled = true, agentAccess = agentAccess)
                    }
                }
            }
            compose.waitUntil(5_000) {
                compose.onAllNodesWithText("Target Space (optional)").fetchSemanticsNodes().isNotEmpty()
            }
            compose.onNodeWithText("Target Space (optional)").performClick()
            compose.onNodeWithText("Trip").assertIsDisplayed()
            compose.onNodeWithText("Budget").assertDoesNotExist()
            compose.onNodeWithText("Trip").performClick()
            compose.runOnIdle { assertEquals("spc_1", current.spaceId) }
            compose.onNodeWithText("Target Space (optional)").performClick()
            compose.onNodeWithText("None").performClick()
            compose.runOnIdle { assertEquals("", current.spaceId) }
        }
    }

    @Test
    fun spacesOffExplainsWhyThereIsNoTargetPicker() {
        MockWebServer().use { server ->
            server.dispatcher = dispatcher("""{"agents":[{"id":"a1","name":"Rei","capabilities":{"spaces":"off"}}]}""")
            val api = ReiApi(server.url("/").toString(), "token")
            compose.setContent {
                ReiTheme {
                    Column {
                        val agentAccess = rememberResource("trigger.editor.agentAccess", api) { api.triggerAgentAccess() }
                        TriggerTargetSpaceField(api, TriggerDraft(agentId = "a1", name = "Weather", text = "Update"), {}, enabled = true, agentAccess = agentAccess)
                    }
                }
            }
            compose.waitUntil(5_000) {
                compose.onAllNodesWithText("Spaces are off for this agent.", substring = true).fetchSemanticsNodes().isNotEmpty()
            }
            compose.onNodeWithText("Spaces are off for this agent.", substring = true).assertIsDisplayed()
            compose.onNodeWithText("Target Space (optional)").assertDoesNotExist()
        }
    }

    @Test
    fun readOnlySpacesExplainThatWriteAccessIsNeeded() {
        MockWebServer().use { server ->
            server.dispatcher = dispatcher("""{"agents":[{"id":"a1","name":"Rei","capabilities":{"spaces":"read"}}]}""")
            val api = ReiApi(server.url("/").toString(), "token")
            compose.setContent {
                ReiTheme {
                    Column {
                        val agentAccess = rememberResource("trigger.editor.agentAccess", api) { api.triggerAgentAccess() }
                        TriggerTargetSpaceField(api, TriggerDraft(agentId = "a1", name = "Weather", text = "Update"), {}, enabled = true, agentAccess = agentAccess)
                    }
                }
            }
            compose.waitUntil(5_000) {
                compose.onAllNodesWithText("read Spaces but not update", substring = true).fetchSemanticsNodes().isNotEmpty()
            }
            compose.onNodeWithText("read Spaces but not update", substring = true).assertIsDisplayed()
        }
    }

    @Test
    fun aStaleTargetSpaceCanBeClearedEvenWhenSpacesAccessIsOff() {
        MockWebServer().use { server ->
            server.dispatcher = dispatcher("""{"agents":[{"id":"a1","name":"Rei","capabilities":{"spaces":"off"}}]}""")
            val api = ReiApi(server.url("/").toString(), "token")
            var current = TriggerDraft(agentId = "a1", name = "Weather", text = "Update", spaceId = "spc_1")
            compose.setContent {
                var draft by remember { mutableStateOf(current) }
                ReiTheme {
                    Column {
                        val agentAccess = rememberResource("trigger.editor.agentAccess", api) { api.triggerAgentAccess() }
                        TriggerTargetSpaceField(api, draft, { draft = it; current = it }, enabled = true, agentAccess = agentAccess)
                    }
                }
            }
            compose.waitUntil(5_000) {
                compose.onAllNodesWithText("Clear target Space").fetchSemanticsNodes().isNotEmpty()
            }
            compose.onNodeWithText("Target Space:", substring = true).assertIsDisplayed()
            compose.onNodeWithText("Clear target Space").performClick()
            compose.runOnIdle { assertEquals("", current.spaceId) }
        }
    }
}
