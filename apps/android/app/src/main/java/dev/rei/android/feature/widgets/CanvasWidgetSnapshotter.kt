package dev.rei.android.feature.widgets

import android.annotation.SuppressLint
import android.appwidget.AppWidgetManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Canvas
import android.net.Uri
import android.os.Build
import android.util.SizeF
import android.view.View
import android.webkit.CookieManager
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.core.content.FileProvider
import androidx.webkit.WebViewCompat
import dev.rei.android.data.SpaceDetail
import dev.rei.android.data.SpaceViewKind
import dev.rei.android.feature.spaces.CanvasRequestDecision
import dev.rei.android.feature.spaces.buildCanvasResponseHeaders
import dev.rei.android.feature.spaces.canvasHost
import dev.rei.android.feature.spaces.canvasRoute
import dev.rei.android.feature.spaces.canvasThemeTokens
import dev.rei.android.feature.spaces.newCanvasNonce
import java.io.ByteArrayInputStream
import java.io.File
import java.io.FileOutputStream
import java.security.MessageDigest
import java.util.concurrent.ConcurrentHashMap
import kotlin.math.min
import kotlin.math.roundToInt
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonElement

private const val SnapshotCacheDir = "widget_canvas_snapshots"
private const val CardChromeHorizontalDp = 20f
private const val CardChromeVerticalDp = 72f
private const val MinViewportWidthDp = 120
private const val MaxViewportWidthDp = 720
private const val MinViewportHeightDp = 80
private const val MaxViewportHeightDp = 960
private const val MaxSnapshotWidthPx = 900
private const val MaxSnapshotHeightPx = 1800
private const val MaxCachedViewportsPerSpaceTheme = 4
private const val CardLightColor = 0xFFFFFEFC.toInt()
private const val CardDarkColor = 0xFF302C29.toInt()
private const val LocalRenderTimeoutMs = 4_000L
private const val CdnRenderTimeoutMs = 6_000L
private const val SystemUiPackage = "com.android.systemui"

private val HeadTagRegex = Regex("<head\\b[^>]*>", RegexOption.IGNORE_CASE)
private val HtmlTagRegex = Regex("<html\\b[^>]*>", RegexOption.IGNORE_CASE)
private val HtmlSchemeAttrRegex = Regex("\\bdata-scheme\\s*=\\s*[\"'][^\"']*[\"']", RegexOption.IGNORE_CASE)
private val ViewportSuffixRegex = Regex("_(\\d+)x(\\d+)_[0-9a-f]{16}\\.png$")
private const val MaxFallbackAspectMismatch = 1.35f

/** Quantized CSS dp viewport matching the body area inside a placed `PinnedSpaceWidget`. */
data class CanvasViewportDp(
    val widthDp: Int,
    val heightDp: Int,
) {
    val key: String get() = "${widthDp}x${heightDp}"
}

/** Disk-backed high-resolution Canvas snapshot exposed to the launcher via `FileProvider`. */
data class CachedCanvasSnapshot(
    val file: File,
    val uri: Uri,
    val isExactMatch: Boolean,
)

private val UnsafeFilenameRegex = Regex("[^A-Za-z0-9_-]")

/**
 * Pure JVM helper: computes the CSS viewport inside the widget card (subtracting card padding, header,
 * spacer, and footer) and quantizes both dimensions to the nearest 8dp so tiny launcher rounding
 * differences reuse the same crisp snapshot without leaving dead side bands.
 */
fun canvasBodyViewportDp(widgetWidthDp: Float, widgetHeightDp: Float): CanvasViewportDp {
    val rawW = (widgetWidthDp - CardChromeHorizontalDp).coerceIn(MinViewportWidthDp.toFloat(), MaxViewportWidthDp.toFloat())
    val rawH = (widgetHeightDp - CardChromeVerticalDp).coerceIn(MinViewportHeightDp.toFloat(), MaxViewportHeightDp.toFloat())
    val quantizedW = ((rawW / 8f).roundToInt() * 8).coerceIn(MinViewportWidthDp, MaxViewportWidthDp)
    val quantizedH = ((rawH / 8f).roundToInt() * 8).coerceIn(MinViewportHeightDp, MaxViewportHeightDp)
    return CanvasViewportDp(quantizedW, quantizedH)
}

