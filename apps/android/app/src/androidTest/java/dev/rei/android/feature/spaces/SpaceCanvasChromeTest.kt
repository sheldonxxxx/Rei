package dev.rei.android.feature.spaces

import android.content.ClipboardManager
import android.content.Context
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.core.app.ApplicationProvider
import dev.rei.android.R
import dev.rei.android.data.SpaceDetail
import dev.rei.android.data.SpaceStatus
import dev.rei.android.data.SpaceSummary
import dev.rei.android.data.SpaceViewKind
import dev.rei.android.ui.theme.ReiTheme
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

/** Canvas chrome, found the way TalkBack finds it: by what it reads. */
class SpaceCanvasChromeTest {
    @get:Rule
    val compose = createComposeRule()

    private val context: Context
        get() = ApplicationProvider.getApplicationContext()

    private fun str(id: Int, vararg args: Any) = context.getString(id, *args)

    private val html = "<div id=\"root\">Hello Canvas</div>"

    private fun detail() = SpaceDetail(
        space = SpaceSummary(
            id = "sp1",
            title = "Trip",
            description = "",
            tags = emptyList(),
            status = SpaceStatus.Active,
            pinned = false,
            pinScheduleJson = null,
            viewKind = SpaceViewKind.Canvas,
            canvasAllowCdn = false,
            canvasCdnHosts = listOf("https://cdn.jsdelivr.net"),
            revision = 3,
            lastViewedRevision = 3,
            hasUnreadChanges = false,
            taint = emptyList(),
            pairedAgentId = null,
            pairedSessionId = null,
            createdAt = 0L,
            updatedAt = 0L,
            trashedAt = null,
        ),
        catalogId = "rei/catalog/1",
        protocolVersion = "1.0",
        components = emptyList(),
        dataModel = buildJsonObject {
            put("count", 2)
            put("label", "open")
        },
        canvasHtml = html,
        fallback = "Text version of the Canvas.",
        revisions = emptyList(),
        feeds = emptyList(),
    )

    @Test
    fun cdnBannerListsTheHostsAndLetsTheOwnerAllowCdnLibraries() {
        var allowed = 0
        compose.setContent {
            ReiTheme {
                CanvasCdnOptInBanner(
                    hosts = listOf("https://cdn.jsdelivr.net", "https://unpkg.com"),
                    onAllow = { allowed++ },
                )
            }
        }
        compose.onNodeWithText(
            str(R.string.spaces_canvas_cdn_referenced, "https://cdn.jsdelivr.net, https://unpkg.com"),
        ).assertIsDisplayed()
        compose.onNodeWithText(str(R.string.spaces_canvas_cdn_blocked)).assertIsDisplayed()
        compose.onNodeWithText(str(R.string.spaces_canvas_cdn_allow)).assertIsDisplayed().performClick()
        assertEquals(1, allowed)
    }

    @Test
    fun sourceSheetShowsTheRawHtmlAndPrettyDataModelAndCopiesTheHtml() {
        var dismissed = 0
        compose.setContent {
            ReiTheme {
                SpaceSourceSheet(detail = detail(), onDismiss = { dismissed++ })
            }
        }
        compose.onNodeWithText(str(R.string.spaces_canvas_source_title)).assertIsDisplayed()
        compose.onNodeWithText(html).assertIsDisplayed()
        compose.onNodeWithText("\"count\": 2", substring = true).assertIsDisplayed()
        compose.onNodeWithText("\"label\": \"open\"", substring = true).assertIsDisplayed()
        compose.onNodeWithText(str(R.string.spaces_canvas_source_copy_html)).assertIsDisplayed().performClick()
        compose.onNodeWithText(str(R.string.spaces_canvas_source_copied)).assertExists()
        val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        assertEquals(html, clipboard.primaryClip?.getItemAt(0)?.text?.toString())
        compose.onNodeWithText(str(R.string.common_close)).performClick()
        assertEquals(1, dismissed)
    }

    @Test
    fun runtimeErrorBannerTogglesTheTextVersionAndDismisses() {
        compose.setContent {
            ReiTheme {
                var showText by remember { mutableStateOf(false) }
                var visible by remember { mutableStateOf(true) }
                androidx.compose.foundation.layout.Column {
                    if (visible) {
                        CanvasRuntimeErrorBanner(
                            message = "boom",
                            showTextVersion = showText,
                            onToggleTextVersion = { showText = !showText },
                            onDismiss = { visible = false },
                        )
                    }
                    if (showText) CanvasTextVersion("Text version of the Canvas.")
                }
            }
        }
        compose.onNodeWithText(str(R.string.spaces_canvas_runtime_error, "boom")).assertIsDisplayed()
        compose.onNodeWithText(str(R.string.spaces_canvas_show_text_version)).assertIsDisplayed().performClick()
        compose.onNodeWithText("Text version of the Canvas.").assertIsDisplayed()
        compose.onNodeWithText(str(R.string.spaces_canvas_hide_text_version)).assertIsDisplayed().performClick()
        compose.onNodeWithText("Text version of the Canvas.").assertDoesNotExist()
        compose.onNodeWithText(str(R.string.spaces_canvas_dismiss)).performClick()
        compose.onNodeWithText(str(R.string.spaces_canvas_runtime_error, "boom")).assertDoesNotExist()
    }

    @Test
    fun fallbackStateShowsThePlainTextVersionAndTriesAgain() {
        var retried = 0
        compose.setContent {
            ReiTheme {
                CanvasFallbackState(
                    message = str(R.string.spaces_canvas_no_webview),
                    fallback = "Text version of the Canvas.",
                    onRetry = { retried++ },
                )
            }
        }
        compose.onNodeWithText(str(R.string.spaces_canvas_no_webview)).assertIsDisplayed()
        compose.onNodeWithText("Text version of the Canvas.").assertIsDisplayed()
        compose.onNodeWithText(str(R.string.common_try_again)).assertIsDisplayed().performClick()
        assertEquals(1, retried)
    }
}
