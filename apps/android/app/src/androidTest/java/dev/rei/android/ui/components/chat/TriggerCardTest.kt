package dev.rei.android.ui.components.chat

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.width
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import dev.rei.android.data.TriggerMessage
import dev.rei.android.ui.theme.ReiTheme
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

class TriggerCardTest {
    @get:Rule
    val compose = createComposeRule()

    @Test
    fun longReportHasTwoClearActionsOnACompactScreenWithLargeText() {
        val name = "Morning weather and travel conditions"
        val trigger = TriggerMessage(TriggerMessage.Kind.Report, "t1", name, "s1", "**Rain after lunch**")
        val destinations = mutableListOf<String>()
        compose.setContent {
            ReiTheme {
                CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, fontScale = 2f)) {
                    Box(Modifier.width(280.dp)) {
                        TriggerCard(trigger, false, null, { destinations += "trigger:$it" }, { destinations += "run:$it" })
                    }
                }
            }
        }
        compose.onNodeWithText("Rain after lunch").assertIsDisplayed()
        compose.onNodeWithText(name).assertIsDisplayed().performClick()
        compose.onNodeWithText("Open run").assertIsDisplayed().performClick()
        assertEquals(listOf("trigger:t1", "run:s1"), destinations)
    }

    @Test
    fun backgroundDetailExposesOnlyTheSourceAndNeverItsRawInput() {
        val trigger = TriggerMessage(TriggerMessage.Kind.Report, "t1", "Weather", "s1", "Raw background input")
        compose.setContent { ReiTheme { TriggerCard(trigger, true, null, {}, {}) } }
        compose.onNodeWithText("Background result").assertIsDisplayed()
        compose.onNodeWithText("Open run").assertIsDisplayed()
        compose.onNodeWithText("Raw background input").assertDoesNotExist()
    }

    @Test
    fun failureShowsThePlainReasonAndNoActionForAnAbsentRun() {
        val trigger = TriggerMessage(TriggerMessage.Kind.Failed, "t1", "Weather", null, "*Forecast unavailable*")
        compose.setContent { ReiTheme { TriggerCard(trigger, false, null, {}, {}) } }
        compose.onNodeWithText("Run failed").assertIsDisplayed()
        compose.onNodeWithText("*Forecast unavailable*").assertIsDisplayed()
        compose.onNodeWithText("Open run").assertDoesNotExist()
    }
}