/**
 * Pure JVM helper: selects the best aspect-compatible cached snapshot filename for [viewport] when an
 * exact match is still rendering, so a wide landscape strip is never stretched into a tall portrait card.
 */
internal fun selectAspectCompatibleSnapshotName(
    candidates: List<Pair<String, Long>>,
    viewport: CanvasViewportDp,
): String? {
    val targetAspect = viewport.widthDp.toFloat() / viewport.heightDp.toFloat()
    return candidates
        .mapNotNull { (name, modified) ->
            val match = ViewportSuffixRegex.find(name) ?: return@mapNotNull null
            val w = match.groupValues[1].toFloatOrNull() ?: return@mapNotNull null
            val h = match.groupValues[2].toFloatOrNull() ?: return@mapNotNull null
            if (w <= 0f || h <= 0f) return@mapNotNull null
            val aspect = w / h
            val mismatch = maxOf(aspect / targetAspect, targetAspect / aspect)
            if (mismatch > MaxFallbackAspectMismatch) return@mapNotNull null
            Triple(name, mismatch, modified)
        }
        .minWithOrNull(compareBy<Triple<String, Float, Long>> { it.second }.thenByDescending { it.third })
        ?.first
}

/** Reads the placed widget's real dimensions from `AppWidgetManager` options. */
fun resolveWidgetCanvasViewport(context: Context, appWidgetId: Int): CanvasViewportDp {
    if (appWidgetId < 0) return canvasBodyViewportDp(340f, 220f)
    val options = runCatching { AppWidgetManager.getInstance(context).getAppWidgetOptions(appWidgetId) }.getOrNull()
        ?: return canvasBodyViewportDp(340f, 220f)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        val sizes = runCatching {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                options.getParcelableArrayList(AppWidgetManager.OPTION_APPWIDGET_SIZES, SizeF::class.java)
            } else {
                @Suppress("DEPRECATION")
                options.getParcelableArrayList<SizeF>(AppWidgetManager.OPTION_APPWIDGET_SIZES)
            }
        }.getOrNull()
        val first = sizes?.firstOrNull { it.width > 0f && it.height > 0f }
        if (first != null) return canvasBodyViewportDp(first.width, first.height)
    }
    val minW = options.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH, 0)
    val maxH = options.getInt(AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT, 0)
    return if (minW > 0 && maxH > 0) {
        canvasBodyViewportDp(minW.toFloat(), maxH.toFloat())
    } else {
        canvasBodyViewportDp(340f, 220f)
    }
}

/** Pure JVM helper: stable 16-hex-char fingerprint for a Canvas Space snapshot. */
fun canvasSnapshotFingerprint(detail: SpaceDetail): String {
    val digest = MessageDigest.getInstance("SHA-256")
    val parts = listOf(
        detail.canvasHtml.orEmpty(),
        detail.dataModel.toString(),
        detail.space.revision.toString(),
        detail.space.canvasAllowCdn.toString(),
    )
    parts.forEachIndexed { idx, value ->
        if (idx > 0) digest.update(0)
        digest.update(value.toByteArray(Charsets.UTF_8))
    }
    return digest.digest().take(8).joinToString("") { "%02x".format(it.toInt() and 0xFF) }
}

private fun safeJsonForScript(value: JsonElement): String =
    value.toString()
        .replace("<", "\\u003c")
        .replace("\u2028", "\\u2028")
        .replace("\u2029", "\\u2029")

/**
 * Pure JVM helper: wraps a Canvas Space's raw HTML with Engawa theme tokens, viewport metadata, and a read-only
 * `window.rei` bridge pre-populated with [detail]'s `dataModel` and `revision` (matching `renderCanvasPreviewDocument`).
 */
