package dev.rei.android.feature.agents

import androidx.compose.foundation.layout.Column
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import dev.rei.android.ui.theme.ReiTheme
import kotlinx.serialization.json.JsonObject
import org.junit.Assert.assertTrue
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
                Column {
                    AgentContextData(access, enabled = true, update = { access = it }, openFolders = { opened = true })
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
