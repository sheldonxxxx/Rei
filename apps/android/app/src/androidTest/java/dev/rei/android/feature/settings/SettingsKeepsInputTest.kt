package dev.rei.android.feature.settings

import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextReplacement
import androidx.lifecycle.ViewModelStore
import androidx.lifecycle.ViewModelStoreOwner
import androidx.lifecycle.viewmodel.compose.LocalViewModelStoreOwner
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import dev.rei.android.R
import dev.rei.android.SignedInApp.Companion.json
import dev.rei.android.data.ReiApi
import dev.rei.android.shell.Destination
import dev.rei.android.shell.DrawerMode
import dev.rei.android.shell.LocalShell
import dev.rei.android.shell.ShellController
import dev.rei.android.ui.theme.ReiTheme
import java.util.concurrent.atomic.AtomicBoolean
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** What you type on a settings page stays through a rotation and a failed save, and one page's trouble stays on that page. */
@RunWith(AndroidJUnit4::class)
class SettingsKeepsInputTest {
    @get:Rule
    val compose = createComposeRule()

    private val server = MockWebServer()
    private val broken = AtomicBoolean(false)
    private val writes = mutableListOf<String>()
    private val api by lazy { ReiApi(server.url("/").toString().removeSuffix("/"), "token") }

    @Before
    fun startServer() {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                if (request.method != "GET") {
                    synchronized(writes) { writes += request.body.readUtf8() }
                    if (broken.get()) return json("""{"error":{"code":"unavailable","message":"The server is busy"}}""", 503)
                }
                return when (request.requestUrl?.encodedPath) {
                    "/api/settings/sandbox-network" -> json("""{"whitelist":["one.example"],"defaults":["one.example"]}""")
                    "/api/memory" -> json(
                        """{"profile":[{"id":"m1","doc":"profile","agentId":null,"text":"Likes tea","source":null,"sourceDeleted":false,"addedAt":1,"confirmedAt":1,"updatedAt":1}],
                            "agents":[],"userUsedTokens":1,"userTokenBudget":2,"usedTokens":1}""",
                    )
                    "/api/agents" -> json("""{"agents":[]}""")
                    else -> json("""{"ok":true}""")
                }
            }
        }
        server.start()
    }

    @After
    fun stopServer() {
        server.shutdown()
    }

    private fun str(id: Int, vararg args: Any) = ApplicationProvider.getApplicationContext<android.content.Context>().getString(id, *args)

    private fun waitFor(text: String) = compose.waitUntil(5_000) { compose.onAllNodes(hasText(text)).fetchSemanticsNodes().isNotEmpty() }

    /** An entry of the list, and not the same words in the text field. */
    private fun waitForRow(text: String) =
        compose.waitUntil(5_000) { compose.onAllNodes(hasText(text) and hasSetTextAction().not()).fetchSemanticsNodes().isNotEmpty() }

    /** View models that outlive the composition, as they do through a rotation. */
    private val owner = object : ViewModelStoreOwner {
        override val viewModelStore = ViewModelStore()
    }

    private fun show(content: @Composable () -> Unit) = compose.setContent {
        ReiTheme {
            CompositionLocalProvider(
                LocalViewModelStoreOwner provides owner,
                LocalShell provides ShellController(Destination.Settings, DrawerMode.Modal, {}, {}, {}),
                content = content,
            )
        }
    }

    @Test
    fun anUnsavedEditSurvivesTheScreenBeingBuiltAgain() {
        var turn by mutableStateOf(0)
        show {
            key(turn) { SandboxNetworkScreen(api) {} }
        }
        waitFor("one.example")
        val field = hasSetTextAction()
        compose.onNode(field).performTextReplacement("two.example")
        compose.onNodeWithText(str(R.string.knowledge_page_add)).performScrollTo().performClick()
        waitForRow("two.example")
        compose.onNode(field).performTextReplacement("half-typed")

        turn++
        waitFor("half-typed")
        waitForRow("two.example")
    }

    @Test
    fun aFailedSaveKeepsTheDialogAndItsText() {
        show { MemoryScreen(api, {}, {}, {}) }
        waitFor("Likes tea")
        compose.onNodeWithText("Likes tea").performScrollTo().performClick()
        waitFor(str(R.string.knowledge_page_edit))
        compose.onNodeWithText(str(R.string.knowledge_page_edit)).performClick()
        waitFor(str(R.string.settings_memory_edit_title))
        broken.set(true)
        compose.onNode(hasSetTextAction()).performTextReplacement("Likes green tea")
        compose.onNodeWithText(str(R.string.common_save)).performClick()
        waitFor("The server is busy")
        compose.onNode(hasSetTextAction()).assertIsDisplayed()
        compose.onNodeWithText("Likes green tea").assertIsDisplayed()

        broken.set(false)
        compose.onNodeWithText(str(R.string.common_save)).performClick()
        compose.waitUntil(5_000) { compose.onAllNodes(hasText(str(R.string.settings_memory_edit_title))).fetchSemanticsNodes().isEmpty() }
        assertEquals(2, synchronized(writes) { writes.count { "Likes green tea" in it } })
    }

    @Test
    fun aFailedSaveOnOnePageDoesNotShowOnTheNext() {
        var page by mutableStateOf("network")
        show {
            key(page) {
                SettingsPaneOwner(page) {
                    if (page == "network") SandboxNetworkScreen(api) {} else MemoryScreen(api, {}, {}, {})
                }
            }
        }
        waitFor("one.example")
        broken.set(true)
        compose.onNode(hasSetTextAction()).performTextReplacement("two.example")
        compose.onNodeWithText(str(R.string.knowledge_page_add)).performScrollTo().performClick()
        compose.onNodeWithText(str(R.string.settings_perm_sandbox_save)).performScrollTo().performClick()
        waitFor("The server is busy")

        page = "memory"
        waitFor("Likes tea")
        assertEquals(0, compose.onAllNodes(hasText("The server is busy")).fetchSemanticsNodes().size)
    }
}
