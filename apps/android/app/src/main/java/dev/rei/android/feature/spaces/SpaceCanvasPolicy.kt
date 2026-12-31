package dev.rei.android.feature.spaces

import dev.rei.android.data.SpaceStatus
import java.security.SecureRandom
import java.util.Locale
import kotlin.math.ceil
import kotlinx.serialization.json.Json
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.put

// Pure policy for Tier 2 Sandboxed Canvas Spaces (ADR 0027). Everything here runs on the JVM without Android, so the
// rules that keep a Canvas away from the network, navigation, and host calls are covered by SpaceCanvasPolicyTest.

/** What a WebView request is allowed to do. Only [MainDocument] is answered from memory, [AllowedCdn] passes through to the network, and [Blocked] gets a 404. */
enum class CanvasRequestDecision { MainDocument, AllowedCdn, Blocked }

/** Curated CDN origins, in the order the server's Content-Security-Policy lists them. */
private val CanvasCdnOrigins = listOf(
    "https://cdn.jsdelivr.net",
    "https://unpkg.com",
    "https://esm.sh",
    "https://cdnjs.cloudflare.com",
)

/** The exact hosts of [CanvasCdnOrigins]; subdomains are never allowed. */
val CanvasCdnHosts: Set<String> = CanvasCdnOrigins.mapTo(LinkedHashSet()) { it.removePrefix("https://") }

private const val CanvasMainDocumentPath = "/index.html"
internal const val CanvasBridgeObject = "ReiCanvasHost"

/** Directives a top-level WebView has no use for, or that only make sense in an HTTP header on an iframe. */
private val CanvasStrippedCspDirectives = setOf("frame-ancestors", "report-uri", "report-to")

/** The synthetic opaque-equivalent origin every Canvas frame is loaded from. It never resolves and never leaves the WebView. */
fun canvasHost(nonce: String): String = "rei-canvas-$nonce.invalid"

/** A fresh URL-safe nonce (36 lowercase hex characters, 144 bits of entropy); the server accepts 8–120 characters of `[A-Za-z0-9_-]`. */
fun newCanvasNonce(): String {
    val bytes = ByteArray(18)
    secureCanvasRandom.nextBytes(bytes)
    return buildString(bytes.size * 2) {
        for (byte in bytes) {
            val value = byte.toInt() and 0xFF
            append(CanvasHexDigits[value ushr 4]).append(CanvasHexDigits[value and 0x0F])
        }
    }
}

private val secureCanvasRandom by lazy { SecureRandom() }
private const val CanvasHexDigits = "0123456789abcdef"

/** Stable content identity for caching a wrapped Canvas frame document across retries and restarts. */
fun canvasContentKey(canvasHtml: String?, allowCdn: Boolean, status: SpaceStatus): String =
    "${canvasHtml.orEmpty().hashCode()}-${if (allowCdn) "cdn" else "offline"}-${status.wire}"

/**
 * The identity of one fetched Canvas document: the frame is fetched and loaded again only when one of these changes.
 * Data mutations and theme changes stay out of the key so they reach the running Canvas over the bridge instead.
 */
fun canvasFrameKey(canvasHtml: String?, allowCdn: Boolean, status: SpaceStatus, attempt: Int): String =
    "${canvasContentKey(canvasHtml, allowCdn, status)}-$attempt"

/**
 * Decides what a request from the Canvas WebView may do: only `GET https://<expectedHost>/index.html` is the
 * [CanvasRequestDecision.MainDocument], and only `GET https://` requests to an exact curated CDN host are
 * [CanvasRequestDecision.AllowedCdn] when [allowCdn] is true. Everything else is [CanvasRequestDecision.Blocked].
 */
fun canvasRoute(
    scheme: String?,
    host: String?,
    method: String,
    path: String,
    expectedHost: String,
    allowCdn: Boolean,
): CanvasRequestDecision {
    if (scheme?.trim()?.lowercase(Locale.ROOT) != "https" || method != "GET") return CanvasRequestDecision.Blocked
    val actualHost = normalizedCanvasHost(host) ?: return CanvasRequestDecision.Blocked
    val canvasHost = normalizedCanvasHost(expectedHost)
    if (canvasHost != null && actualHost == canvasHost && path == CanvasMainDocumentPath) return CanvasRequestDecision.MainDocument
    if (allowCdn && actualHost in CanvasCdnHosts) return CanvasRequestDecision.AllowedCdn
    return CanvasRequestDecision.Blocked
}

