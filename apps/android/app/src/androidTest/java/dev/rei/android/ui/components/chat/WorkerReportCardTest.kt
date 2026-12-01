package dev.rei.android.ui.components.chat

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.width
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.StateRestorationTester
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import dev.rei.android.data.AttachmentRef
import dev.rei.android.data.ReportFile
import dev.rei.android.data.ReportMemorySuggestion
import dev.rei.android.data.WorkerReport
import dev.rei.android.ui.theme.ReiTheme
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

class WorkerReportCardTest {
    @get:Rule
    val compose = createComposeRule()

    @Test
    fun resultCanBeExpandedAndStaysOpenAfterStateRestoration() {
        val restore = StateRestorationTester(compose)
        val sessions = mutableListOf<String>()
        val report = WorkerReport("Find train times", WorkerReport.Outcome.Completed, "**Three trains available**", "worker", resultChars = 100)
        restore.setContent {
            ReiTheme {
                CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, fontScale = 2f)) {
                    Box(Modifier.width(280.dp)) {
                        WorkerReportCard(report, null, { sessions += it }, {}, {})
                    }
                }
            }
        }
        compose.onNodeWithText("Find train times finished").assertIsDisplayed()
        compose.onNodeWithText("Three trains available").assertDoesNotExist()
        compose.onNodeWithText("Show result").assertIsDisplayed().performClick()
        compose.onNodeWithText("Three trains available").assertIsDisplayed()
        compose.onNodeWithText("Showing the start of the result. Open the session for the rest.").assertIsDisplayed()
        compose.onNodeWithText("Open session").assertIsDisplayed().performClick()
        assertEquals(listOf("worker"), sessions)
        restore.emulateSavedInstanceStateRestore()
        compose.onNodeWithText("Three trains available").assertIsDisplayed()
        compose.onNodeWithText("Hide result").performClick()
        compose.onNodeWithText("Three trains available").assertDoesNotExist()
    }

    @Test
    fun failedReportWithoutSummaryKeepsItsFilesAndMemorySuggestionsReachable() {
        val file = AttachmentRef("file", "v2", "Routes.md", 18)
        val attached = mutableListOf<AttachmentRef>()
        val report = WorkerReport(
            "Check fares", WorkerReport.Outcome.Failed, "",
            files = listOf(ReportFile(file.name, file, null)),
            memorySuggestions = listOf(ReportMemorySuggestion(ReportMemorySuggestion.Operation.Add, true, null, "Prefer trains")),
        )
        compose.setContent { ReiTheme { WorkerReportCard(report, null, {}, { attached += it }, {}) } }
        compose.onNodeWithText("Check fares failed").assertIsDisplayed()
        compose.onNodeWithText("Show result").assertDoesNotExist()
        compose.onNodeWithText("Open session").assertDoesNotExist()
        compose.onNodeWithText("Routes.md").performClick()
        assertEquals(listOf(file), attached)
        compose.onNodeWithText("Show 1 suggested memory edit").performClick()
        compose.onNodeWithText("Add to your profile").assertIsDisplayed()
        compose.onNodeWithText("After: Prefer trains").assertIsDisplayed()
    }
}
