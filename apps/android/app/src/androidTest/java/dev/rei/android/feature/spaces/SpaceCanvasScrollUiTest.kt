package dev.rei.android.feature.spaces

import android.annotation.SuppressLint
import android.view.ViewGroup
import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.DisposableEffect
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipeDown
import androidx.compose.ui.test.swipeUp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import dev.rei.android.ui.theme.ReiTheme
import java.util.concurrent.atomic.AtomicReference
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test

class SpaceCanvasScrollUiTest {
    @get:Rule
    val compose = createComposeRule()

    private fun tallHtml(): String = """
        <!doctype html>
        <html>
        <head>
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <style>
            html, body { margin: 0; padding: 0; }
            #btn { display: block; width: 100%; height: 120px; font-size: 24px; }
            .tall { height: 3500px; background: linear-gradient(#222, #666); }
          </style>
        </head>
        <body>
          <button id="btn" onclick="window.__clicks = (window.__clicks || 0) + 1;">Tap me</button>
          <div class="tall"></div>
          <script>window.__clicks = 0;</script>
        </body>
        </html>
    """.trimIndent()

    private fun shortHtml(): String = """
        <!doctype html>
        <html>
        <head>
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <style>
            html, body { margin: 0; padding: 0; height: 200px; background: #333; }
          </style>
        </head>
        <body>
          <div style="padding: 16px; color: white;">Short canvas</div>
        </body>
        </html>
    """.trimIndent()

    @SuppressLint("SetJavaScriptEnabled")
    private fun mountCanvasInScrollableColumn(
        html: String,
        scrollStateRef: AtomicReference<ScrollState>,
        webViewRef: AtomicReference<ZoomableCanvasWebView>,
        viewportHeightDp: Int = 650,
        headerHeightDp: Int = 200,
        canvasHeightDp: Int = 600,
    ) {
        compose.setContent {
            ReiTheme {
                val scrollState = rememberScrollState()
                scrollStateRef.set(scrollState)
                Box(Modifier.fillMaxSize()) {
                    Column(
                        Modifier
                            .fillMaxWidth()
                            .height(viewportHeightDp.dp)
                            .verticalScroll(scrollState),
                    ) {
                        Box(Modifier.fillMaxWidth().height(headerHeightDp.dp)) {
                            Text("Header")
                        }
                        AndroidView(
                            factory = { context ->
                                ZoomableCanvasWebView(
                                    context = context,
                                    isZoomed = { false },
                                    outerCanScrollDown = { scrollState.canScrollForward },
                                    outerCanScrollUp = { scrollState.canScrollBackward },
                                ).apply {
                                    layoutParams = ViewGroup.LayoutParams(
                                        ViewGroup.LayoutParams.MATCH_PARENT,
                                        ViewGroup.LayoutParams.MATCH_PARENT,
                                    )
                                    settings.javaScriptEnabled = true
                                    loadDataWithBaseURL("https://example.invalid/", html, "text/html", "utf-8", null)
                                    webViewRef.set(this)
                                }
                            },
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(canvasHeightDp.dp)
                                .testTag("canvas-webview"),
                        )
                    }
                    DisposableEffect(Unit) {
                        onDispose {
                            webViewRef.getAndSet(null)?.let { view ->
                                view.stopLoading()
                                view.destroy()
                            }
                        }
                    }
                }
            }
        }
    }

    private fun webViewScrollY(ref: AtomicReference<ZoomableCanvasWebView>): Int {
        var y = 0
        compose.runOnUiThread { y = ref.get()?.scrollY ?: 0 }
        return y
    }

    private fun webViewCanScrollVertically(ref: AtomicReference<ZoomableCanvasWebView>, direction: Int): Boolean {
        var can = false
        compose.runOnUiThread { can = ref.get()?.canScrollVertically(direction) == true }
        return can
    }

    private fun webViewJsClicks(ref: AtomicReference<ZoomableCanvasWebView>): String {
        val result = AtomicReference("")
        compose.runOnUiThread {
            ref.get()?.evaluateJavascript("String(window.__clicks || 0)") { value ->
                result.set(value?.trim('"') ?: "")
            }
        }
        compose.waitUntil(timeoutMillis = 3_000) { result.get().isNotEmpty() }
        return result.get()
    }