/** Lower-cases the host, trims whitespace and drops one trailing root dot (the same host to DNS), or returns null. */
private fun normalizedCanvasHost(host: String?): String? {
    val normalized = host?.trim()?.lowercase(Locale.ROOT) ?: return null
    return normalized.removeSuffix(".").takeIf { it.isNotEmpty() }
}

/**
 * The response headers for the intercepted main document. The server's CSP is kept except for directives that do not
 * apply to a top-level isolated WebView ([CanvasStrippedCspDirectives]); an absent header falls back to the server's
 * own policy for the current opt-in state. Caching, MIME sniffing and referrers are always switched off.
 */
fun buildCanvasResponseHeaders(serverCsp: String?, allowCdn: Boolean): Map<String, String> {
    val csp = sanitizedCanvasCsp(serverCsp) ?: canvasFallbackCsp(allowCdn)
    return linkedMapOf(
        "Content-Security-Policy" to csp,
        "Cache-Control" to "no-store",
        "X-Content-Type-Options" to "nosniff",
        "Referrer-Policy" to "no-referrer",
    )
}

/** Removes only `frame-ancestors`, `report-uri` and `report-to`; returns null when nothing usable is left. */
internal fun sanitizedCanvasCsp(serverCsp: String?): String? {
    if (serverCsp.isNullOrBlank()) return null
    val kept = serverCsp.split(';').map { it.trim() }.filter { it.isNotEmpty() }.filterNot { directive ->
        val name = directive.split(' ', '\t', '\n', '\r').firstOrNull().orEmpty().lowercase(Locale.ROOT)
        name in CanvasStrippedCspDirectives
    }
    return kept.takeIf { it.isNotEmpty() }?.joinToString("; ")
}

/** Validates a Canvas external link URL as strict http/https with a non-blank host and no whitespace/control chars. */
internal fun parseCanvasExternalUrl(raw: String): String? {
    val trimmed = raw.trim()
    if (trimmed.isEmpty() || trimmed.any { it.isISOControl() || it.isWhitespace() }) return null
    val parsed = trimmed.toHttpUrlOrNull() ?: return null
    if (parsed.scheme != "http" && parsed.scheme != "https") return null
    if (parsed.host.isBlank()) return null
    return parsed.toString()
}

/** Bounds an external URL preview so long query strings cannot obscure the host or push dialog buttons off-screen. */
internal fun formatCanvasExternalLinkPreview(url: String, maxChars: Int = 300): String =
    if (url.length <= maxChars) url else url.take(maxChars) + "…"

/** Keeps the first unconfirmed external link prompt open so a Canvas loop cannot stack or swap targets. */
internal fun enqueuePendingCanvasExternalUrl(current: String?, candidate: String): String =
    current ?: candidate

/** The same policy the server sends for `GET /api/spaces/:id/canvas`, without `frame-ancestors`. */
internal fun canvasFallbackCsp(allowCdn: Boolean): String {
    val cdn = if (allowCdn) " " + CanvasCdnOrigins.joinToString(" ") else ""
    return listOf(
        "default-src 'none'",
        "script-src 'unsafe-inline'$cdn",
        "style-src 'unsafe-inline'$cdn",
        "img-src data: blob:$cdn",
        "font-src data:$cdn",
        "connect-src 'none'",
        "base-uri 'none'",
        "form-action 'none'",
    ).joinToString("; ")
}

/** Clamps a `rei:resize` height like the web and macOS hosts: `ceil(height) + 12` within `300.dp..2400.dp`. */
const val CanvasMinHeightDp = 300
const val CanvasMaxHeightDp = 2400
const val CanvasInitialHeightDp = 420

fun canvasFrameHeight(height: Double): Int {
    if (!height.isFinite()) return CanvasInitialHeightDp
    return (ceil(height) + 12.0).toInt().coerceIn(CanvasMinHeightDp, CanvasMaxHeightDp)
}