fun buildCanvasWidgetSnapshotHtml(detail: SpaceDetail, darkTheme: Boolean): String {
    val scheme = if (darkTheme) "dark" else "light"
    val tokens = canvasThemeTokens(darkTheme)
    val tokenCss = buildString {
        append(":root, :root[data-scheme=\"")
        append(scheme)
        append("\"] { ")
        tokens.forEach { (k, v) -> append(k).append(':').append(v).append(';') }
        append("--bg:var(--background);--bg-elevated:var(--card);--surface:var(--card);")
        append("--fg:var(--foreground);--fg-muted:var(--muted-foreground);")
        append("--accent-fg:var(--accent-foreground);--danger:var(--destructive);")
        append("color-scheme:").append(scheme).append("; }")
    }
    val baseCss = "html,body{margin:0;padding:0;background:var(--card);color:var(--foreground);" +
        "font-family:system-ui,-apple-system,sans-serif;overflow:hidden;}" +
        "::-webkit-scrollbar{display:none;}"
    val dataJson = safeJsonForScript(detail.dataModel)
    val revision = detail.space.revision
    val bridgeScript = """
<script>(function(){
  var state={data:$dataJson,revision:$revision};
  var theme={scheme:"$scheme",tokens:{}};
  function clone(v){try{return structuredClone(v);}catch(_){return JSON.parse(JSON.stringify(v===undefined?null:v));}}
  window.rei={
    getData:function(){return Promise.resolve(clone(state.data));},
    getRevision:function(){return state.revision;},
    onData:function(cb){if(typeof cb==="function"){try{cb(clone(state.data),state.revision);}catch(_){}}return function(){};},
    mutate:function(){return Promise.reject(new Error("Widget preview is read-only."));},
    action:function(){return Promise.reject(new Error("Widget preview is read-only."));},
    openLink:function(){},
    getFileUrl:function(){return Promise.reject(new Error("Library files unavailable in widget preview."));},
    getTheme:function(){return clone(theme);},
    onTheme:function(cb){if(typeof cb==="function"){try{cb(clone(theme));}catch(_){}}return function(){};}
  };
})();</script>
""".trimIndent()

    val headHtml = listOf(
        "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1.0\">",
        "<meta name=\"referrer\" content=\"no-referrer\">",
        "<style id=\"rei-theme-tokens\">$tokenCss\n$baseCss</style>",
        bridgeScript,
    ).joinToString("\n")

    val raw = detail.canvasHtml.orEmpty().trim()
    val hasHead = HeadTagRegex.containsMatchIn(raw)
    val hasHtml = HtmlTagRegex.containsMatchIn(raw)
    return when {
        hasHead -> {
            val withScheme = if (hasHtml) injectHtmlScheme(raw, scheme) else raw
            val match = HeadTagRegex.find(withScheme)
            if (match != null) withScheme.replaceRange(match.range, "${match.value}\n$headHtml\n") else withScheme
        }
        hasHtml -> {
            val withScheme = injectHtmlScheme(raw, scheme)
            val match = HtmlTagRegex.find(withScheme)
            if (match != null) withScheme.replaceRange(match.range, "${match.value}\n<head>$headHtml</head>") else withScheme
        }
        else -> {
            val safeTitle = detail.space.title
                .replace("&", "&amp;")
                .replace("<", "&lt;")
                .replace(">", "&gt;")
            "<!doctype html><html data-scheme=\"$scheme\"><head><meta charset=\"utf-8\"><title>$safeTitle</title>$headHtml</head><body>$raw</body></html>"
        }
    }
}

private fun injectHtmlScheme(html: String, scheme: String): String {
    val match = HtmlTagRegex.find(html) ?: return html
    val tag = match.value
    val updated = if (HtmlSchemeAttrRegex.containsMatchIn(tag)) {
        HtmlSchemeAttrRegex.replaceFirst(tag, "data-scheme=\"$scheme\"")
    } else {
        tag.dropLast(1) + " data-scheme=\"$scheme\">"
    }
    return html.replaceRange(match.range, updated)
}

fun isSystemDarkTheme(context: Context): Boolean {
    val mask = context.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK
    return mask == Configuration.UI_MODE_NIGHT_YES
}

/**
 * Renders Tier 2 Canvas Spaces inside a hardened, isolated offscreen `WebView` at the widget's exact CSS viewport
 * and native DPI (up to `900×1800` `ARGB_8888` PNG), exposing cached files to home launchers via `FileProvider` so
 * Binder IPC never forces low-res `RGB_565` downscaling or letterboxing.
 */
object CanvasWidgetSnapshotter {
    private val renderMutex = Mutex()
    private val inFlightKeys = ConcurrentHashMap.newKeySet<String>()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    private fun cacheDir(context: Context): File =
        File(context.applicationContext.cacheDir, SnapshotCacheDir)

    private fun safeId(spaceId: String): String =
        spaceId.replace(UnsafeFilenameRegex, "_").take(80).ifBlank { "space" }

    private fun schemeName(darkTheme: Boolean): String = if (darkTheme) "dark" else "light"

    private fun authority(context: Context): String = "${context.packageName}.widgetfiles"

