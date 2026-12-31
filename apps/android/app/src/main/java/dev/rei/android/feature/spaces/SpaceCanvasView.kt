package dev.rei.android.feature.spaces

import android.annotation.SuppressLint
import android.content.Context
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Base64
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.VelocityTracker
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.view.accessibility.AccessibilityManager
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.core.view.NestedScrollingChild3
import androidx.core.view.NestedScrollingChildHelper
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.State
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.net.toUri
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import dev.rei.android.R
import dev.rei.android.data.DownloadedFile
import dev.rei.android.data.ReiApi
import dev.rei.android.data.ReiFileTooLargeException
import dev.rei.android.data.Reference
import dev.rei.android.data.SpaceDataOp
import dev.rei.android.data.SpaceDataOpKind
import dev.rei.android.data.SpaceDetail
import dev.rei.android.data.SpaceStatus
import dev.rei.android.data.fetchFileBytes
import dev.rei.android.data.offline.OfflineReadCache
import dev.rei.android.data.parseReference
import dev.rei.android.data.spaceCanvasFrame
import dev.rei.android.feature.drive.DriveCache
import dev.rei.android.ui.UiText
import dev.rei.android.ui.asUiText
import dev.rei.android.ui.components.ConfirmDialog
import dev.rei.android.ui.theme.ReiShapes
import java.io.ByteArrayInputStream
import java.io.IOException
import java.util.Locale
import kotlin.math.abs
import kotlin.math.roundToInt
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

private const val CanvasFileLimitBytes = 15L * 1024 * 1024
private const val CanvasDocumentMimeType = "text/html"

/**
 * Imperative zoom handle shared between [SpaceCanvasView] and [SpaceZoomControls] in [SpaceDetailScreen].
 * WebView pinch gestures update [scale] live; button taps delegate back to the mounted [CanvasHost].
 */
@Stable
class CanvasZoomController {
    var scale by mutableFloatStateOf(SpaceMinZoom)
        internal set

    internal var onZoomIn: () -> Unit = {}
    internal var onZoomOut: () -> Unit = {}
    internal var onReset: () -> Unit = {}

    fun zoomIn() = onZoomIn()
    fun zoomOut() = onZoomOut()
    fun resetZoom() = onReset()

    internal fun attach(zoomIn: () -> Unit, zoomOut: () -> Unit, reset: () -> Unit) {
        onZoomIn = zoomIn
        onZoomOut = zoomOut
        onReset = reset
    }

    internal fun detach() {
        onZoomIn = {}
        onZoomOut = {}
        onReset = {}
        scale = SpaceMinZoom
    }
}

/**
 * Runs a Tier 2 Canvas Space inside a hardened, isolated WebView (ADR 0027).
 *
 * The frame document is fetched with the signed-in [ReiApi] and served from memory at
 * `https://rei-canvas-<nonce>.invalid/index.html`; the WebView never receives a server URL, token, or cookie access.
 * Only the main document and, when [SpaceDetail.space]'s `canvasAllowCdn` is on, GET requests to the exact curated CDN
 * hosts reach the network. Canvas code talks to the app through the nonce-checked `window.rei` bridge: data and theme
 * are pushed live without reloading the WebView, and `mutate`, `action`, `file` and `openLink` calls are handed to
 * the callbacks below. A Canvas script error shows a dismissible banner; a missing WebView, a failed fetch, or a
 * crashed renderer falls back to the plain-text [SpaceDetail.fallback] with a Try again button.
 *
 * [onMutate] returns the JSON result sent back as `rei:reply.result` (null answers `{"ok":true}`; a bare revision
 * number is wrapped as `{"revision": n}` like web and macOS); [onAction] receives `{"name": String, "context": JsonObject}`
 * and returns the same way. Both throw to reject the Canvas call.
 */
