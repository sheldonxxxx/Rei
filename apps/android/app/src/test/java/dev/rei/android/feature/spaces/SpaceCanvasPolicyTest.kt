package dev.rei.android.feature.spaces

import dev.rei.android.data.SpaceStatus
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SpaceCanvasPolicyTest {
    private val nonce = "abcDEF123_-xyz"
    private val frameHost = canvasHost(nonce)

    private fun route(
        scheme: String? = "https",
        host: String? = frameHost,
        method: String = "GET",
        path: String = "/index.html",
        expectedHost: String = frameHost,
        allowCdn: Boolean = false,
    ) = canvasRoute(scheme, host, method, path, expectedHost, allowCdn)

    private fun json(text: String): JsonObject = Json.parseToJsonElement(text) as JsonObject

    private val offlineCsp =
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; " +
            "font-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'"

    private val cdnCsp =
        "default-src 'none'; " +
            "script-src 'unsafe-inline' https://cdn.jsdelivr.net https://unpkg.com https://esm.sh https://cdnjs.cloudflare.com; " +
            "style-src 'unsafe-inline' https://cdn.jsdelivr.net https://unpkg.com https://esm.sh https://cdnjs.cloudflare.com; " +
            "img-src data: blob: https://cdn.jsdelivr.net https://unpkg.com https://esm.sh https://cdnjs.cloudflare.com; " +
            "font-src data: https://cdn.jsdelivr.net https://unpkg.com https://esm.sh https://cdnjs.cloudflare.com; " +
            "connect-src 'none'; base-uri 'none'; form-action 'none'"

    // ---- canvasRoute ------------------------------------------------------------------------------------------------

    @Test
    fun onlyGetHttpsToTheExpectedHostIndexHtmlIsTheMainDocument() {
        assertEquals(CanvasRequestDecision.MainDocument, route(allowCdn = false))
        assertEquals(CanvasRequestDecision.MainDocument, route(allowCdn = true))
        assertEquals(CanvasRequestDecision.MainDocument, route(host = frameHost.uppercase()))
        assertEquals(CanvasRequestDecision.MainDocument, route(host = "$frameHost."))
        for (path in listOf("/", "/index.htm", "/index.html/extra", "/INDEX.HTML", "index.html", "/index.html?x=1", "/other.html")) {
            assertEquals(path, CanvasRequestDecision.Blocked, route(path = path))
        }
        for (scheme in listOf("http", "HTTP", "file", "content", "data", "blob", "javascript", null)) {
            assertEquals("scheme=$scheme", CanvasRequestDecision.Blocked, route(scheme = scheme))
        }
        for (method in listOf("POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "get")) {
            assertEquals("method=$method", CanvasRequestDecision.Blocked, route(method = method))
        }
        for (host in listOf(null, "", "evil.invalid", "rei-canvas-other.invalid", "$frameHost.evil.com", "evil-$frameHost", "127.0.0.1", "localhost")) {
            assertEquals("host=$host", CanvasRequestDecision.Blocked, route(host = host))
        }
        assertEquals(CanvasRequestDecision.Blocked, route(expectedHost = "other-canvas.invalid"))
        assertEquals(CanvasRequestDecision.Blocked, route(expectedHost = ""))
    }

    @Test
    fun curatedCdnHostsAreAllowedOnlyWithOptInAndExactHostNames() {
        for (cdn in listOf("cdn.jsdelivr.net", "unpkg.com", "esm.sh", "cdnjs.cloudflare.com")) {
            assertEquals(cdn, CanvasRequestDecision.AllowedCdn, route(host = cdn, path = "/lib/react.js", allowCdn = true))
            assertEquals(cdn, CanvasRequestDecision.AllowedCdn, route(host = cdn.uppercase(), allowCdn = true))
            assertEquals(cdn, CanvasRequestDecision.AllowedCdn, route(host = "$cdn.", allowCdn = true))
            assertEquals(cdn, CanvasRequestDecision.AllowedCdn, route(host = cdn, path = "/index.html", allowCdn = true))
            // Without the per-Space opt-in the CDN is blocked like any other host.
            assertEquals(cdn, CanvasRequestDecision.Blocked, route(host = cdn, path = "/lib/react.js", allowCdn = false))
            // Only GET over https reaches a CDN.
            assertEquals(cdn, CanvasRequestDecision.Blocked, route(host = cdn, scheme = "http", allowCdn = true))
            assertEquals(cdn, CanvasRequestDecision.Blocked, route(host = cdn, method = "POST", allowCdn = true))
            assertEquals(cdn, CanvasRequestDecision.Blocked, route(host = cdn, method = "HEAD", allowCdn = true))
        }
    }

    @Test
    fun cdnSubdomainsAndLookalikesAreBlocked() {
        val blocked = listOf(
            "evil.cdn.jsdelivr.net",
            "cdn.jsdelivr.net.evil.com",
            "xcdn.jsdelivr.net",
            "cdn.jsdelivr.net..",
            "sub.unpkg.com",
            "unpkg.com.evil.com",
            "evil.esm.sh",
            "esm.sh.evil.com",
            "sub.cdnjs.cloudflare.com",
            "cdnjs.cloudflare.com.evil.com",
        )
        for (host in blocked) {
            assertEquals(host, CanvasRequestDecision.Blocked, route(host = host, allowCdn = true))
            assertEquals(host, CanvasRequestDecision.Blocked, route(host = host, allowCdn = false))
        }
    }

    @Test
    fun localLanAndReiHostsAreNeverAllowed() {
        val blocked = listOf(
            "localhost",
            "127.0.0.1",
            "192.168.1.20",
            "10.0.0.7",
            "172.16.0.4",
            "[::1]",
            "rei.example.com",
            "api.rei.example",
            "example.com",
            "cdn.jsdelivr.net:443",
        )
        for (host in blocked) {
            assertEquals(host, CanvasRequestDecision.Blocked, route(host = host, allowCdn = true))
            assertEquals(host, CanvasRequestDecision.Blocked, route(host = host, allowCdn = false))
        }
    }

    @Test
    fun mainDocumentRouteIsUnchangedWhenCdnIsAllowed() {
        assertEquals(CanvasRequestDecision.MainDocument, route(host = frameHost, path = "/index.html", allowCdn = true))
        assertEquals(CanvasRequestDecision.Blocked, route(host = frameHost, path = "/app.js", allowCdn = true))
        assertEquals(CanvasRequestDecision.Blocked, route(host = frameHost, method = "POST", allowCdn = true))
    }

    // ---- buildCanvasResponseHeaders ---------------------------------------------------------------------------------

    @Test
    fun responseHeadersKeepTheServerCspAndStripOnlyIframeDirectives() {
        val serverCsp =
            "default-src 'none'; script-src 'unsafe-inline' https://cdn.jsdelivr.net; style-src 'unsafe-inline'; " +
                "img-src data: blob: https://cdn.jsdelivr.net; font-src data: https://cdn.jsdelivr.net; connect-src 'none'; " +
                "base-uri 'none'; form-action 'none'; frame-ancestors 'self'; report-uri /api/csp-report; report-to rei-csp"
        val headers = buildCanvasResponseHeaders(serverCsp, allowCdn = true)
        assertEquals(
            "default-src 'none'; script-src 'unsafe-inline' https://cdn.jsdelivr.net; style-src 'unsafe-inline'; " +
                "img-src data: blob: https://cdn.jsdelivr.net; font-src data: https://cdn.jsdelivr.net; connect-src 'none'; " +
                "base-uri 'none'; form-action 'none'",
            headers["Content-Security-Policy"],
        )
        assertEquals("no-store", headers["Cache-Control"])
        assertEquals("nosniff", headers["X-Content-Type-Options"])
        assertEquals("no-referrer", headers["Referrer-Policy"])
        assertEquals(4, headers.size)
    }

    @Test
    fun directiveNamesAreStrippedCaseInsensitivelyAndOtherDirectivesSurvive() {
        val headers = buildCanvasResponseHeaders(
            "  default-src 'none' ; Frame-Ancestors 'self'; REPORT-URI /x ; Report-To group ; frame-src 'none'; connect-src 'none' ",
            allowCdn = false,
        )
        assertEquals(
            "default-src 'none'; frame-src 'none'; connect-src 'none'",
            headers["Content-Security-Policy"],
        )
    }

    @Test
    fun aPresentServerCspIsNeverRewrittenForTheCdnOptIn() {
        val serverCsp = "default-src 'none'; script-src 'unsafe-inline'; connect-src 'none'; base-uri 'none'; form-action 'none'"
        val headers = buildCanvasResponseHeaders(serverCsp, allowCdn = true)
        assertEquals(serverCsp, headers["Content-Security-Policy"])
    }

    @Test
    fun absentServerCspFallsBackToTheStrictPolicyForTheCurrentOptIn() {
        val offline = buildCanvasResponseHeaders(null, allowCdn = false)
        assertEquals(offlineCsp, offline["Content-Security-Policy"])
        assertEquals("no-store", offline["Cache-Control"])
        assertEquals("nosniff", offline["X-Content-Type-Options"])
        assertEquals("no-referrer", offline["Referrer-Policy"])

        val blank = buildCanvasResponseHeaders("   ", allowCdn = false)
        assertEquals(offlineCsp, blank["Content-Security-Policy"])

        val cdn = buildCanvasResponseHeaders(null, allowCdn = true)
        assertEquals(cdnCsp, cdn["Content-Security-Policy"])
        assertFalse(cdn.getValue("Content-Security-Policy").contains("frame-ancestors"))
        assertTrue(cdn.getValue("Content-Security-Policy").contains("connect-src 'none'"))
        assertTrue(cdn.getValue("Content-Security-Policy").contains("base-uri 'none'"))
        assertTrue(cdn.getValue("Content-Security-Policy").contains("form-action 'none'"))
    }

    @Test
    fun aCspWithOnlyStrippedDirectivesFallsBackToStrict() {
        val strippedOnly = "frame-ancestors 'self'; report-uri /r; report-to r"
        assertEquals(offlineCsp, buildCanvasResponseHeaders(strippedOnly, allowCdn = false)["Content-Security-Policy"])
        assertEquals(cdnCsp, buildCanvasResponseHeaders(strippedOnly, allowCdn = true)["Content-Security-Policy"])
    }

    // ---- parseCanvasBridgeMessage -----------------------------------------------------------------------------------

    @Test
    fun bridgeMessagesMustCarryThisFramesNonce() {
        assertEquals(
            CanvasBridgeMessage.Ready,
            parseCanvasBridgeMessage("""{"type":"rei:ready","nonce":"$nonce"}""", nonce),
        )
        assertNull(parseCanvasBridgeMessage("""{"type":"rei:ready","nonce":"other"}""", nonce))
        assertNull(parseCanvasBridgeMessage("""{"type":"rei:ready","nonce":"${nonce}x"}""", nonce))
        assertNull(parseCanvasBridgeMessage("""{"type":"rei:ready","nonce":"${nonce.uppercase()}"}""", nonce))
        assertNull(parseCanvasBridgeMessage("""{"type":"rei:ready"}""", nonce))
        assertNull(parseCanvasBridgeMessage("""{"type":"rei:ready","nonce":7}""", nonce))
        assertNull(parseCanvasBridgeMessage("""{"type":"rei:ready","nonce":null}""", nonce))
        assertNull(parseCanvasBridgeMessage("""{"type":"rei:ready","nonce":"$nonce"}""", ""))
        assertNull(parseCanvasBridgeMessage("""{"type":"rei:ready","nonce":""}""", ""))
    }

    @Test
    fun malformedOrUnknownBridgeMessagesAreRejected() {
        assertNull(parseCanvasBridgeMessage(null, nonce))
        assertNull(parseCanvasBridgeMessage("", nonce))
        assertNull(parseCanvasBridgeMessage("   ", nonce))
        assertNull(parseCanvasBridgeMessage("{", nonce))
        assertNull(parseCanvasBridgeMessage("not json", nonce))
        assertNull(parseCanvasBridgeMessage("""["rei:ready"]""", nonce))
        assertNull(parseCanvasBridgeMessage(""""rei:ready"""", nonce))
        assertNull(parseCanvasBridgeMessage("""42""", nonce))
        assertNull(parseCanvasBridgeMessage("""{"type":"rei:unknown","nonce":"$nonce"}""", nonce))
        assertNull(parseCanvasBridgeMessage("""{"nonce":"$nonce"}""", nonce))
        assertNull(parseCanvasBridgeMessage("""{"type":7,"nonce":"$nonce"}""", nonce))
    }

    @Test
    fun readyAndResizeAreDecoded() {
        assertEquals(
            CanvasBridgeMessage.Ready,
            parseCanvasBridgeMessage("""{"type":"rei:ready","nonce":"$nonce","extra":true}""", nonce),
        )
        assertEquals(
            CanvasBridgeMessage.Resize(512.4),
            parseCanvasBridgeMessage("""{"type":"rei:resize","nonce":"$nonce","height":512.4}""", nonce),
        )
        assertEquals(
            CanvasBridgeMessage.Resize(0.0),
            parseCanvasBridgeMessage("""{"type":"rei:resize","nonce":"$nonce","height":0}""", nonce),
        )
        assertNull(parseCanvasBridgeMessage("""{"type":"rei:resize","nonce":"$nonce"}""", nonce))
        assertNull(parseCanvasBridgeMessage("""{"type":"rei:resize","nonce":"$nonce","height":"512"}""", nonce))
        assertNull(parseCanvasBridgeMessage("""{"type":"rei:resize","nonce":"$nonce","height":true}""", nonce))
    }

    @Test
    fun errorAndOpenLinkAreDecoded() {
        assertEquals(
            CanvasBridgeMessage.Error("Canvas exploded"),
            parseCanvasBridgeMessage("""{"type":"rei:error","nonce":"$nonce","message":"Canvas exploded"}""", nonce),
        )
        assertNull(parseCanvasBridgeMessage("""{"type":"rei:error","nonce":"$nonce"}""", nonce))
        assertNull(parseCanvasBridgeMessage("""{"type":"rei:error","nonce":"$nonce","message":{"a":1}}""", nonce))
        assertEquals(
            CanvasBridgeMessage.OpenLink("https://example.com/x"),
            parseCanvasBridgeMessage("""{"type":"rei:open-link","nonce":"$nonce","url":"https://example.com/x"}""", nonce),
        )
        assertEquals(
            CanvasBridgeMessage.OpenLink("page:p1#section"),
            parseCanvasBridgeMessage("""{"type":"rei:open-link","nonce":"$nonce","url":"page:p1#section"}""", nonce),
        )
        assertNull(parseCanvasBridgeMessage("""{"type":"rei:open-link","nonce":"$nonce"}""", nonce))
    }

    @Test
    fun fileCallsNeedACallIdAndKeepTheRawReferenceForValidation() {
        assertEquals(
            CanvasBridgeMessage.File("c_1", "file:abc@v2"),
            parseCanvasBridgeMessage("""{"type":"rei:file","nonce":"$nonce","callId":"c_1","ref":"file:abc@v2"}""", nonce),
        )
        assertEquals(
            CanvasBridgeMessage.File("c_2", ""),
            parseCanvasBridgeMessage("""{"type":"rei:file","nonce":"$nonce","callId":"c_2"}""", nonce),
        )
        assertNull(parseCanvasBridgeMessage("""{"type":"rei:file","nonce":"$nonce","ref":"file:abc"}""", nonce))
        assertNull(parseCanvasBridgeMessage("""{"type":"rei:file","nonce":"$nonce","callId":"","ref":"file:abc"}""", nonce))
        assertNull(parseCanvasBridgeMessage("""{"type":"rei:file","nonce":"$nonce","callId":7,"ref":"file:abc"}""", nonce))
    }

    @Test
    fun mutateCallsDecodeTheOperatorPathValueAndClearPath() {
        assertEquals(
            CanvasBridgeMessage.Mutate("c_3", "set", "/items/0/done", JsonPrimitive(true), "/draft"),
            parseCanvasBridgeMessage(
                """{"type":"rei:mutate","nonce":"$nonce","callId":"c_3","op":"set","path":"/items/0/done","value":true,"clearPath":"/draft"}""",
                nonce,
            ),
        )
        assertEquals(
            CanvasBridgeMessage.Mutate("c_4", "append", "/log", json("""{"at":1}"""), null),
            parseCanvasBridgeMessage(
                """{"type":"rei:mutate","nonce":"$nonce","callId":"c_4","op":"append","path":"/log","value":{"at":1}}""",
                nonce,
            ),
        )
        // An explicit JSON null value is kept distinct from a missing value.
        val explicitNull = parseCanvasBridgeMessage(
            """{"type":"rei:mutate","nonce":"$nonce","callId":"c_5","op":"set","path":"/a","value":null}""",
            nonce,
        ) as CanvasBridgeMessage.Mutate
        assertEquals(JsonNull, explicitNull.value)
        assertNull(explicitNull.clearPath)
        // Ops and paths are validated by the host (so it can reject the promise); the parser keeps them as text.
        assertEquals(
            CanvasBridgeMessage.Mutate("c_6", "bogus", "not-a-pointer", null, null),
            parseCanvasBridgeMessage(
                """{"type":"rei:mutate","nonce":"$nonce","callId":"c_6","op":"bogus","path":"not-a-pointer"}""",
                nonce,
            ),
        )
        assertNull(parseCanvasBridgeMessage("""{"type":"rei:mutate","nonce":"$nonce","op":"set","path":"/a"}""", nonce))
        assertNull(parseCanvasBridgeMessage("""{"type":"rei:mutate","nonce":"$nonce","callId":"","op":"set","path":"/a"}""", nonce))
    }

    @Test
    fun actionCallsDecodeNameAndContext() {
        assertEquals(
            CanvasBridgeMessage.Action("c_7", "refresh", json("""{"filter":"open"}""")),
            parseCanvasBridgeMessage(
                """{"type":"rei:action","nonce":"$nonce","callId":"c_7","name":"refresh","context":{"filter":"open"}}""",
                nonce,
            ),
        )
        assertEquals(
            CanvasBridgeMessage.Action("c_8", "reset", JsonObject(emptyMap())),
            parseCanvasBridgeMessage("""{"type":"rei:action","nonce":"$nonce","callId":"c_8","name":"reset"}""", nonce),
        )
        assertEquals(
            CanvasBridgeMessage.Action("c_9", "reset", JsonObject(emptyMap())),
            parseCanvasBridgeMessage("""{"type":"rei:action","nonce":"$nonce","callId":"c_9","name":"reset","context":[1,2]}""", nonce),
        )
        assertEquals(
            CanvasBridgeMessage.Action("c_10", "", JsonObject(emptyMap())),
            parseCanvasBridgeMessage("""{"type":"rei:action","nonce":"$nonce","callId":"c_10"}""", nonce),
        )
        assertNull(parseCanvasBridgeMessage("""{"type":"rei:action","nonce":"$nonce","name":"reset"}""", nonce))
    }

    // ---- parseCanvasFileRef ----------------------------------------------------------------------------------------

    @Test
    fun fileReferencesNormalizeBareIdsAndFileUris() {
        assertEquals(CanvasFileRef("abc_123-XYZ", null), parseCanvasFileRef("abc_123-XYZ"))
        assertEquals(CanvasFileRef("abc", null), parseCanvasFileRef("file:abc"))
        assertEquals(CanvasFileRef("abc", "v2"), parseCanvasFileRef("file:abc@v2"))
        assertEquals(CanvasFileRef("abc", "v2"), parseCanvasFileRef("  file:abc@v2  "))
        assertEquals(CanvasFileRef("f-1_x", "ver-2_Y"), parseCanvasFileRef("file:f-1_x@ver-2_Y"))
        assertEquals(CanvasFileRef("abc", "v2"), parseCanvasFileRef("file:abc@v2\n"))
    }

    @Test
    fun invalidFileReferencesAreRejected() {
        val invalid = listOf(
            null, "", "   ", "file:", "file:@v2", "file:abc@", "file:abc@v2@v3", "file:abc/def", "file:abc def",
            "file:abc!", "abc@v2", "abc/def", "abc.def", "https://example.com/file:abc", "FILE:abc", "file:abc?x=1",
            "file:abc#x", "file:abc@v 2", "file:abc@v2/", "@v2",
        )
        for (raw in invalid) {
            assertNull(raw, parseCanvasFileRef(raw))
        }
    }

    // ---- Frame key, height, nonce, theme, messages and shim --------------------------------------------------------

    @Test
    fun frameKeyDependsOnHtmlOptInStatusAndAttemptOnly() {
        val html = "<div>hello</div>"
        val key = canvasFrameKey(html, false, SpaceStatus.Active, 0)
        assertEquals("${html.hashCode()}-offline-active-0", key)
        assertEquals(key, canvasFrameKey(html, false, SpaceStatus.Active, 0))
        assertNotEquals(key, canvasFrameKey("<div>changed</div>", false, SpaceStatus.Active, 0))
        assertNotEquals(key, canvasFrameKey(html, true, SpaceStatus.Active, 0))
        assertNotEquals(key, canvasFrameKey(html, false, SpaceStatus.Archived, 0))
        assertNotEquals(key, canvasFrameKey(html, false, SpaceStatus.Active, 1))
        assertEquals("${html.hashCode()}-cdn-archived-2", canvasFrameKey(html, true, SpaceStatus.Archived, 2))
        assertEquals(canvasFrameKey(null, false, SpaceStatus.Active, 0), canvasFrameKey("", false, SpaceStatus.Active, 0))
    }

    @Test
    fun contentKeyIsStableAcrossAttemptsAndTracksHtmlCdnAndStatus() {
        val html = "<div>hello</div>"
        val contentKey = canvasContentKey(html, false, SpaceStatus.Active)
        assertEquals("$contentKey-0", canvasFrameKey(html, false, SpaceStatus.Active, 0))
        assertEquals("$contentKey-3", canvasFrameKey(html, false, SpaceStatus.Active, 3))
        assertNotEquals(contentKey, canvasContentKey("<div>changed</div>", false, SpaceStatus.Active))
        assertNotEquals(contentKey, canvasContentKey(html, true, SpaceStatus.Active))
        assertNotEquals(contentKey, canvasContentKey(html, false, SpaceStatus.Archived))
    }

    @Test
    fun resizeHeightIsCeiledPlusPaddingAndClamped() {
        assertEquals(300, canvasFrameHeight(0.0))
        assertEquals(300, canvasFrameHeight(-100.0))
        assertEquals(311, canvasFrameHeight(299.0))
        assertEquals(413, canvasFrameHeight(400.2))
        assertEquals(512, canvasFrameHeight(500.0))
        assertEquals(2400, canvasFrameHeight(2390.0))
        assertEquals(2400, canvasFrameHeight(2388.0))
        assertEquals(2400, canvasFrameHeight(10_000.0))
        assertEquals(2400, canvasFrameHeight(1e12))
        assertEquals(CanvasInitialHeightDp, canvasFrameHeight(Double.NaN))
        assertEquals(CanvasInitialHeightDp, canvasFrameHeight(Double.POSITIVE_INFINITY))
        assertEquals(CanvasInitialHeightDp, canvasFrameHeight(Double.NEGATIVE_INFINITY))
        assertEquals(300, CanvasMinHeightDp)
        assertEquals(2400, CanvasMaxHeightDp)
        assertEquals(420, CanvasInitialHeightDp)
    }

    @Test
    fun noncesAreUrlSafeFreshAndSatisfyTheServerRule() {
        val serverRule = Regex("^[A-Za-z0-9_-]{8,120}$")
        val hostSafe = Regex("^[a-z0-9]{36}$")
        val seen = mutableSetOf<String>()
        repeat(32) {
            val value = newCanvasNonce()
            assertTrue(value, serverRule.matches(value))
            assertTrue(value, hostSafe.matches(value))
            assertTrue("duplicate nonce", seen.add(value))
            assertEquals("rei-canvas-$value.invalid", canvasHost(value))
        }
    }

    @Test
    fun themeTokensMatchEngawaForLightAndDark() {
        val light = canvasThemeTokens(darkTheme = false)
        val dark = canvasThemeTokens(darkTheme = true)
        assertEquals(15, light.size)
        assertEquals(light.keys, dark.keys)
        assertEquals(
            listOf(
                "--background", "--foreground", "--card", "--card-foreground", "--primary", "--primary-foreground",
                "--secondary", "--secondary-foreground", "--muted", "--muted-foreground", "--accent", "--accent-foreground",
                "--border", "--destructive", "--radius",
            ),
            light.keys.toList(),
        )
        assertEquals("#f7f5f1", light["--background"])
        assertEquals("#292725", light["--foreground"])
        assertEquals("#fffefc", light["--card"])
        assertEquals("#292725", light["--card-foreground"])
        assertEquals("#736052", light["--primary"])
        assertEquals("#fffefc", light["--primary-foreground"])
        assertEquals("#eeeae5", light["--secondary"])
        assertEquals("#292725", light["--secondary-foreground"])
        assertEquals("#f2efeb", light["--muted"])
        assertEquals("#716b65", light["--muted-foreground"])
        assertEquals("#ded7cf", light["--accent"])
        assertEquals("#292725", light["--accent-foreground"])
        assertEquals("#dcd6ce", light["--border"])
        assertEquals("#a93636", light["--destructive"])
        assertEquals("0.625rem", light["--radius"])

        assertEquals("#1c1a19", dark["--background"])
        assertEquals("#eee9e2", dark["--foreground"])
        assertEquals("#302c29", dark["--card"])
        assertEquals("#eee9e2", dark["--card-foreground"])
        assertEquals("#ae9680", dark["--primary"])
        assertEquals("#1c1a19", dark["--primary-foreground"])
        assertEquals("#302c29", dark["--secondary"])
        assertEquals("#eee9e2", dark["--secondary-foreground"])
        assertEquals("#242120", dark["--muted"])
        assertEquals("#b3aaa1", dark["--muted-foreground"])
        assertEquals("#544b45", dark["--accent"])
        assertEquals("#eee9e2", dark["--accent-foreground"])
        assertEquals("#49423d", dark["--border"])
        assertEquals("#ed998f", dark["--destructive"])
        assertEquals("0.625rem", dark["--radius"])
    }

    @Test
    fun outboundMessagesCarryTheNonceAndTheExpectedShape() {
        val dataModel = json("""{"count":2,"items":[]}""")
        val data = canvasDataMessage("n1", dataModel, revision = 7)
        assertEquals("rei:data", (data["type"] as JsonPrimitive).content)
        assertEquals("n1", (data["nonce"] as JsonPrimitive).content)
        assertEquals(dataModel, data["data"])
        assertEquals("7", (data["revision"] as JsonPrimitive).content)

        val dark = canvasThemeMessage("n1", darkTheme = true)
        assertEquals("rei:theme", (dark["type"] as JsonPrimitive).content)
        assertEquals("n1", (dark["nonce"] as JsonPrimitive).content)
        assertEquals("dark", (dark["scheme"] as JsonPrimitive).content)
        assertEquals(15, (dark["tokens"] as JsonObject).size)
        assertEquals("#1c1a19", ((dark["tokens"] as JsonObject)["--background"] as JsonPrimitive).content)
        val light = canvasThemeMessage("n1", darkTheme = false)
        assertEquals("light", (light["scheme"] as JsonPrimitive).content)
        assertEquals("#f7f5f1", ((light["tokens"] as JsonObject)["--background"] as JsonPrimitive).content)
    }

    @Test
    fun replyMessagesUseTheBridgeShapeAndSensibleDefaults() {
        val ok = canvasReplyMessage("n", "c_1", ok = true)
        assertEquals("rei:reply", (ok["type"] as JsonPrimitive).content)
        assertEquals("n", (ok["nonce"] as JsonPrimitive).content)
        assertEquals("c_1", (ok["callId"] as JsonPrimitive).content)
        assertEquals(JsonPrimitive(true), ok["ok"])
        assertEquals(json("""{"ok":true}"""), ok["result"])
        assertNull(ok["error"])

        val withResult = canvasReplyMessage("n", "c_2", ok = true, result = json("""{"revision":9}"""))
        assertEquals(json("""{"revision":9}"""), withResult["result"])
        val withNullResult = canvasReplyMessage("n", "c_3", ok = true, result = JsonNull)
        assertEquals(JsonNull, withNullResult["result"])

        val failed = canvasReplyMessage("n", "c_4", ok = false, error = "stale_revision")
        assertEquals(JsonPrimitive(false), failed["ok"])
        assertEquals("stale_revision", (failed["error"] as JsonPrimitive).content)
        assertNull(failed["result"])
        assertEquals("Host call failed", (canvasReplyMessage("n", "c_5", ok = false)["error"] as JsonPrimitive).content)
        assertEquals(
            "Host call failed",
            (canvasReplyMessage("n", "c_6", ok = false, error = "   ")["error"] as JsonPrimitive).content,
        )
    }

    @Test
    fun actionPayloadContainsOnlyNameAndContext() {
        val context = json("""{"filter":"open"}""")
        assertEquals(
            json("""{"name":"refresh","context":{"filter":"open"}}"""),
            canvasActionPayload("refresh", context),
        )
        assertEquals(
            json("""{"name":"reset","context":{}}"""),
            canvasActionPayload("reset", JsonObject(emptyMap())),
        )
    }

    @Test
    fun mutationReplyWrapsABareRevisionLikeTheWebAndMacOsHosts() {
        assertEquals(json("""{"revision":9}"""), canvasMutationReplyResult(JsonPrimitive(9)))
        assertEquals(json("""{"revision":9}"""), canvasMutationReplyResult(json("""{"revision":9}""")))
        assertEquals(json("""{"ok":true}"""), canvasMutationReplyResult(json("""{"ok":true}""")))
        assertEquals(JsonPrimitive("nine"), canvasMutationReplyResult(JsonPrimitive("nine")))
        assertEquals(JsonNull, canvasMutationReplyResult(JsonNull))
        assertNull(canvasMutationReplyResult(null))
    }

    @Test
    fun startupScriptBridgesParentAndDeliversMessagesAndFiles() {
        val script = canvasStartupScript("Failed to decode Library file.")
        assertTrue(script.contains("window.ReiCanvasHost"))
        assertTrue(script.contains("Object.defineProperty(window, \"parent\""))
        assertTrue(script.contains("window.__reiDeliver = function"))
        assertTrue(script.contains("window.__reiDeliverFile = function"))
        assertTrue(script.contains("new MessageEvent(\"message\""))
        assertTrue(script.contains("atob(b64)"))
        assertTrue(script.contains("bytes.buffer"))
        assertTrue(script.contains("postMessage(JSON.stringify(m))"))
        assertFalse(script.contains("\${CanvasBridgeObject}"))
    }

    @Test
    fun startupScriptIsInjectedImmediatelyAfterTheFirstHeadTag() {
        val script = "window.__shim = 1;"
        val html =
            "<!doctype html><html><head data-x=\"1\"><meta charset=\"utf-8\"><script>window.serverBridge = 1;</script>" +
                "</head><body><p>hi</p></body></html>"
        val injected = injectCanvasStartupScript(html, script)
        assertTrue(
            injected.startsWith(
                "<!doctype html><html><head data-x=\"1\">\n<script>window.__shim = 1;</script><meta charset=\"utf-8\">",
            ),
        )
        assertTrue(injected.indexOf(script) < injected.indexOf("window.serverBridge"))
        assertTrue(injected.endsWith("</head><body><p>hi</p></body></html>"))

        val upper = injectCanvasStartupScript("<HEAD lang=\"en\"><title>x</title></HEAD>", script)
        assertTrue(upper.startsWith("<HEAD lang=\"en\">\n<script>window.__shim = 1;</script><title>x</title>"))

        // A document with no head gets one after <html> (or a full wrapper when there is no <html> either).
        assertEquals(
            "<html lang=\"en\"><head><script>window.__shim = 1;</script></head><body>x</body></html>",
            injectCanvasStartupScript("<html lang=\"en\"><body>x</body></html>", script),
        )
        assertEquals(
            "<!doctype html><html><head><script>window.__shim = 1;</script></head><body><div>x</div></body></html>",
            injectCanvasStartupScript("<div>x</div>", script),
        )
    }

    @Test
    fun scriptInjectionKeepsTheServerBridgeScriptAfterTheShim() {
        val html = "<html><head><title>A</title></head><body></body></html>"
        val once = injectCanvasStartupScript(html, "S")
        assertTrue(once.contains("<head>\n<script>S</script><title>A</title></head>"))
        val script = canvasStartupScript("Failed to decode Library file.")
        val server = "<head><script>window.rei = {}</script></head>"
        val combined = injectCanvasStartupScript(server, script)
        assertTrue(combined.indexOf("__reiDeliver") < combined.indexOf("window.rei = {}"))
        assertTrue(combined.startsWith("<head>\n<script>(function () {"))
    }

    @Test
    fun ensureCanvasZoomableViewportInjectsAndNormalizesViewportMeta() {
        val noViewport = "<html><head><title>Diagram</title><style>svg{}</style></head><body><svg/></body></html>"
        val injected = ensureCanvasZoomableViewport(noViewport)
        assertTrue(injected.contains("""<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=5.0, user-scalable=yes">"""))
        assertTrue(injected.contains("<style>svg{}</style>"))

        val locked = """<html><head><meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no"></head><body></body></html>"""
        val unlocked = ensureCanvasZoomableViewport(locked)
        assertFalse(unlocked.contains("user-scalable=no"))
        assertFalse(unlocked.contains("maximum-scale=1.0"))
        assertTrue(unlocked.contains("width=device-width"))
        assertTrue(unlocked.contains("initial-scale=1.0"))
        assertTrue(unlocked.contains("maximum-scale=5.0"))
        assertTrue(unlocked.contains("user-scalable=yes"))

        val higherMax = """<html><head><meta name='viewport' content='width=device-width; maximum-scale=8; user-scalable=0'></head></html>"""
        val keptHigher = ensureCanvasZoomableViewport(higherMax)
        assertFalse(keptHigher.contains("user-scalable=0"))
        assertTrue(keptHigher.contains("maximum-scale=8"))
        assertTrue(keptHigher.contains("user-scalable=yes"))
    }

    // ---- resolveCanvasVerticalScrollTarget -------------------------------------------------------------------------

    @Test
    fun resolveCanvasVerticalScrollTargetCoversAllScrollDirectionsAndBoundaries() {
        val bools = listOf(false, true)
        for (webDown in bools) {
            for (webUp in bools) {
                for (outerDown in bools) {
                    for (outerUp in bools) {
                        val label = "webDown=$webDown webUp=$webUp outerDown=$outerDown outerUp=$outerUp"

                        // Scrolling down to reveal lower content: outer scrolls first while it has room,
                        // otherwise WebView takes over (covering both root overflow and inner scroll containers).
                        val expectedDown = if (!outerDown) {
                            CanvasVerticalScrollTarget.WebView
                        } else {
                            CanvasVerticalScrollTarget.Outer
                        }
                        assertEquals(
                            "dir=+1 $label",
                            expectedDown,
                            resolveCanvasVerticalScrollTarget(1, webDown, webUp, outerDown, outerUp),
                        )

                        // Scrolling back up: WebView rewinds first when scrolled down, or keeps the gesture
                        // if outer is already at the top (allowing inner scroll containers to scroll up).
                        val expectedUp = if (webUp || !outerUp) {
                            CanvasVerticalScrollTarget.WebView
                        } else {
                            CanvasVerticalScrollTarget.Outer
                        }
                        assertEquals(
                            "dir=-1 $label",
                            expectedUp,
                            resolveCanvasVerticalScrollTarget(-1, webDown, webUp, outerDown, outerUp),
                        )

                        // Zero direction defaults to outer.
                        assertEquals(
                            "dir=0 $label",
                            CanvasVerticalScrollTarget.Outer,
                            resolveCanvasVerticalScrollTarget(0, webDown, webUp, outerDown, outerUp),
                        )
                    }
                }
            }
        }
    }

    @Test
    fun externalCanvasLinksAreValidatedBoundedAndSingleQueued() {
        assertEquals("https://example.com/a?b=1", parseCanvasExternalUrl("  https://example.com/a?b=1  "))
        assertEquals("http://example.com/", parseCanvasExternalUrl("http://example.com"))
        assertNull(parseCanvasExternalUrl("javascript:alert(1)"))
        assertNull(parseCanvasExternalUrl("https://example.com/has space"))
        assertNull(parseCanvasExternalUrl("https://example.com/\nfoo"))
        assertNull(parseCanvasExternalUrl("file:///etc/passwd"))

        val longUrl = "https://example.com/" + "a".repeat(320)
        val preview = formatCanvasExternalLinkPreview(longUrl)
        assertEquals(301, preview.length)
        assertTrue(preview.endsWith("…"))
        assertEquals("https://example.com", formatCanvasExternalLinkPreview("https://example.com"))

        // Anti-swap: once a confirmation dialog is open, subsequent requests do not replace its target.
        assertEquals("https://first.example/", enqueuePendingCanvasExternalUrl(null, "https://first.example/"))
        assertEquals(
            "https://first.example/",
            enqueuePendingCanvasExternalUrl("https://first.example/", "https://second.example/"),
        )
    }

    @Test
    fun aCanvasStartsTheAgentOnlyJustAfterItWasUsed() {
        assertFalse(canvasActionAllowed(nowMs = 1_000, lastTouchMs = null, usedOtherwise = false))
        assertTrue(canvasActionAllowed(nowMs = 1_000, lastTouchMs = 1_000, usedOtherwise = false))
        assertTrue(canvasActionAllowed(nowMs = 6_000, lastTouchMs = 1_000, usedOtherwise = false))
        assertFalse(canvasActionAllowed(nowMs = 6_001, lastTouchMs = 1_000, usedOtherwise = false))
        assertTrue(canvasActionAllowed(nowMs = 60_000, lastTouchMs = null, usedOtherwise = true))
    }
}