internal enum class CanvasVerticalScrollTarget { WebView, Outer }

/**
 * Decides whether a vertical drag on the Canvas WebView should scroll the WebView itself or the outer Space scroll
 * container.
 *
 * When dragging down to reveal lower content (`scrollDirection > 0`), the outer Space scrolls first while it still has
 * room (`outerCanScrollDown`); once the outer Space reaches the bottom, the WebView takes over so content past
 * [CanvasMaxHeightDp] (or inside inner scrollable elements) can scroll. When dragging back up (`scrollDirection < 0`),
 * a WebView that has scrolled down (`webCanScrollUp`) rewinds to its top before handing scroll back to the outer Space;
 * if the outer Space is already at the top (`!outerCanScrollUp`), the WebView keeps the gesture.
 */
internal fun resolveCanvasVerticalScrollTarget(
    scrollDirection: Int,
    webCanScrollDown: Boolean,
    webCanScrollUp: Boolean,
    outerCanScrollDown: Boolean,
    outerCanScrollUp: Boolean,
): CanvasVerticalScrollTarget = when {
    scrollDirection > 0 ->
        if (!outerCanScrollDown) CanvasVerticalScrollTarget.WebView else CanvasVerticalScrollTarget.Outer
    scrollDirection < 0 ->
        if (webCanScrollUp || !outerCanScrollUp) CanvasVerticalScrollTarget.WebView else CanvasVerticalScrollTarget.Outer
    else -> CanvasVerticalScrollTarget.Outer
}

// ---- Bridge messages -----------------------------------------------------------------------------------------------

/**
 * A typed message posted by the Canvas through `window.parent.postMessage`, after its nonce has been checked.
 * `File`, `Mutate` and `Action` keep their `callId` so the host can answer them with `rei:reply`.
 */
sealed interface CanvasBridgeMessage {
    data object Ready : CanvasBridgeMessage
    data class Resize(val height: Double) : CanvasBridgeMessage
    data class Error(val message: String) : CanvasBridgeMessage
    data class OpenLink(val url: String) : CanvasBridgeMessage
    data class File(val callId: String, val ref: String) : CanvasBridgeMessage
    data class Mutate(
        val callId: String,
        val op: String,
        val path: String,
        val value: JsonElement?,
        val clearPath: String?,
    ) : CanvasBridgeMessage
    data class Action(val callId: String, val name: String, val context: JsonObject) : CanvasBridgeMessage
}

// Short aliases for callers that name the messages by their bridge type (`rei:ready` → ReiReady).
typealias ReiReady = CanvasBridgeMessage.Ready
typealias ReiResize = CanvasBridgeMessage.Resize
typealias ReiError = CanvasBridgeMessage.Error
typealias ReiOpenLink = CanvasBridgeMessage.OpenLink
typealias ReiFile = CanvasBridgeMessage.File
typealias ReiMutate = CanvasBridgeMessage.Mutate
typealias ReiAction = CanvasBridgeMessage.Action

/** How long after a touch or key press in a Canvas it may start the agent; the page's own bridge uses the same time. */
const val CanvasActionTouchMs = 5_000L

/**
 * Whether a `rei:action` may start the agent now: only just after the reader used the Canvas. The page's bridge checks
 * this too; this is the check the page's own code cannot go around. Two kinds of input never reach the WebView as a
 * touch or key, so there only the bridge's check counts ([usedOtherwise]): the on-screen keyboard open for a field in
 * the Canvas, and an accessibility service such as TalkBack, which presses buttons itself.
 */
internal fun canvasActionAllowed(nowMs: Long, lastTouchMs: Long?, usedOtherwise: Boolean): Boolean =
    usedOtherwise || (lastTouchMs != null && nowMs - lastTouchMs in 0..CanvasActionTouchMs)

private val CanvasBridgeJson = Json

/**
 * Parses one raw bridge message. Returns null for malformed JSON, anything that is not a JSON object, a missing or
 * mismatched nonce, an unknown type, or a payload field of the wrong type. Field validation that can be answered with
 * a `rei:reply` error (an invalid mutate path, an empty action name, a bad file reference) happens in the host so the
 * Canvas' promise is rejected instead of left pending.
 */