@Composable
fun SpaceCanvasView(
    api: ReiApi,
    detail: SpaceDetail,
    darkTheme: Boolean,
    onMutate: suspend (SpaceDataOp) -> JsonElement?,
    onAction: suspend (JsonObject) -> JsonElement?,
    onOpenFile: (fileId: String, versionId: String?) -> Unit,
    onOpenPage: (pageId: String, section: String?) -> Unit,
    onOpenSpace: (spaceId: String) -> Unit,
    onOpenExternal: (String) -> Unit,
    modifier: Modifier = Modifier,
    zoomController: CanvasZoomController? = null,
    offlineStore: OfflineReadCache? = null,
    driveCache: DriveCache? = null,
    offline: Boolean = false,
    outerCanScrollDown: () -> Boolean = { false },
    outerCanScrollUp: () -> Boolean = { false },
) {
    val context = LocalContext.current
    val space = detail.space
    // A retry changes frameKey, which also mints a new nonce, reloads the frame and resets the per-load UI state.
    var attempt by remember(space.id) { mutableIntStateOf(0) }
    val contentKey = remember(detail.canvasHtml, space.canvasAllowCdn, space.status) {
        canvasContentKey(detail.canvasHtml, space.canvasAllowCdn, space.status)
    }
    val frameKey = remember(detail.canvasHtml, space.canvasAllowCdn, space.status, attempt) {
        canvasFrameKey(detail.canvasHtml, space.canvasAllowCdn, space.status, attempt)
    }
    var frame by remember(space.id, frameKey) { mutableStateOf<LoadedCanvasFrame?>(null) }
    var loadFailure by remember(space.id, frameKey) { mutableStateOf<UiText?>(null) }
    var runtimeError by remember(space.id, frameKey) { mutableStateOf<String?>(null) }
    var showTextVersion by remember(space.id, frameKey) { mutableStateOf(false) }
    var canvasHeight by remember(space.id, frameKey) { mutableIntStateOf(CanvasInitialHeightDp) }
    var crashed by remember(space.id, frameKey) { mutableStateOf(false) }
    var pendingExternalUrl by remember(space.id, frameKey) { mutableStateOf<String?>(null) }
    LaunchedEffect(zoomController, space.id, frameKey) { zoomController?.scale = SpaceMinZoom }
    val webViewAvailable = remember(space.id, frameKey) {
        runCatching { WebViewCompat.getCurrentWebViewPackage(context) != null }.getOrDefault(false)
    }

    // Fetch the wrapped frame document and its CSP once per frameKey, pairing the document with the exact nonce
    // embedded inside it so cached offline frames pass bridge validation identically.
    LaunchedEffect(api, space.id, frameKey, offline) {
        if (frame != null) return@LaunchedEffect
        loadFailure = null
        if (offline) {
            val cached = withContext(Dispatchers.IO) { offlineStore?.cachedSpaceCanvasFrame(space.id, contentKey) }
            if (cached != null) {
                frame = LoadedCanvasFrame(cached.html, cached.csp, cached.nonce)
            } else {
                loadFailure = UiText.Resource(R.string.spaces_offline_uncached)
            }
            return@LaunchedEffect
        }
        val freshNonce = newCanvasNonce()
        val scheme = if (darkTheme) "dark" else "light"
        try {
            val reply = api.spaceCanvasFrame(space.id, freshNonce, frameKey, scheme)
            withContext(Dispatchers.IO) {
                runCatching { offlineStore?.cacheSpaceCanvasFrame(space.id, contentKey, freshNonce, reply.html, reply.csp) }
            }
            frame = LoadedCanvasFrame(reply.html, reply.csp, freshNonce)
        } catch (cancel: CancellationException) {
            throw cancel
        } catch (failure: Exception) {
            val cached = withContext(Dispatchers.IO) { offlineStore?.cachedSpaceCanvasFrame(space.id, contentKey) }
            if (cached != null) {
                frame = LoadedCanvasFrame(cached.html, cached.csp, cached.nonce)
            } else {
                loadFailure = failure.asUiText(UiText.Resource(R.string.spaces_canvas_load_failed))
            }
        }
    }
    val retry = { attempt += 1 }
    val bindings = CanvasBindings(
        context = context,
        api = api,
        detail = detail,
        darkTheme = darkTheme,
        offline = offline,
        offlineStore = offlineStore,
        driveCache = driveCache,
        strings = CanvasStrings(
            archivedReadOnly = stringResource(R.string.space_detail_archived_read_only),
            offlineReadOnly = stringResource(R.string.space_detail_offline_read_only),
            invalidFile = stringResource(R.string.spaces_canvas_error_invalid_file),
            fileTooLarge = stringResource(R.string.spaces_canvas_error_file_too_large),
            fileFailed = stringResource(R.string.spaces_canvas_error_file_failed),
            fileDecode = stringResource(R.string.spaces_canvas_error_file_decode),
            invalidMutate = stringResource(R.string.spaces_canvas_error_invalid_mutate),
            mutateFailed = stringResource(R.string.spaces_canvas_error_mutate_failed),
            actionName = stringResource(R.string.spaces_canvas_error_action_name),
            actionTouch = stringResource(R.string.spaces_canvas_error_action_touch),
            actionFailed = stringResource(R.string.spaces_canvas_error_action_failed),
        ),
        onMutate = onMutate,
        onAction = onAction,
        onOpenFile = onOpenFile,
        onOpenPage = onOpenPage,
        onOpenSpace = onOpenSpace,
        onOpenExternal = { url -> pendingExternalUrl = enqueuePendingCanvasExternalUrl(pendingExternalUrl, url) },
        onResize = { height -> canvasHeight = height },
        onRuntimeError = { message -> runtimeError = message },
        onRenderGone = { crashed = true },
        outerCanScrollDown = outerCanScrollDown,
        outerCanScrollUp = outerCanScrollUp,
    )
    val latest = rememberUpdatedState(bindings)

    Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        val currentError = runtimeError
        if (currentError != null) {
            CanvasRuntimeErrorBanner(
                message = currentError,
                showTextVersion = showTextVersion,
                onToggleTextVersion = { showTextVersion = !showTextVersion },
                onDismiss = { runtimeError = null },
            )
        }
        val loaded = frame
        val loadMessage = loadFailure?.asString()
        if (showTextVersion && webViewAvailable && loaded != null && loadMessage == null && !crashed) {
            CanvasTextVersion(detail.fallback)
        }
        when {
            !webViewAvailable -> CanvasFallbackState(
                message = stringResource(R.string.spaces_canvas_no_webview),
                fallback = detail.fallback,
                onRetry = retry,
            )
            loadMessage != null -> CanvasFallbackState(
                message = loadMessage,
                fallback = detail.fallback,
                onRetry = retry,
            )
            loaded == null -> CanvasLoadingState()
            crashed -> CanvasFallbackState(
                message = stringResource(R.string.spaces_canvas_crashed),
                fallback = detail.fallback,
                onRetry = retry,
            )
            else -> {
                val activeNonce = loaded.nonce
                val expectedHost = remember(activeNonce) { canvasHost(activeNonce) }
                var host by remember(activeNonce, loaded) { mutableStateOf<CanvasHost?>(null) }
                var startFailed by remember(activeNonce, loaded) { mutableStateOf(false) }
                if (startFailed) {
                    CanvasFallbackState(
                        message = stringResource(R.string.spaces_canvas_start_failed),
                        fallback = detail.fallback,
                        onRetry = retry,
                    )
                } else {
                    val currentHost = host
                    if (currentHost != null) {
                        DisposableEffect(currentHost, zoomController) {
                            zoomController?.attach(currentHost::zoomIn, currentHost::zoomOut, currentHost::resetZoom)
                            onDispose { zoomController?.detach() }
                        }
                        DisposableEffect(currentHost) { onDispose { currentHost.destroy() } }
                        LifecycleEventEffect(Lifecycle.Event.ON_PAUSE) { currentHost.pause() }
                        LifecycleEventEffect(Lifecycle.Event.ON_RESUME) { currentHost.resume() }
                        LaunchedEffect(currentHost, detail.dataModel, space.revision) { currentHost.pushData() }
                        LaunchedEffect(currentHost, darkTheme) { currentHost.pushTheme() }
                    }
                    val shape = ReiShapes.Card
                    AndroidView(
                        factory = { viewContext ->
                            val created = runCatching {
                                CanvasHost(viewContext, activeNonce, expectedHost, space.canvasAllowCdn, loaded, latest, zoomController)
                            }.getOrNull()
                            if (created == null) {
                                startFailed = true
                                View(viewContext)
                            } else {
                                host = created
                                created.webView
                            }
                        },
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(canvasHeight.dp)
                            .clip(shape)
                            .border(1.dp, MaterialTheme.colorScheme.outlineVariant, shape),
                        onRelease = { view ->
                            val released = host
                            if (released != null && released.webView === view) {
                                released.destroy()
                                host = null
                            }
                        },
                    )
                }
            }
        }
    }
    pendingExternalUrl?.let { url ->
        ConfirmDialog(
            title = stringResource(R.string.space_canvas_open_link_title),
            text = stringResource(R.string.space_canvas_open_link_body, formatCanvasExternalLinkPreview(url)),
            confirmLabel = stringResource(R.string.space_canvas_open_link_confirm),
            onConfirm = {
                pendingExternalUrl = null
                onOpenExternal(url)
            },
            onDismiss = { pendingExternalUrl = null },
        )
    }
}

