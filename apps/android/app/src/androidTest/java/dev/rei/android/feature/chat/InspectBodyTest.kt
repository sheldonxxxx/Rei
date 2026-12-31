package dev.rei.android.feature.chat

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import dev.rei.android.data.ReiApi
import dev.rei.android.data.RunTrace
import dev.rei.android.data.TraceStep
import dev.rei.android.ui.theme.ReiTheme
import java.util.concurrent.TimeUnit
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

class InspectBodyTest {
    @get:Rule
    val compose = createComposeRule()

    private fun runs(status: String) = listOf(
        RunTrace(
            "r1", status, "m1",
            listOf(TraceStep("st1", "tool.call", status, 0, null, false, "bash", null, null, "Step is $status", null, null, null, null, null, null, null, null)),
            null, 0,
        ),
    )

    @Test
    fun anOpenStepFollowsItsRunToTheEnd() = MockWebServer().use { server ->
        repeat(3) { server.enqueue(MockResponse().setHeader("Content-Type", "application/json").setBody("{}")) }
        var runs by mutableStateOf(runs("running"))
        val api = ReiApi(server.url("/").toString(), "token")
        compose.setContent {
            ReiTheme { InspectBody(api, "s1", runs, InspectTarget("r1", "st1"), onClose = {}, approvalMessages = emptyMap(), onOpenApproval = {}) }
        }
        compose.waitForIdle()
        assertEquals("/api/steps/st1", server.takeRequest(5, TimeUnit.SECONDS)?.path)

        compose.runOnIdle { runs = runs("ok") }
        compose.waitForIdle()
        assertEquals("its record is read again once it ends", "/api/steps/st1", server.takeRequest(5, TimeUnit.SECONDS)?.path)

        // It left the loaded runs: what was last known stays open.
        compose.runOnIdle { runs = emptyList() }
        compose.waitForIdle()
        assertEquals(null, server.takeRequest(200, TimeUnit.MILLISECONDS))
        Unit
    }
}