    @Test
    fun tallCanvasScrollsOuterFirstThenInnerThenRewindsInnerBeforeOuter() {
        val scrollStateRef = AtomicReference<ScrollState>()
        val webViewRef = AtomicReference<ZoomableCanvasWebView>()
        mountCanvasInScrollableColumn(tallHtml(), scrollStateRef, webViewRef)

        // Wait until Chromium finishes laying out the tall document inside the WebView.
        compose.waitUntil(timeoutMillis = 10_000) {
            webViewRef.get() != null &&
                scrollStateRef.get() != null &&
                scrollStateRef.get().maxValue > 0 &&
                webViewCanScrollVertically(webViewRef, 1)
        }
        compose.waitForIdle()

        val initialOuter = scrollStateRef.get().value
        assertEquals(0, initialOuter)
        assertEquals(0, webViewScrollY(webViewRef))

        // 1. Swiping up on the WebView scrolls the outer Column first.
        compose.onNodeWithTag("canvas-webview").performTouchInput {
            swipeUp(startY = height * 0.65f, endY = height * 0.15f, durationMillis = 400)
        }
        compose.waitUntil(timeoutMillis = 5_000) { scrollStateRef.get().value > 0 }
        assertTrue("Expected outer scrollState to move down first", scrollStateRef.get().value > 0)

        // Keep swiping up until outer hits maxValue and WebView scrolls internally.
        var attempts = 0
        while (attempts < 8 && webViewScrollY(webViewRef) <= 0) {
            compose.onNodeWithTag("canvas-webview").performTouchInput {
                swipeUp(startY = height * 0.7f, endY = height * 0.15f, durationMillis = 400)
            }
            compose.waitForIdle()
            attempts++
        }
        val outerAtBottom = scrollStateRef.get().value
        val maxOuter = scrollStateRef.get().maxValue
        assertEquals("Expected outer scrollState to reach bottom before inner scroll stops", maxOuter, outerAtBottom)
        assertTrue("Expected WebView to scroll internally past 0", webViewScrollY(webViewRef) > 0)

        // Push inner scroll a bit further so a single drag down rewinds inner first without hitting 0 immediately.
        compose.onNodeWithTag("canvas-webview").performTouchInput {
            swipeUp(startY = height * 0.7f, endY = height * 0.15f, durationMillis = 400)
        }
        compose.waitForIdle()
        val innerBeforeRewind = webViewScrollY(webViewRef)
        assertTrue("Expected inner scrollY > 0 before rewind", innerBeforeRewind > 0)

        // 3a. Swiping down while inner scrollY > 0 rewinds WebView first while outer stays at bottom.
        compose.onNodeWithTag("canvas-webview").performTouchInput {
            swipeDown(startY = height * 0.2f, endY = height * 0.5f, durationMillis = 500)
        }
        compose.waitForIdle()
        val innerAfterFirstRewind = webViewScrollY(webViewRef)
        assertTrue(
            "Expected WebView scrollY to decrease from $innerBeforeRewind, got $innerAfterFirstRewind",
            innerAfterFirstRewind < innerBeforeRewind,
        )
        if (innerAfterFirstRewind > 0) {
            assertEquals(
                "Expected outer scrollState to remain at bottom while WebView still has scrollY > 0",
                maxOuter,
                scrollStateRef.get().value,
            )
        }

        // 3b. Rewind all the way through WebView and then back up the outer Column.
        var rewindAttempts = 0
        while (rewindAttempts < 12 && (webViewScrollY(webViewRef) > 0 || scrollStateRef.get().value >= maxOuter)) {
            compose.onNodeWithTag("canvas-webview").performTouchInput {
                swipeDown(startY = height * 0.15f, endY = height * 0.7f, durationMillis = 350)
            }
            compose.waitForIdle()
            rewindAttempts++
        }
        assertEquals("Expected WebView scrollY to rewind to 0", 0, webViewScrollY(webViewRef))
        assertTrue(
            "Expected outer scrollState to rewind below maxValue=$maxOuter, got ${scrollStateRef.get().value}",
            scrollStateRef.get().value < maxOuter,
        )
    }

    @Test
    fun tapInsideCanvasWebViewFiresJavaScriptClick() {
        val scrollStateRef = AtomicReference<ScrollState>()
        val webViewRef = AtomicReference<ZoomableCanvasWebView>()
        mountCanvasInScrollableColumn(tallHtml(), scrollStateRef, webViewRef)

        compose.waitUntil(timeoutMillis = 10_000) {
            webViewRef.get() != null && webViewCanScrollVertically(webViewRef, 1)
        }
        compose.waitForIdle()
        assertEquals("0", webViewJsClicks(webViewRef))

        // Tap the 120px button at the top of the WebView.
        compose.onNodeWithTag("canvas-webview").performTouchInput {
            down(center.copy(y = 60f))
            up()
        }
        compose.waitUntil(timeoutMillis = 5_000) { webViewJsClicks(webViewRef) == "1" }
        assertEquals("1", webViewJsClicks(webViewRef))
    }

    @Test
    fun shortCanvasStillScrollsOuterColumnVertically() {
        val scrollStateRef = AtomicReference<ScrollState>()
        val webViewRef = AtomicReference<ZoomableCanvasWebView>()
        mountCanvasInScrollableColumn(shortHtml(), scrollStateRef, webViewRef, viewportHeightDp = 650, headerHeightDp = 400, canvasHeightDp = 700)

        compose.waitUntil(timeoutMillis = 10_000) {
            webViewRef.get() != null && scrollStateRef.get() != null && scrollStateRef.get().maxValue > 0
        }
        compose.waitForIdle()

        assertEquals(0, scrollStateRef.get().value)
        compose.onNodeWithTag("canvas-webview").performTouchInput {
            swipeUp(startY = height * 0.3f, endY = height * 0.05f, durationMillis = 400)
        }
        compose.waitUntil(timeoutMillis = 5_000) { scrollStateRef.get().value > 0 }
        assertTrue("Expected short Canvas swipe to scroll outer Column", scrollStateRef.get().value > 0)
    }
}