/** One fetched Canvas frame document paired with its Content-Security-Policy header and embedded bridge nonce. */
private data class LoadedCanvasFrame(val html: String, val csp: String?, val nonce: String)

/** The current props and callbacks for a mounted host; read through [State] so the WebView always calls the latest. */
private data class CanvasBindings(
    val context: Context,
    val api: ReiApi,
    val detail: SpaceDetail,
    val darkTheme: Boolean,
    val offline: Boolean,
    val offlineStore: OfflineReadCache?,
    val driveCache: DriveCache?,
    val strings: CanvasStrings,
    val onMutate: suspend (SpaceDataOp) -> JsonElement?,
    val onAction: suspend (JsonObject) -> JsonElement?,
    val onOpenFile: (fileId: String, versionId: String?) -> Unit,
    val onOpenPage: (pageId: String, section: String?) -> Unit,
    val onOpenSpace: (spaceId: String) -> Unit,
    val onOpenExternal: (String) -> Unit,
    val onResize: (Int) -> Unit,
    val onRuntimeError: (String) -> Unit,
    val onRenderGone: () -> Unit,
    val outerCanScrollDown: () -> Boolean,
    val outerCanScrollUp: () -> Boolean,
)

private data class CanvasStrings(
    val archivedReadOnly: String,
    val offlineReadOnly: String,
    val invalidFile: String,
    val fileTooLarge: String,
    val fileFailed: String,
    val fileDecode: String,
    val invalidMutate: String,
    val mutateFailed: String,
    val actionName: String,
    val actionTouch: String,
    val actionFailed: String,
)

/** The JavaScript object (`window.ReiCanvasHost`) exposed to the Canvas in the pre-WebMessageListener fallback. */
internal class CanvasJsBridge(private val onMessage: (String?) -> Unit) {
    @JavascriptInterface
    fun postMessage(raw: String?) {
        onMessage(raw)
    }
}

private fun unavailableResponse(): WebResourceResponse =
    WebResourceResponse("text/plain", "utf-8", 404, "Unavailable", emptyMap(), null)

private fun Throwable.canvasErrorText(context: Context, fallback: String): String =
    asUiText(UiText.Literal(fallback)).asString(context).ifBlank { fallback }

private fun jsLiteral(value: JsonElement): String =
    value.toString().replace("\u2028", "\\u2028").replace("\u2029", "\\u2029")

/**
 * WebView subclass that claims parent scroll interception during multi-touch pinch, while zoomed in, or during
 * horizontal diagram pans, and coordinates vertical scrolling with an enclosing Compose scroll container via
 * [NestedScrollingChild3] so tall Canvases (past [CanvasMaxHeightDp]) and inner scrollable elements can scroll.
 */