    private fun snapshotFile(
        context: Context,
        spaceId: String,
        darkTheme: Boolean,
        viewport: CanvasViewportDp,
        fingerprint: String,
    ): File = File(cacheDir(context), "${safeId(spaceId)}_${schemeName(darkTheme)}_${viewport.key}_${fingerprint}.png")

    fun hasCachedSnapshot(
        context: Context,
        spaceId: String,
        darkTheme: Boolean,
        viewport: CanvasViewportDp,
        fingerprint: String,
    ): Boolean = snapshotFile(context, spaceId, darkTheme, viewport, fingerprint).let { it.isFile && it.length() > 0L }

    /**
     * Returns the exact cached snapshot for `(spaceId, theme, viewport, expectedFingerprint)` if available,
     * falling back to the most recent cached snapshot for `(spaceId, theme)` so resizing never flashes blank.
     * Grants temporary read-only `FileProvider` permission to installed home launchers and SystemUI.
     */
    fun loadCachedSnapshot(
        context: Context,
        spaceId: String,
        darkTheme: Boolean,
        viewport: CanvasViewportDp,
        expectedFingerprint: String?,
    ): CachedCanvasSnapshot? {
        val dir = cacheDir(context)
        if (!dir.isDirectory) return null

        val exactFile = expectedFingerprint?.let { snapshotFile(context, spaceId, darkTheme, viewport, it) }
            ?.takeIf { it.isFile && it.length() > 0L }
        val file = exactFile ?: run {
            val prefix = "${safeId(spaceId)}_${schemeName(darkTheme)}_"
            val candidates = dir.listFiles { f ->
                f.isFile && f.name.startsWith(prefix) && f.name.endsWith(".png") && f.length() > 0L
            }.orEmpty()
            val chosenName = selectAspectCompatibleSnapshotName(
                candidates = candidates.map { it.name to it.lastModified() },
                viewport = viewport,
            )
            chosenName?.let { name -> candidates.firstOrNull { it.name == name } }
        } ?: return null

        val app = context.applicationContext
        val uri = runCatching { FileProvider.getUriForFile(app, authority(app), file) }.getOrNull() ?: return null
        grantLauncherReadPermission(app, uri)
        return CachedCanvasSnapshot(file = file, uri = uri, isExactMatch = exactFile != null)
    }

