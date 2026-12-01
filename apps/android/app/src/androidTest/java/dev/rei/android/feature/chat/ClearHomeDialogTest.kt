package dev.rei.android.feature.chat

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import dev.rei.android.data.HomeChatScope
import dev.rei.android.data.Session
import dev.rei.android.ui.UiText
import dev.rei.android.ui.theme.ReiTheme
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test

class ClearHomeDialogTest {
    @get:Rule
    val compose = createComposeRule()

    private val home = Session("home", "planner", "Home", "", "home", "idle", 0)

    @Test
    fun namingTheAgentAndKeepingBranchesByDefaultMakesDeletionExplicit() {
        val choices = mutableListOf<Boolean>()
        var cancelled = false
        compose.setContent {
            ReiTheme {
                ClearHomeDialog(
                    HomeClearPrompt(home, "Travel planner", HomeChatScope(setOf("branch"), true), loading = false),
                    onLoadScope = {},
                    onConfirm = { choices += it },
                    onDismiss = { cancelled = true },
                )
            }
        }

        compose.onNodeWithText("Travel planner", substring = true).assertIsDisplayed()
        compose.onNodeWithText("Chats it started stay available", substring = true).assertIsDisplayed()
        compose.onNodeWithText("Cancel").performClick()
        compose.runOnIdle { assertTrue(cancelled); assertTrue(choices.isEmpty()) }
        compose.onNodeWithText("Also delete its branches").assertIsOff()
        compose.onNodeWithText("Clear Home chat").performClick()
        compose.onNodeWithText("Also delete its branches").performClick()
        compose.onNodeWithText("Clear Home chat").performClick()
        compose.runOnIdle { assertEquals(listOf(false, true), choices) }
    }

    @Test
    fun aFailedScopeLookupOffersRetryWithoutEnablingDeletion() {
        var retried = false
        compose.setContent {
            ReiTheme {
                ClearHomeDialog(
                    HomeClearPrompt(home, "Planner", loading = false, error = UiText.Literal("Try connecting again.")),
                    onLoadScope = { retried = true },
                    onConfirm = { error("The scope must load first.") },
                    onDismiss = {},
                )
            }
        }

        compose.onNodeWithText("Clear Home chat").assertDoesNotExist()
        compose.onNodeWithText("Try connecting again.").assertIsDisplayed()
        compose.onNodeWithText("Try again").performClick()
        compose.runOnIdle { assertTrue(retried) }
    }
}