internal class ZoomableCanvasWebView(
    context: Context,
    private val isZoomed: () -> Boolean,
    private val outerCanScrollDown: () -> Boolean = { false },
    private val outerCanScrollUp: () -> Boolean = { false },
) : WebView(context), NestedScrollingChild3 {
    private enum class GestureMode { Undecided, WebView, OuterScroll }

    private val childHelper = NestedScrollingChildHelper(this)
    private val touchSlop = ViewConfiguration.get(context).scaledTouchSlop.toFloat()
    private val minFlingVelocity = ViewConfiguration.get(context).scaledMinimumFlingVelocity
    private val maxFlingVelocity = ViewConfiguration.get(context).scaledMaximumFlingVelocity
    private val nestedConsumed = IntArray(2)
    private val nestedOffset = IntArray(2)
    private var velocityTracker: VelocityTracker? = null
    private var gestureMode = GestureMode.Undecided
    private var downRawX = 0f
    private var downRawY = 0f
    private var lastRawY = 0f
    private var webViewCancelled = false
    private var startedWebViewRootScroll = false

    /** When the reader last tapped, dragged or pressed a key in the Canvas itself (uptime), or null. */
    var lastUsedAt: Long? = null
        private set

    /** One touch starts the agent once. */
    fun spendUse() {
        lastUsedAt = null
    }

    /** Whether the reader may be using the Canvas without touches or keys: see [canvasActionAllowed]. */
    fun isUsedOtherwise(): Boolean =
        (hasFocus() && ViewCompat.getRootWindowInsets(this)?.isVisible(WindowInsetsCompat.Type.ime()) == true) ||
            context.getSystemService(AccessibilityManager::class.java)?.isEnabled == true

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        if (event.action == KeyEvent.ACTION_DOWN && event.keyCode != KeyEvent.KEYCODE_BACK) {
            lastUsedAt = SystemClock.uptimeMillis()
        }
        return super.dispatchKeyEvent(event)
    }

    init {
        isNestedScrollingEnabled = true
    }

    override fun setNestedScrollingEnabled(enabled: Boolean) {
        childHelper.isNestedScrollingEnabled = enabled
    }

    override fun isNestedScrollingEnabled(): Boolean = childHelper.isNestedScrollingEnabled

    override fun startNestedScroll(axes: Int): Boolean = childHelper.startNestedScroll(axes)

    override fun startNestedScroll(axes: Int, type: Int): Boolean = childHelper.startNestedScroll(axes, type)

    override fun stopNestedScroll() {
        childHelper.stopNestedScroll()
    }

    override fun stopNestedScroll(type: Int) {
        childHelper.stopNestedScroll(type)
    }

    override fun hasNestedScrollingParent(): Boolean = childHelper.hasNestedScrollingParent()

    override fun hasNestedScrollingParent(type: Int): Boolean = childHelper.hasNestedScrollingParent(type)

    override fun dispatchNestedScroll(
        dxConsumed: Int,
        dyConsumed: Int,
        dxUnconsumed: Int,
        dyUnconsumed: Int,
        offsetInWindow: IntArray?,
    ): Boolean = childHelper.dispatchNestedScroll(dxConsumed, dyConsumed, dxUnconsumed, dyUnconsumed, offsetInWindow)

    override fun dispatchNestedScroll(
        dxConsumed: Int,
        dyConsumed: Int,
        dxUnconsumed: Int,
        dyUnconsumed: Int,
        offsetInWindow: IntArray?,
        type: Int,
    ): Boolean = childHelper.dispatchNestedScroll(dxConsumed, dyConsumed, dxUnconsumed, dyUnconsumed, offsetInWindow, type)

    override fun dispatchNestedScroll(
        dxConsumed: Int,
        dyConsumed: Int,
        dxUnconsumed: Int,
        dyUnconsumed: Int,
        offsetInWindow: IntArray?,
        type: Int,
        consumed: IntArray,
    ) {
        childHelper.dispatchNestedScroll(dxConsumed, dyConsumed, dxUnconsumed, dyUnconsumed, offsetInWindow, type, consumed)
    }

    override fun dispatchNestedPreScroll(
        dx: Int,
        dy: Int,
        consumed: IntArray?,
        offsetInWindow: IntArray?,
    ): Boolean = childHelper.dispatchNestedPreScroll(dx, dy, consumed, offsetInWindow)

    override fun dispatchNestedPreScroll(
        dx: Int,
        dy: Int,
        consumed: IntArray?,
        offsetInWindow: IntArray?,
        type: Int,
    ): Boolean = childHelper.dispatchNestedPreScroll(dx, dy, consumed, offsetInWindow, type)

    override fun dispatchNestedFling(velocityX: Float, velocityY: Float, consumed: Boolean): Boolean =
        childHelper.dispatchNestedFling(velocityX, velocityY, consumed)

    override fun dispatchNestedPreFling(velocityX: Float, velocityY: Float): Boolean =
        childHelper.dispatchNestedPreFling(velocityX, velocityY)

    private fun addScreenMovement(event: MotionEvent) {
        val copy = MotionEvent.obtain(event)
        try {
            copy.setLocation(event.rawX, event.rawY)
            velocityTracker?.addMovement(copy)
        } finally {
            copy.recycle()
        }
    }

    private fun cancelWebViewTouch(event: MotionEvent) {
        if (webViewCancelled) return
        webViewCancelled = true
        val cancel = MotionEvent.obtain(event)
        try {
            cancel.action = MotionEvent.ACTION_CANCEL
            super.onTouchEvent(cancel)
        } finally {
            cancel.recycle()
        }
    }

    private fun dispatchOuterScroll(dy: Int) {
        if (dy == 0) return
        nestedConsumed[0] = 0
        nestedConsumed[1] = 0
        dispatchNestedPreScroll(0, dy, nestedConsumed, nestedOffset, ViewCompat.TYPE_TOUCH)
        val preConsumedY = nestedConsumed[1]
        val unconsumed = dy - preConsumedY
        if (unconsumed != 0) {
            nestedConsumed[0] = 0
            nestedConsumed[1] = 0
            dispatchNestedScroll(0, preConsumedY, 0, unconsumed, nestedOffset, ViewCompat.TYPE_TOUCH, nestedConsumed)
            val remaining = unconsumed - nestedConsumed[1]
            if (remaining > 0 && canScrollVertically(1)) {
                scrollBy(0, remaining)
            }
        }
    }

    private fun resetTouchState() {
        stopNestedScroll(ViewCompat.TYPE_TOUCH)
        velocityTracker?.recycle()
        velocityTracker = null
        gestureMode = GestureMode.Undecided
        webViewCancelled = false
        startedWebViewRootScroll = false
        parent?.requestDisallowInterceptTouchEvent(false)
    }

    override fun onDetachedFromWindow() {
        resetTouchState()
        super.onDetachedFromWindow()
    }

    @SuppressLint("ClickableViewAccessibility")
    override fun onTouchEvent(event: MotionEvent): Boolean {
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                velocityTracker?.recycle()
                velocityTracker = VelocityTracker.obtain()
                addScreenMovement(event)
                downRawX = event.rawX
                downRawY = event.rawY
                lastRawY = event.rawY
                webViewCancelled = false
                startedWebViewRootScroll = false
                gestureMode = if (isZoomed()) GestureMode.WebView else GestureMode.Undecided
                parent?.requestDisallowInterceptTouchEvent(true)
                startNestedScroll(ViewCompat.SCROLL_AXIS_VERTICAL, ViewCompat.TYPE_TOUCH)
                return super.onTouchEvent(event)
            }
            MotionEvent.ACTION_POINTER_DOWN -> {
                stopNestedScroll(ViewCompat.TYPE_TOUCH)
                gestureMode = GestureMode.WebView
                parent?.requestDisallowInterceptTouchEvent(true)
                return super.onTouchEvent(event)
            }
            MotionEvent.ACTION_MOVE -> {
                addScreenMovement(event)
                if (event.pointerCount >= 2 || isZoomed()) {
                    gestureMode = GestureMode.WebView
                    parent?.requestDisallowInterceptTouchEvent(true)
                    lastRawY = event.rawY
                    return super.onTouchEvent(event)
                }
                val totalDx = event.rawX - downRawX
                val totalDy = event.rawY - downRawY
                val dy = (lastRawY - event.rawY).roundToInt()
                lastRawY -= dy.toFloat()
                return when (gestureMode) {
                    GestureMode.Undecided -> {
                        if (abs(totalDx) <= touchSlop && abs(totalDy) <= touchSlop) {
                            super.onTouchEvent(event)
                        } else if (abs(totalDx) > abs(totalDy)) {
                            gestureMode = GestureMode.WebView
                            stopNestedScroll(ViewCompat.TYPE_TOUCH)
                            super.onTouchEvent(event)
                        } else {
                            val scrollDir = if (totalDy < 0f) 1 else -1
                            when (
                                resolveCanvasVerticalScrollTarget(
                                    scrollDirection = scrollDir,
                                    webCanScrollDown = canScrollVertically(1),
                                    webCanScrollUp = canScrollVertically(-1),
                                    outerCanScrollDown = outerCanScrollDown(),
                                    outerCanScrollUp = outerCanScrollUp(),
                                )
                            ) {
                                CanvasVerticalScrollTarget.WebView -> {
                                    gestureMode = GestureMode.WebView
                                    startedWebViewRootScroll = canScrollVertically(scrollDir)
                                    super.onTouchEvent(event)
                                }
                                CanvasVerticalScrollTarget.Outer -> {
                                    gestureMode = GestureMode.OuterScroll
                                    cancelWebViewTouch(event)
                                    dispatchOuterScroll(dy)
                                    true
                                }
                            }
                        }
                    }
                    GestureMode.WebView -> {
                        if (startedWebViewRootScroll && dy < 0 && !canScrollVertically(-1) && outerCanScrollUp()) {
                            cancelWebViewTouch(event)
                            gestureMode = GestureMode.OuterScroll
                            dispatchOuterScroll(dy)
                            true
                        } else {
                            super.onTouchEvent(event)
                        }
                    }
                    GestureMode.OuterScroll -> {
                        dispatchOuterScroll(dy)
                        true
                    }
                }
            }
            MotionEvent.ACTION_UP -> {
                return if (gestureMode == GestureMode.OuterScroll) {
                    addScreenMovement(event)
                    velocityTracker?.computeCurrentVelocity(1000, maxFlingVelocity.toFloat())
                    val flingVy = -(velocityTracker?.yVelocity ?: 0f)
                    if (abs(flingVy) >= minFlingVelocity) {
                        if (flingVy > 0f && !outerCanScrollDown() && canScrollVertically(1)) {
                            flingScroll(0, flingVy.roundToInt())
                        } else if (!dispatchNestedPreFling(0f, flingVy)) {
                            dispatchNestedFling(0f, flingVy, false)
                        }
                    }
                    resetTouchState()
                    true
                } else {
                    lastUsedAt = SystemClock.uptimeMillis()
                    val handled = super.onTouchEvent(event)
                    resetTouchState()
                    handled
                }
            }
            MotionEvent.ACTION_CANCEL -> {
                if (!webViewCancelled) {
                    super.onTouchEvent(event)
                }
                resetTouchState()
                return true
            }
            else -> return super.onTouchEvent(event)
        }
    }
}