    private fun grantLauncherReadPermission(context: Context, uri: Uri) {
        val packages = LinkedHashSet<String>()
        packages += SystemUiPackage
        runCatching {
            val homeIntent = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME)
            val pm = context.packageManager
            pm.resolveActivity(homeIntent, PackageManager.MATCH_DEFAULT_ONLY)
                ?.activityInfo?.packageName
                ?.let(packages::add)
            pm.queryIntentActivities(homeIntent, 0)
                .mapNotNull { it.activityInfo?.packageName }
                .forEach(packages::add)
        }
        for (pkg in packages) {
            runCatching { context.grantUriPermission(pkg, uri, Intent.FLAG_GRANT_READ_URI_PERMISSION) }
        }
    }

    fun clearCache(context: Context) {
        val dir = cacheDir(context)
        if (!dir.isDirectory) return
        runCatching { dir.listFiles()?.forEach { it.delete() } }
    }

    /**
     * Schedules an asynchronous background render of [detail] at [viewport] (deduplicated per
     * `(spaceId, viewport, fingerprint)`), refreshing placed `PinnedSpaceWidget`s once finished.
     */
    fun ensureRenderedAsync(context: Context, detail: SpaceDetail, viewport: CanvasViewportDp) {
        if (detail.space.viewKind != SpaceViewKind.Canvas || detail.canvasHtml.isNullOrBlank()) return
        val app = context.applicationContext
        val fp = canvasSnapshotFingerprint(detail)
        val dedupeKey = "${detail.space.id}:${viewport.key}:$fp"
        if (!inFlightKeys.add(dedupeKey)) return
        scope.launch {
            try {
                val rendered = renderAndCache(app, detail, viewport, renderBothThemes = true)
                if (rendered) WidgetUpdater.refreshSpacesAsync(app)
            } finally {
                inFlightKeys.remove(dedupeKey)
            }
        }
    }

    /**
     * Renders [detail] in an isolated offscreen `WebView` at [viewport] and caches crisp PNG snapshots
     * for the active theme (and optionally the opposite theme). Returns true if any new snapshot was written.
     */
    suspend fun renderAndCache(
        context: Context,
        detail: SpaceDetail,
        viewport: CanvasViewportDp,
        renderBothThemes: Boolean = true,
    ): Boolean {
        if (detail.space.viewKind != SpaceViewKind.Canvas || detail.canvasHtml.isNullOrBlank()) return false
        val app = context.applicationContext
        val webViewAvailable = runCatching { WebViewCompat.getCurrentWebViewPackage(app) != null }.getOrDefault(false)
        if (!webViewAvailable) return false

        val fingerprint = canvasSnapshotFingerprint(detail)
        val activeDark = isSystemDarkTheme(app)
        val themes = if (renderBothThemes) listOf(activeDark, !activeDark) else listOf(activeDark)
        var wroteAny = false

        renderMutex.withLock {
            for (dark in themes) {
                if (hasCachedSnapshot(app, detail.space.id, dark, viewport, fingerprint)) continue
                val bitmap = renderSingleTheme(app, detail, viewport, dark)
                if (bitmap != null) {
                    val saved = withContext(Dispatchers.IO) {
                        writeSnapshotPng(app, detail.space.id, dark, viewport, fingerprint, bitmap)
                    }
                    bitmap.recycle()
                    if (saved) wroteAny = true
                }
            }
        }
        return wroteAny
    }

    private fun writeSnapshotPng(
        context: Context,
        spaceId: String,
        darkTheme: Boolean,
        viewport: CanvasViewportDp,
        fingerprint: String,
        bitmap: Bitmap,
    ): Boolean = runCatching {
        val dir = cacheDir(context)
        if (!dir.exists()) dir.mkdirs()
        val target = snapshotFile(context, spaceId, darkTheme, viewport, fingerprint)
        val tmp = File(dir, "${target.name}.tmp")
        FileOutputStream(tmp).use { out ->
            check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, out)) { "PNG compress failed" }
            out.flush()
        }
        if (target.exists()) target.delete()
        if (!tmp.renameTo(target)) {
            tmp.copyTo(target, overwrite = true)
            tmp.delete()
        }

        // Remove older fingerprints for the same viewport.
        val sameViewportPrefix = "${safeId(spaceId)}_${schemeName(darkTheme)}_${viewport.key}_"
        dir.listFiles { f ->
            f.isFile && f.name.startsWith(sameViewportPrefix) && f.name.endsWith(".png") && f.name != target.name
        }?.forEach { it.delete() }

        // Keep at most the 4 most recent viewports per (spaceId, scheme).
        val spaceThemePrefix = "${safeId(spaceId)}_${schemeName(darkTheme)}_"
        val siblings = dir.listFiles { f ->
            f.isFile && f.name.startsWith(spaceThemePrefix) && f.name.endsWith(".png")
        }.orEmpty().sortedByDescending { it.lastModified() }
        siblings.drop(MaxCachedViewportsPerSpaceTheme).forEach { it.delete() }
        true
    }.getOrDefault(false)

    @SuppressLint("SetJavaScriptEnabled")
    private suspend fun renderSingleTheme(
        context: Context,
        detail: SpaceDetail,
        viewport: CanvasViewportDp,
        darkTheme: Boolean,
    ): Bitmap? {
        val allowCdn = detail.space.canvasAllowCdn
        val timeoutMs = if (allowCdn) CdnRenderTimeoutMs else LocalRenderTimeoutMs
        val nonce = newCanvasNonce()
        val expectedHost = canvasHost(nonce)
        val html = buildCanvasWidgetSnapshotHtml(detail, darkTheme)
        val headers = buildCanvasResponseHeaders(serverCsp = null, allowCdn = allowCdn)
        val htmlBytes = html.toByteArray(Charsets.UTF_8)

        return withContext(Dispatchers.Main) {
            withTimeoutOrNull(timeoutMs) {
                var webView: WebView? = null
                try {
                    val density = context.resources.displayMetrics.density.coerceIn(1f, 3f)
                    val widthPx = (viewport.widthDp * density).roundToInt().coerceAtLeast(1)
                    val heightPx = (viewport.heightDp * density).roundToInt().coerceAtLeast(1)
                    val loaded = CompletableDeferred<Boolean>()

                    val view = WebView(context).also { wv ->
                        webView = wv
                        wv.setLayerType(View.LAYER_TYPE_SOFTWARE, null)
                        wv.setBackgroundColor(if (darkTheme) CardDarkColor else CardLightColor)
                        wv.settings.apply {
                            javaScriptEnabled = true
                            allowFileAccess = false
                            allowContentAccess = false
                            domStorageEnabled = false
                            @Suppress("DEPRECATION")
                            databaseEnabled = false
                            javaScriptCanOpenWindowsAutomatically = false
                            setSupportMultipleWindows(false)
                            setGeolocationEnabled(false)
                            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                            cacheMode = WebSettings.LOAD_NO_CACHE
                            blockNetworkLoads = !allowCdn
                            useWideViewPort = true
                            loadWithOverviewMode = true
                            textZoom = 100
                        }
                        CookieManager.getInstance().setAcceptThirdPartyCookies(wv, false)
                        wv.webViewClient = object : WebViewClient() {
                            override fun shouldInterceptRequest(
                                view: WebView,
                                request: WebResourceRequest,
                            ): WebResourceResponse? {
                                val uri = request.url
                                return when (
                                    canvasRoute(
                                        uri.scheme,
                                        uri.host,
                                        request.method,
                                        uri.path.orEmpty(),
                                        expectedHost,
                                        allowCdn,
                                    )
                                ) {
                                    CanvasRequestDecision.MainDocument -> WebResourceResponse(
                                        "text/html",
                                        "utf-8",
                                        200,
                                        "OK",
                                        headers,
                                        ByteArrayInputStream(htmlBytes),
                                    )
                                    CanvasRequestDecision.AllowedCdn -> null
                                    CanvasRequestDecision.Blocked -> WebResourceResponse(
                                        "text/plain",
                                        "utf-8",
                                        404,
                                        "Unavailable",
                                        emptyMap(),
                                        null,
                                    )
                                }
                            }

                            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean = true

                            override fun onPageFinished(view: WebView, url: String?) {
                                loaded.complete(true)
                            }

                            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                                loaded.complete(false)
                                return true
                            }
                        }
                        wv.measure(
                            View.MeasureSpec.makeMeasureSpec(widthPx, View.MeasureSpec.EXACTLY),
                            View.MeasureSpec.makeMeasureSpec(heightPx, View.MeasureSpec.EXACTLY),
                        )
                        wv.layout(0, 0, widthPx, heightPx)
                        wv.loadUrl("https://$expectedHost/index.html")
                    }

                    val ok = loaded.await()
                    if (!ok) return@withTimeoutOrNull null

                    // Wait for two animation frames (plus a short settle) so JS DOM and <canvas> draws complete.
                    val painted = CompletableDeferred<Unit>()
                    runCatching {
                        view.evaluateJavascript(
                            "(function(){requestAnimationFrame(function(){requestAnimationFrame(function(){void 0;});});return 'ok';})()",
                        ) {
                            painted.complete(Unit)
                        }
                    }.onFailure {
                        painted.complete(Unit)
                    }
                    withTimeoutOrNull(500L) { painted.await() }
                    delay(250L)

                    val raw = Bitmap.createBitmap(widthPx, heightPx, Bitmap.Config.ARGB_8888)
                    val canvas = Canvas(raw)
                    canvas.drawColor(if (darkTheme) CardDarkColor else CardLightColor)
                    view.draw(canvas)

                    // Keep native DPI resolution whenever within the crisp max bounds.
                    if (raw.width <= MaxSnapshotWidthPx && raw.height <= MaxSnapshotHeightPx) {
                        raw
                    } else {
                        val scale = min(
                            MaxSnapshotWidthPx.toFloat() / raw.width.toFloat(),
                            MaxSnapshotHeightPx.toFloat() / raw.height.toFloat(),
                        )
                        val targetW = (raw.width * scale).roundToInt().coerceAtLeast(1)
                        val targetH = (raw.height * scale).roundToInt().coerceAtLeast(1)
                        val scaled = Bitmap.createScaledBitmap(raw, targetW, targetH, true)
                        if (scaled !== raw) raw.recycle()
                        scaled
                    }
                } catch (cancel: CancellationException) {
                    throw cancel
                } catch (_: Throwable) {
                    null
                } finally {
                    webView?.let { wv ->
                        runCatching { wv.stopLoading() }
                        runCatching { wv.destroy() }
                    }
                }
            }
        }
    }
}
