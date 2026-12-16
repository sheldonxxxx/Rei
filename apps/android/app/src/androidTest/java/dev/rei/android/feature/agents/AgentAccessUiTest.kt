package dev.rei.android.feature.agents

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
import androidx.compose.ui.test.performScrollTo
import dev.rei.android.data.ReiApi
import dev.rei.android.ui.theme.ReiTheme
import kotlinx.serialization.json.JsonObject
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.Assert.assertTrue
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

class AgentAccessUiTest {
    @get:Rule
    val compose = createComposeRule()

    @Test
    fun emptySelectedScopeExplainsItsEffectAndOpensTheFolderPicker() {
        var opened = false
        compose.setContent {
            var access by remember { mutableStateOf(JsonObject(emptyMap()).agentAccess()) }
            ReiTheme {
                Column(Modifier.verticalScroll(rememberScrollState())) {
                    AgentContextData(
                        access, enabled = true, update = { access = it },
                        openFolders = { opened = true }, openSpaces = {},
                    )
                }
            }
        }

        compose.onNodeWithText("Knowledge scope").performClick()
        compose.onNodeWithText("Selected folders", ignoreCase = true).performClick()
        compose.onNodeWithText("No folders selected. This agent cannot access any Knowledge pages.").assertIsDisplayed()
        compose.onNodeWithText("Choose folders").performClick()
        compose.runOnIdle { assertTrue(opened) }
    }

    @Test
    fun selectedSpacesScopeExplainsEmptySelectionAndOpensTheSpacePicker() {
        var opened = false
        compose.setContent {
            var access by remember { mutableStateOf(JsonObject(emptyMap()).agentAccess()) }
            ReiTheme {
                Column(Modifier.verticalScroll(rememberScrollState())) {
                    AgentContextData(
                        access, enabled = true, update = { access = it },
                        openFolders = {}, openSpaces = { opened = true },
                    )
                }
            }
        }

        compose.onNodeWithText("Space scope").performScrollTo().performClick()
        compose.onNodeWithText("Selected Spaces", ignoreCase = true).performClick()
        compose.onNodeWithText("No Spaces selected. This agent cannot access any Spaces.").performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("Choose Spaces").performScrollTo().performClick()
        compose.runOnIdle { assertTrue(opened) }
    }

    @Test
    fun spaceScopePickerListsLiveSpacesAndRemovesUnavailableOnes() {
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse = when {
                    request.path == "/api/spaces?status=all" -> MockResponse()
                        .setHeader("Content-Type", "application/json")
                        .setBody("""{"spaces":[{"id":"spc_1","title":"Trip"},{"id":"spc_2","title":"Budget"},{"id":"spc_3","title":"Archived Plan","status":"archived"}],"trashedCount":0}""")
                    else -> MockResponse().setResponseCode(404).setBody("{}")
                }
            }
            val api = ReiApi(server.url("/").toString(), "token")
            var pickerState: Set<String> = emptySet()
            compose.setContent {
                var selected by remember { mutableStateOf(emptySet<String>()) }
                ReiTheme {
                    SpaceScopePicker(api, selected, update = { selected = it; pickerState = it }, onDone = {})
                }
            }
            compose.waitUntil(5_000) {
                compose.onAllNodesWithText("Trip").fetchSemanticsNodes().isNotEmpty()
            }
            compose.onNodeWithText("No Spaces selected. This agent cannot access any Spaces.").assertIsDisplayed()
            compose.onNodeWithText("Trip").performClick()
            compose.runOnIdle { assertEquals(setOf("spc_1"), pickerState) }
            compose.onNodeWithText("Budget").performClick()
            compose.runOnIdle { assertEquals(setOf("spc_1", "spc_2"), pickerState) }
            compose.onNodeWithText("Archived Plan").performClick()
            compose.runOnIdle { assertEquals(setOf("spc_1", "spc_2", "spc_3"), pickerState) }
        }
    }

    @Test
    fun spaceScopePickerShowsUnavailableSpacesSoTheyCanBeRemoved() {
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse = when {
                    request.path == "/api/spaces?status=all" -> MockResponse()
                        .setHeader("Content-Type", "application/json")
                        .setBody("""{"spaces":[{"id":"spc_1","title":"Trip"}],"trashedCount":0}""")
                    else -> MockResponse().setResponseCode(404).setBody("{}")
                }
            }
            val api = ReiApi(server.url("/").toString(), "token")
            var picked: Set<String>? = null
            compose.setContent {
                var selected by remember { mutableStateOf(setOf("spc_missing")) }
                ReiTheme {
                    SpaceScopePicker(api, selected, update = { selected = it; picked = it }, onDone = {})
                }
            }
            compose.waitUntil(5_000) {
                compose.onAllNodesWithText("Unavailable Space").fetchSemanticsNodes().isNotEmpty()
            }
            compose.onNodeWithText("Unavailable Space").performClick()
            compose.runOnIdle { assertEquals(emptySet<String>(), picked) }
        }
    }

    @Test
    fun theManageTriggersActionIsAvailableEvenWhenAgentTriggerAccessIsOff() {
        var opened = false
        compose.setContent {
                    val access = remember { JsonObject(emptyMap()).agentAccess().update(AgentCapability.Triggers, "off") }
            ReiTheme {
                Column {
                    AgentAutomation(access, enabled = true, update = {}, openTriggers = { opened = true })
                }
            }
        }

        compose.onNodeWithText("Manage triggers").performClick()
        compose.runOnIdle { assertTrue(opened) }
    }
}
