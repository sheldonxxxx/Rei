package dev.rei.android.feature.widgets

import dev.rei.android.data.SpaceDetail
import dev.rei.android.data.SpaceStatus
import dev.rei.android.data.SpaceSummary
import dev.rei.android.data.SpaceViewKind
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class CanvasWidgetSnapshotterTest {
    private fun sampleDetail(
        canvasHtml: String = "<div class='card'>Hello</div>",
        dataModel: JsonObject = buildJsonObject { put("count", 42) },
        revision: Int = 3,
        allowCdn: Boolean = false,
        title: String = "My Canvas",
    ) = SpaceDetail(
        space = SpaceSummary(
            id = "spc_test123",
            title = title,
            description = "",
            tags = emptyList(),
            status = SpaceStatus.Active,
            pinned = true,
            pinScheduleJson = null,
            viewKind = SpaceViewKind.Canvas,
            canvasAllowCdn = allowCdn,
            canvasCdnHosts = emptyList(),
            revision = revision,
            lastViewedRevision = revision - 1,
            hasUnreadChanges = true,
            taint = emptyList(),
            pairedAgentId = null,
            pairedSessionId = null,
            createdAt = 100L,
            updatedAt = 200L,
            trashedAt = null,
        ),
        catalogId = "rei/catalog/1",
        protocolVersion = "1.0",
        components = emptyList(),
        dataModel = dataModel,
        canvasHtml = canvasHtml,
        fallback = "",
        revisions = emptyList(),
        feeds = emptyList(),
    )

    @Test
    fun buildHtmlWrapsFragmentWithTokensAndReadonlyBridge() {
        val detail = sampleDetail(
            canvasHtml = "<div id='app'>Hi</div>",
            dataModel = buildJsonObject {
                put("label", "Ship <script>")
                put("lineBreak", "a\u2028b\u2029c")
            },
            revision = 7,
        )

        val light = buildCanvasWidgetSnapshotHtml(detail, darkTheme = false)
        assertTrue(light.startsWith("<!doctype html><html data-scheme=\"light\">"))
        assertTrue(light.contains("--background:#f7f5f1;"))
        assertTrue(light.contains("--card:#fffefc;"))
        assertTrue(light.contains("--bg-elevated:var(--card);"))
        assertTrue(light.contains("::-webkit-scrollbar{display:none;}"))
        assertTrue(light.contains("revision:7"))
        assertTrue(light.contains("window.rei="))
        assertTrue(light.contains("\\u003cscript>"))
        assertFalse(light.contains("Ship <script>"))
        assertTrue(light.contains("\\u2028"))
        assertTrue(light.contains("\\u2029"))
        assertTrue(light.contains("<div id='app'>Hi</div>"))

        val dark = buildCanvasWidgetSnapshotHtml(detail, darkTheme = true)
        assertTrue(dark.startsWith("<!doctype html><html data-scheme=\"dark\">"))
        assertTrue(dark.contains("--background:#1c1a19;"))
        assertTrue(dark.contains("--card:#302c29;"))
        assertTrue(dark.contains("color-scheme:dark;"))
    }

    @Test
    fun buildHtmlPreservesExistingHeadAndUpdatesSchemeAttribute() {
        val html = "<!doctype html><html lang=\"en\" data-scheme=\"light\"><head><title>Custom</title></head><body><h1>Dash</h1></body></html>"
        val rendered = buildCanvasWidgetSnapshotHtml(sampleDetail(canvasHtml = html), darkTheme = true)

        assertTrue(rendered.contains("<html lang=\"en\" data-scheme=\"dark\">"))
        assertTrue(rendered.contains("<title>Custom</title>"))
        assertTrue(rendered.contains("id=\"rei-theme-tokens\""))
        assertTrue(rendered.contains("<h1>Dash</h1>"))
    }

    @Test
    fun buildHtmlInjectsHeadWhenOnlyHtmlTagExists() {
        val html = "<html><body><p>Body only</p></body></html>"
        val rendered = buildCanvasWidgetSnapshotHtml(sampleDetail(canvasHtml = html), darkTheme = false)

        assertTrue(rendered.contains("<html data-scheme=\"light\">"))
        assertTrue(rendered.contains("<head><meta name=\"viewport\""))
        assertTrue(rendered.contains("<p>Body only</p>"))
    }

    @Test
    fun fingerprintChangesWithHtmlDataRevisionOrCdn() {
        val base = canvasSnapshotFingerprint(sampleDetail())
        assertEquals(16, base.length)
        assertEquals(base, canvasSnapshotFingerprint(sampleDetail()))

        assertNotEquals(base, canvasSnapshotFingerprint(sampleDetail(canvasHtml = "<div>Changed</div>")))
        assertNotEquals(base, canvasSnapshotFingerprint(sampleDetail(dataModel = buildJsonObject { put("count", 99) })))
        assertNotEquals(base, canvasSnapshotFingerprint(sampleDetail(revision = 4)))
        assertNotEquals(base, canvasSnapshotFingerprint(sampleDetail(allowCdn = true)))
    }

    @Test
    fun canvasBodyViewportDpQuantizesAndClamps() {
        val tall = canvasBodyViewportDp(360f, 640f)
        assertEquals(344, tall.widthDp)
        assertEquals(568, tall.heightDp)
        assertEquals("344x568", tall.key)

        val medium = canvasBodyViewportDp(360.38f, 344f)
        assertEquals(344, medium.widthDp)
        assertEquals(272, medium.heightDp)

        val landscape = canvasBodyViewportDp(360f, 208f)
        assertEquals(344, landscape.widthDp)
        assertEquals(136, landscape.heightDp)

        val tiny = canvasBodyViewportDp(80f, 90f)
        assertEquals(120, tiny.widthDp)
        assertEquals(80, tiny.heightDp)

        val huge = canvasBodyViewportDp(1000f, 1500f)
        assertEquals(720, huge.widthDp)
        assertEquals(960, huge.heightDp)
    }

    @Test
    fun selectAspectCompatibleSnapshotNameRejectsWrongOrientation() {
        val wideStrip = "sp-trip_dark_608x80_a15982331a3a68c6.png" to 2000L
        val olderPortrait = "sp-trip_dark_344x272_a15982331a3a68c6.png" to 1000L
        val portraitTarget = CanvasViewportDp(344, 568)

        assertNull(selectAspectCompatibleSnapshotName(listOf(wideStrip), portraitTarget))

        val tallerPortrait = "sp-trip_dark_344x480_a15982331a3a68c6.png" to 900L
        assertEquals(
            tallerPortrait.first,
            selectAspectCompatibleSnapshotName(listOf(wideStrip, olderPortrait, tallerPortrait), portraitTarget),
        )
    }

    @Test
    fun picturesOfEverySizeInUseAreKept() {
        fun name(size: String) = "spc_dark_${size}_0123456789abcdef.png"
        val inUse = (1..6).map { "${it * 120}x200" }
        val spare = (1..6).map { "${it * 120}x400" }
        // Newest first: the sizes in use are the oldest, so a plain count would delete them.
        val drop = snapshotsToDrop((spare + inUse).map(::name), inUse.toSet())
        assertEquals(spare.drop(4).map(::name), drop)
    }
}