/**
 * Owns one Canvas WebView for a single loaded frame. Bridge callbacks arrive on the UI thread (WebMessageListener) or
 * on a binder thread (the `@JavascriptInterface` fallback), so every inbound message and outbound script is funneled
 * through the main thread here.
 */
private class CanvasHost(
    context: Context,
    val nonce: String,
    private val expectedHost: String,
    private val allowCdn: Boolean,
    frame: LoadedCanvasFrame,
    private val bindings: State<CanvasBindings>,
    private val zoomController: CanvasZoomController? = null,
) {
    private val mainHandler = Handler(Looper.getMainLooper())
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val html = injectCanvasStartupScript(
        ensureCanvasZoomableViewport(frame.html),
        canvasStartupScript(bindings.value.strings.fileDecode),
    )
    private val headers = buildCanvasResponseHeaders(frame.csp, allowCdn)
    private var baseScale = context.resources.displayMetrics.density.takeIf { it > 0f } ?: 1f
    private var currentScale = baseScale
    private var zoomRatio = SpaceMinZoom
    private var scaledOnce = false
    @Volatile private var destroyed = false

    val webView: ZoomableCanvasWebView = createWebView(context)

    fun pushTheme() {
        send(canvasThemeMessage(nonce, bindings.value.darkTheme))
    }

    fun pushData() {
        val current = bindings.value
        send(canvasDataMessage(nonce, current.detail.dataModel, current.detail.space.revision))
    }

    fun zoomIn() {
        if (destroyed) return
        val target = (zoomRatio * SpaceZoomStep).coerceAtMost(SpaceCanvasMaxZoom)
        val factor = (target / zoomRatio).coerceIn(SpaceMinZoom, SpaceCanvasMaxZoom)
        if (factor > 1.001f) {
            runCatching { webView.zoomBy(factor) }
            currentScale = (baseScale * target)
            zoomRatio = target
            zoomController?.scale = target
        }
    }

    fun zoomOut() {
        if (destroyed) return
        val raw = zoomRatio / SpaceZoomStep
        if (raw <= 1.04f) {
            resetZoom()
            return
        }
        val factor = (raw / zoomRatio).coerceIn(0.01f, 1f)
        runCatching { webView.zoomBy(factor) }
        currentScale = (baseScale * raw)
        zoomRatio = raw
        zoomController?.scale = raw
    }

    fun resetZoom() {
        if (destroyed) return
        if (zoomRatio > 1.01f) {
            val factor = (baseScale / currentScale).coerceIn(0.01f, 1f)
            runCatching { webView.zoomBy(factor) }
            var guard = 0
            while (guard++ < 16 && runCatching { webView.zoomOut() }.getOrDefault(false)) {
                // Step back to minimum scale if zoomBy alone leaves fractional residual zoom.
            }
        }
        currentScale = baseScale
        zoomRatio = SpaceMinZoom
        zoomController?.scale = SpaceMinZoom
    }

    fun pause() {
        runCatching { webView.onPause() }
    }

    fun resume() {
        runCatching { webView.onResume() }
    }

    fun destroy() {
        if (destroyed) return
        destroyed = true
        zoomController?.detach()
        scope.cancel()
        mainHandler.removeCallbacksAndMessages(null)
        runCatching { webView.onPause() }
        runCatching { webView.stopLoading() }
        runCatching { webView.destroy() }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun createWebView(context: Context): ZoomableCanvasWebView {
        val view = ZoomableCanvasWebView(
            context = context,
            isZoomed = { zoomRatio > 1.02f },
            outerCanScrollDown = { bindings.value.outerCanScrollDown() },
            outerCanScrollUp = { bindings.value.outerCanScrollUp() },
        )
        view.layoutParams = ViewGroup.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT,
        )
        view.settings.apply {
            javaScriptEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            domStorageEnabled = false
            databaseEnabled = false
            javaScriptCanOpenWindowsAutomatically = false
            setSupportMultipleWindows(false)
            setGeolocationEnabled(false)
            setSupportZoom(true)
            builtInZoomControls = true
            displayZoomControls = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            cacheMode = WebSettings.LOAD_NO_CACHE
            blockNetworkLoads = !allowCdn
        }
        CookieManager.getInstance().setAcceptThirdPartyCookies(view, false)
        view.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
                val uri = request.url
                return when (canvasRoute(uri.scheme, uri.host, request.method, uri.path.orEmpty(), expectedHost, allowCdn)) {
                    CanvasRequestDecision.MainDocument -> mainDocumentResponse()
                    CanvasRequestDecision.AllowedCdn -> null
                    CanvasRequestDecision.Blocked -> unavailableResponse()
                }
            }

            // No navigation ever loads inside the WebView: links go through window.rei.openLink.
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean = true

            override fun onScaleChanged(view: WebView, oldScale: Float, newScale: Float) {
                if (destroyed) return
                if (!scaledOnce && oldScale > 0f && oldScale < baseScale) baseScale = oldScale
                scaledOnce = true
                if (newScale > 0f && newScale < baseScale) baseScale = newScale
                currentScale = newScale
                zoomRatio = canvasZoomRatio(newScale, baseScale)
                zoomController?.scale = zoomRatio
            }

            // Without returning true the whole app is killed when the renderer dies. Returning true keeps it alive.
            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                if (!destroyed) mainHandler.post { if (!destroyed) bindings.value.onRenderGone() }
                return true
            }

            override fun onPageFinished(view: WebView, url: String?) {
                if (!destroyed) {
                    pushTheme()
                    pushData()
                }
            }
        }
        attachBridge(view)
        view.loadUrl("https://$expectedHost/index.html")
        return view
    }

    private fun mainDocumentResponse(): WebResourceResponse =
        WebResourceResponse(
            CanvasDocumentMimeType,
            "utf-8",
            200,
            "OK",
            headers,
            ByteArrayInputStream(html.toByteArray(Charsets.UTF_8)),
        )

    /**
     * Prefers an origin-scoped WebMessageListener; only WebView builds without it get the verified
     * `@JavascriptInterface` fallback, whose messages still have to pass the per-frame nonce check.
     */
    private fun attachBridge(target: WebView) {
        val listener = object : WebViewCompat.WebMessageListener {
            override fun onPostMessage(
                view: WebView,
                message: WebMessageCompat,
                sourceOrigin: Uri,
                isMainFrame: Boolean,
                replyProxy: JavaScriptReplyProxy,
            ) {
                if (!isMainFrame || !isCanvasOrigin(sourceOrigin)) return
                // getData() throws unless the message was posted as a string; a page that posts an ArrayBuffer is ignored.
                if (message.type != WebMessageCompat.TYPE_STRING) return
                handleRawMessage(message.data)
            }
        }
        val attached = runCatching {
            if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return@runCatching false
            WebViewCompat.addWebMessageListener(target, CanvasBridgeObject, setOf("https://$expectedHost"), listener)
            true
        }.getOrDefault(false)
        if (!attached) {
            target.addJavascriptInterface(CanvasJsBridge { raw -> handleRawMessage(raw) }, CanvasBridgeObject)
        }
    }

    private fun isCanvasOrigin(origin: Uri): Boolean =
        origin.scheme?.lowercase(Locale.ROOT) == "https" &&
            origin.host?.lowercase(Locale.ROOT) == expectedHost.lowercase(Locale.ROOT) &&
            (origin.port == -1 || origin.port == 443)

    private fun handleRawMessage(raw: String?) {
        if (destroyed) return
        if (Looper.myLooper() == Looper.getMainLooper()) {
            processMessage(raw)
        } else {
            mainHandler.post { processMessage(raw) }
        }
    }

    private fun processMessage(raw: String?) {
        if (destroyed) return
        val current = bindings.value
        when (val message = parseCanvasBridgeMessage(raw, nonce)) {
            null -> Unit
            CanvasBridgeMessage.Ready -> {
                pushTheme()
                pushData()
            }
            is CanvasBridgeMessage.Resize -> current.onResize(canvasFrameHeight(message.height))
            is CanvasBridgeMessage.Error -> current.onRuntimeError(message.message)
            is CanvasBridgeMessage.OpenLink -> openLink(message.url, current)
            is CanvasBridgeMessage.File -> handleFile(message, current)
            is CanvasBridgeMessage.Mutate -> handleMutate(message, current)
            is CanvasBridgeMessage.Action -> handleAction(message, current)
        }
    }

    private fun openLink(raw: String, current: CanvasBindings) {
        val url = raw.trim()
        if (url.isEmpty()) return
        when (val reference = parseReference(url)) {
            is Reference.File -> current.onOpenFile(reference.id, reference.version.ifEmpty { null })
            is Reference.Space -> current.onOpenSpace(reference.id)
            is Reference.Page -> current.onOpenPage(reference.id, reference.fragment.ifEmpty { null })
            null -> parseCanvasExternalUrl(url)?.let(current.onOpenExternal)
        }
    }

    private fun handleFile(message: CanvasBridgeMessage.File, current: CanvasBindings) {
        val ref = parseCanvasFileRef(message.ref)
        if (ref == null) {
            send(canvasReplyMessage(nonce, message.callId, ok = false, error = current.strings.invalidFile))
            return
        }
        scope.launch {
            try {
                val file = fetchCanvasFile(current.api, ref, current.offline, current.offlineStore, current.driveCache)
                val script = withContext(Dispatchers.Default) {
                    val encoded = Base64.encodeToString(file.bytes, Base64.NO_WRAP)
                    "window.__reiDeliverFile && window.__reiDeliverFile(${jsString(nonce)}, ${jsString(message.callId)}, " +
                        "${jsString(encoded)}, ${jsString(file.mediaType)})"
                }
                evaluate(script)
            } catch (cancel: CancellationException) {
                throw cancel
            } catch (_: ReiFileTooLargeException) {
                send(canvasReplyMessage(nonce, message.callId, ok = false, error = current.strings.fileTooLarge))
            } catch (failure: Exception) {
                send(
                    canvasReplyMessage(
                        nonce,
                        message.callId,
                        ok = false,
                        error = failure.canvasErrorText(current.context, current.strings.fileFailed),
                    ),
                )
            }
        }
    }

    private fun handleMutate(message: CanvasBridgeMessage.Mutate, current: CanvasBindings) {
        val kind = SpaceDataOpKind.entries.firstOrNull { it.wire == message.op }
        if (kind == null || !message.path.startsWith("/")) {
            send(canvasReplyMessage(nonce, message.callId, ok = false, error = current.strings.invalidMutate))
            return
        }
        if (current.offline) {
            send(canvasReplyMessage(nonce, message.callId, ok = false, error = current.strings.offlineReadOnly))
            return
        }
        if (current.detail.space.status == SpaceStatus.Archived) {
            send(canvasReplyMessage(nonce, message.callId, ok = false, error = current.strings.archivedReadOnly))
            return
        }
        val op = SpaceDataOp(kind, message.path, message.value, message.clearPath)
        scope.launch {
            try {
                val result = current.onMutate(op)
                send(canvasReplyMessage(nonce, message.callId, ok = true, result = canvasMutationReplyResult(result)))
            } catch (cancel: CancellationException) {
                throw cancel
            } catch (failure: Exception) {
                send(
                    canvasReplyMessage(
                        nonce,
                        message.callId,
                        ok = false,
                        error = failure.canvasErrorText(current.context, current.strings.mutateFailed),
                    ),
                )
            }
        }
    }

    private fun handleAction(message: CanvasBridgeMessage.Action, current: CanvasBindings) {
        val name = message.name.trim()
        if (name.isEmpty()) {
            send(canvasReplyMessage(nonce, message.callId, ok = false, error = current.strings.actionName))
            return
        }
        if (current.offline) {
            send(canvasReplyMessage(nonce, message.callId, ok = false, error = current.strings.offlineReadOnly))
            return
        }
        if (current.detail.space.status == SpaceStatus.Archived) {
            send(canvasReplyMessage(nonce, message.callId, ok = false, error = current.strings.archivedReadOnly))
            return
        }
        if (!canvasActionAllowed(SystemClock.uptimeMillis(), webView.lastUsedAt, webView.isUsedOtherwise())) {
            send(canvasReplyMessage(nonce, message.callId, ok = false, error = current.strings.actionTouch))
            return
        }
        webView.spendUse()
        val action = canvasActionPayload(name, message.context)
        scope.launch {
            try {
                val result = current.onAction(action)
                send(canvasReplyMessage(nonce, message.callId, ok = true, result = result))
            } catch (cancel: CancellationException) {
                throw cancel
            } catch (failure: Exception) {
                send(
                    canvasReplyMessage(
                        nonce,
                        message.callId,
                        ok = false,
                        error = failure.canvasErrorText(current.context, current.strings.actionFailed),
                    ),
                )
            }
        }
    }

    private fun send(message: JsonObject) {
        evaluate("window.__reiDeliver && window.__reiDeliver(${jsLiteral(message)})")
    }

    private fun evaluate(script: String) {
        if (destroyed) return
        if (Looper.myLooper() != Looper.getMainLooper()) {
            mainHandler.post { if (!destroyed) evaluate(script) }
            return
        }
        runCatching { webView.evaluateJavascript(script, null) }
    }
}

