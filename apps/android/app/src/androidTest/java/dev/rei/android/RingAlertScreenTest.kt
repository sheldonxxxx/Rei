package dev.rei.android

import android.content.Context
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.test.core.app.ApplicationProvider
import dev.rei.android.ui.theme.ReiTheme
import org.junit.Rule
import org.junit.Test

class RingAlertScreenTest {
    @get:Rule
    val compose = createComposeRule()

    @Test
    fun aLockedPhoneKeepsTheAlertsWordsUntilItIsUnlocked() {
        val hidden = ApplicationProvider.getApplicationContext<Context>().getString(R.string.ring_alert_hidden)
        var textHidden by mutableStateOf(true)
        compose.setContent {
            ReiTheme {
                RingAlertScreen(RingAlertData(1, "Call the clinic", "Ask for the results", null, "s1", null, isTest = false), textHidden, {}, {})
            }
        }
        compose.onNodeWithText("Call the clinic").assertDoesNotExist()
        compose.onNodeWithText("Ask for the results").assertDoesNotExist()
        compose.onNodeWithText(hidden).assertExists()

        compose.runOnIdle { textHidden = false }
        compose.onNodeWithText("Call the clinic").assertExists()
        compose.onNodeWithText("Ask for the results").assertExists()
        compose.onNodeWithText(hidden).assertDoesNotExist()
    }
}