fun parseCanvasBridgeMessage(rawJson: String?, expectedNonce: String): CanvasBridgeMessage? {
    if (rawJson.isNullOrBlank() || expectedNonce.isEmpty()) return null
    val body = try {
        CanvasBridgeJson.parseToJsonElement(rawJson) as? JsonObject
    } catch (_: Exception) {
        null
    } ?: return null
    if (body.stringField("nonce") != expectedNonce) return null
    return when (body.stringField("type")) {
        "rei:ready" -> CanvasBridgeMessage.Ready
        "rei:resize" -> body.numberField("height")?.takeIf { it.isFinite() }?.let { CanvasBridgeMessage.Resize(it) }
        "rei:error" -> body.stringField("message")?.let { CanvasBridgeMessage.Error(it) }
        "rei:open-link" -> body.stringField("url")?.let { CanvasBridgeMessage.OpenLink(it) }
        "rei:file" -> {
            val callId = body.stringField("callId")?.takeIf { it.isNotBlank() } ?: return null
            CanvasBridgeMessage.File(callId, body.stringField("ref").orEmpty())
        }
        "rei:mutate" -> {
            val callId = body.stringField("callId")?.takeIf { it.isNotBlank() } ?: return null
            CanvasBridgeMessage.Mutate(
                callId = callId,
                op = body.stringField("op").orEmpty(),
                path = body.stringField("path").orEmpty(),
                value = body["value"],
                clearPath = body.stringField("clearPath"),
            )
        }
        "rei:action" -> {
            val callId = body.stringField("callId")?.takeIf { it.isNotBlank() } ?: return null
            CanvasBridgeMessage.Action(
                callId = callId,
                name = body.stringField("name").orEmpty(),
                context = body["context"] as? JsonObject ?: JsonObject(emptyMap()),
            )
        }
        else -> null
    }
}