private suspend fun fetchCanvasFile(
    api: ReiApi,
    ref: CanvasFileRef,
    offline: Boolean,
    offlineStore: OfflineReadCache?,
    driveCache: DriveCache?,
): DownloadedFile {
    val cachedMeta = withContext(Dispatchers.IO) { offlineStore?.libraryFile(ref.fileId) }
    val versionId = ref.versionId
        ?: cachedMeta?.latestVersionId?.takeIf { it.isNotBlank() }
        ?: if (!offline) currentLibraryVersion(api, ref.fileId) else throw IOException("File not available offline.")
    if (driveCache != null) {
        val localFile = withContext(Dispatchers.IO) {
            driveCache.fileFor(ref.fileId, versionId).takeIf { it.isFile }
        }
        if (localFile != null) {
            if (localFile.length() > CanvasFileLimitBytes) throw ReiFileTooLargeException(CanvasFileLimitBytes)
            val bytes = withContext(Dispatchers.IO) {
                driveCache.touch(localFile)
                localFile.readBytes()
            }
            val mediaType = cachedMeta?.mimeType?.takeIf { it.isNotBlank() } ?: "application/octet-stream"
            return DownloadedFile(bytes, mediaType)
        }
    }
    if (offline) throw IOException("File not available offline.")
    return api.fetchFileBytes(ref.fileId, versionId, thumbnail = true, maxBytes = CanvasFileLimitBytes)
}

/** Resolves the current version of a Library file, since the content endpoint takes a version id. */
private suspend fun currentLibraryVersion(api: ReiApi, fileId: String): String {
    val body = api.request("GET", listOf("api", "files", fileId))
    val current = (body["file"] as? JsonObject)?.get("current") as? JsonObject
    val version = (current?.get("versionId") as? JsonPrimitive)?.takeIf { it.isString }?.content
    return version?.takeIf { it.isNotBlank() } ?: throw IOException("Library file has no current version.")
}