private fun JsonObject.stringField(key: String): String? =
    (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content

private fun JsonObject.numberField(key: String): Double? =
    (this[key] as? JsonPrimitive)?.takeIf { !it.isString }?.doubleOrNull

/** A validated Library reference from the bridge: `file:<id>[@<versionId>]` or a bare `<id>`. */
data class CanvasFileRef(val fileId: String, val versionId: String? = null)

private val CanvasFileId = Regex("^[A-Za-z0-9_-]+$")
private val CanvasFileUri = Regex("^file:([A-Za-z0-9_-]+)(?:@([A-Za-z0-9_-]+))?$")

/** Normalizes a bare `<id>` or `file:<id>[@<versionId>]` against `^[A-Za-z0-9_-]+$`; anything else is null. */
fun parseCanvasFileRef(raw: String?): CanvasFileRef? {
    val trimmed = raw?.trim().orEmpty()
    if (trimmed.isEmpty()) return null
    if (CanvasFileId.matches(trimmed)) return CanvasFileRef(trimmed)
    val match = CanvasFileUri.matchEntire(trimmed) ?: return null
    return CanvasFileRef(match.groupValues[1], match.groupValues[2].ifEmpty { null })
}

// ---- Outbound bridge messages and the startup shim ----------------------------------------------------------------

/** The messages the host sends to the Canvas, built as JSON so the host and its tests share one shape. */
fun canvasThemeMessage(nonce: String, darkTheme: Boolean): JsonObject = buildJsonObject {
    put("type", "rei:theme")
    put("nonce", nonce)
    put("scheme", if (darkTheme) "dark" else "light")
    put("tokens", buildJsonObject { canvasThemeTokens(darkTheme).forEach { (name, value) -> put(name, value) } })
}

fun canvasDataMessage(nonce: String, dataModel: JsonObject, revision: Int): JsonObject = buildJsonObject {
    put("type", "rei:data")
    put("nonce", nonce)
    put("data", dataModel)
    put("revision", revision)
}

/** A `rei:reply` to a `rei:file`, `rei:mutate` or `rei:action` call; a null [result] answers `{ "ok": true }`. */
fun canvasReplyMessage(
    nonce: String,
    callId: String,
    ok: Boolean,
    result: JsonElement? = null,
    error: String? = null,
): JsonObject = buildJsonObject {
    put("type", "rei:reply")
    put("nonce", nonce)
    put("callId", callId)
    put("ok", ok)
    if (ok) {
        put("result", result ?: buildJsonObject { put("ok", true) })
    } else {
        put("error", error?.takeIf { it.isNotBlank() } ?: "Host call failed")
    }
}

/** The object the host hands to `onAction`: only what the Canvas supplied; the caller adds the A2UI envelope. */
fun canvasActionPayload(name: String, context: JsonObject): JsonObject = buildJsonObject {
    put("name", name)
    put("context", context)
}

/**
 * Shapes a `rei:mutate` result for its `rei:reply`: a bare revision number (what `SpaceDetailViewModel.mutate`
 * returns) becomes `{"revision": n}` like the web and macOS hosts; any other result passes through unchanged.
 */
fun canvasMutationReplyResult(result: JsonElement?): JsonElement? {
    val primitive = result as? JsonPrimitive ?: return result
    return if (!primitive.isString && primitive.doubleOrNull != null) buildJsonObject { put("revision", primitive) } else result
}

/** Engawa light tokens, matching the web host's computed CSS variables. */
private val CanvasLightTokens: Map<String, String> = linkedMapOf(
    "--background" to "#f7f5f1",
    "--foreground" to "#292725",
    "--card" to "#fffefc",
    "--card-foreground" to "#292725",
    "--primary" to "#736052",
    "--primary-foreground" to "#fffefc",
    "--secondary" to "#eeeae5",
    "--secondary-foreground" to "#292725",
    "--muted" to "#f2efeb",
    "--muted-foreground" to "#716b65",
    "--accent" to "#ded7cf",
    "--accent-foreground" to "#292725",
    "--border" to "#dcd6ce",
    "--destructive" to "#a93636",
    "--radius" to "0.625rem",
)

/** Engawa dark tokens, matching the web host's computed CSS variables. */
private val CanvasDarkTokens: Map<String, String> = linkedMapOf(
    "--background" to "#1c1a19",
    "--foreground" to "#eee9e2",
    "--card" to "#302c29",
    "--card-foreground" to "#eee9e2",
    "--primary" to "#ae9680",
    "--primary-foreground" to "#1c1a19",
    "--secondary" to "#302c29",
    "--secondary-foreground" to "#eee9e2",
    "--muted" to "#242120",
    "--muted-foreground" to "#b3aaa1",
    "--accent" to "#544b45",
    "--accent-foreground" to "#eee9e2",
    "--border" to "#49423d",
    "--destructive" to "#ed998f",
    "--radius" to "0.625rem",
)

fun canvasThemeTokens(darkTheme: Boolean): Map<String, String> = if (darkTheme) CanvasDarkTokens else CanvasLightTokens

/**
 * The startup script injected at the top of `<head>` before the server's bridge script. It aliases `window.parent`
 * to the Android bridge object (`window.ReiCanvasHost`), and defines the two functions the host calls to deliver
 * messages (`window.__reiDeliver`) and Library files (`window.__reiDeliverFile`). It looks the bridge object up on
 * each call so it works whether the object is injected before or after this script runs.
 */
internal fun jsString(value: String): String =
    JsonPrimitive(value).toString().replace("\u2028", "\\u2028").replace("\u2029", "\\u2029")

fun canvasStartupScript(fileDecodeError: String): String = """
(function () {
  var bridge = { postMessage: function (m) {
    try {
      var host = window.$CanvasBridgeObject;
      if (host && typeof host.postMessage === "function") host.postMessage(JSON.stringify(m));
    } catch (e) {}
  } };
  try {
    Object.defineProperty(window, "parent", { value: bridge, configurable: false, enumerable: true });
  } catch (e) {
    try { window.parent = bridge; } catch (e2) {}
  }
  window.__reiDeliver = function (m) {
    try { window.dispatchEvent(new MessageEvent("message", { data: m })); } catch (e) {}
  };
  window.__reiDeliverFile = function (nonce, callId, b64, mediaType) {
    try {
      var text = atob(b64);
      var bytes = new Uint8Array(text.length);
      for (var i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
      window.__reiDeliver({ type: "rei:reply", nonce: nonce, callId: callId, ok: true, result: { bytes: bytes.buffer, mediaType: mediaType } });
    } catch (e) {
      try { window.__reiDeliver({ type: "rei:reply", nonce: nonce, callId: callId, ok: false, error: ${jsString(fileDecodeError)} }); } catch (e2) {}
    }
  };
})();
""".trimIndent()

private val CanvasHeadTag = Regex("<head\\b[^>]*>", RegexOption.IGNORE_CASE)
private val CanvasHtmlTag = Regex("<html\\b[^>]*>", RegexOption.IGNORE_CASE)
private val CanvasViewportMetaTag =
    Regex("""<meta\b[^>]*\bname\s*=\s*(?:"viewport"|'viewport'|viewport)(?=[\s/>])[^>]*>""", RegexOption.IGNORE_CASE)
private val CanvasMetaContentAttr =
    Regex("""\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))""", RegexOption.IGNORE_CASE)
private const val DefaultZoomableViewportMeta =
    """<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=5.0, user-scalable=yes">"""

/** Inserts [tag] immediately after the opening `<head>` tag (or wraps the document when it has no head). */
private fun insertIntoCanvasHead(html: String, tag: String): String {
    val head = CanvasHeadTag.find(html)
    if (head != null) {
        val at = head.range.last + 1
        return html.substring(0, at) + "\n" + tag + html.substring(at)
    }
    val root = CanvasHtmlTag.find(html)
    if (root != null) {
        val at = root.range.last + 1
        return html.substring(0, at) + "<head>" + tag + "</head>" + html.substring(at)
    }
    return "<!doctype html><html><head>" + tag + "</head><body>" + html + "</body></html>"
}

/** Puts [script] immediately after the opening `<head>` tag (or wraps the document when it has no head). */
fun injectCanvasStartupScript(html: String, script: String): String =
    insertIntoCanvasHead(html, "<script>$script</script>")

/**
 * Ensures the Canvas document allows pinch-to-zoom up to [SpaceCanvasMaxZoom]: injects a zoomable viewport meta tag
 * when missing, or strips restrictive `user-scalable` / low `maximum-scale` directives from an existing one.
 */
fun ensureCanvasZoomableViewport(html: String): String {
    val existing = CanvasViewportMetaTag.find(html)
    if (existing == null) return insertIntoCanvasHead(html, DefaultZoomableViewportMeta)
    val tag = existing.value
    val contentMatch = CanvasMetaContentAttr.find(tag)
    val updatedTag = if (contentMatch == null) {
        tag.dropLast(1) + """ content="width=device-width, initial-scale=1.0, maximum-scale=5.0, user-scalable=yes">"""
    } else {
        val rawContent = contentMatch.groupValues.drop(1).firstOrNull { it.isNotEmpty() }.orEmpty()
        var hasHighMaxScale = false
        val kept = rawContent.split(',', ';')
            .map { it.trim() }
            .filter { it.isNotEmpty() }
            .filter { directive ->
                val parts = directive.split('=', limit = 2)
                val key = parts[0].trim().lowercase(Locale.ROOT)
                val value = parts.getOrNull(1)?.trim()
                when (key) {
                    "user-scalable" -> false
                    "maximum-scale" -> {
                        val numeric = value?.toFloatOrNull()
                        val keep = numeric != null && numeric.isFinite() && numeric >= SpaceCanvasMaxZoom
                        if (keep) hasHighMaxScale = true
                        keep
                    }
                    else -> true
                }
            }
            .toMutableList()
        if (!hasHighMaxScale) kept.add("maximum-scale=5.0")
        kept.add("user-scalable=yes")
        val nextContent = """content="${kept.joinToString(", ")}""""
        tag.replaceRange(contentMatch.range, nextContent)
    }
    return html.replaceRange(existing.range, updatedTag)
}

/** Converts WebView scale values into a clamped `1f..SpaceCanvasMaxZoom` zoom ratio relative to [baseScale]. */
fun canvasZoomRatio(currentScale: Float, baseScale: Float): Float {
    if (!currentScale.isFinite() || !baseScale.isFinite() || currentScale <= 0f || baseScale <= 0f) {
        return SpaceMinZoom
    }
    return (currentScale / baseScale).coerceIn(SpaceMinZoom, SpaceCanvasMaxZoom)
}
