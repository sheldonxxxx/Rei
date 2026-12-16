package dev.rei.android.ui.components.chat

import dev.rei.android.data.ReiApiException
import dev.rei.android.data.SpaceStaleRevisionException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SurfaceSpaceTest {
    @Test
    fun parsesOnlySafeFileUris() {
        assertEquals(SurfaceFileRef("abc_DEF-123", null), parseSurfaceFileUri("file:abc_DEF-123"))
        assertEquals(SurfaceFileRef("abc", "v2"), parseSurfaceFileUri(" file:abc@v2 "))
        assertNull(parseSurfaceFileUri("https://example.com/a.png"))
        assertNull(parseSurfaceFileUri("http://example.com/a.png"))
        assertNull(parseSurfaceFileUri("file:"))
        assertNull(parseSurfaceFileUri("file:a/b"))
        assertNull(parseSurfaceFileUri("file:a@"))
        assertNull(parseSurfaceFileUri("file:a@b@c"))
        assertNull(parseSurfaceFileUri("file:a b"))
        assertNull(parseSurfaceFileUri("file:a.b"))
        assertNull(parseSurfaceFileUri("file:a?x=1"))
        assertNull(parseSurfaceFileUri("file:a#x"))
        assertNull(parseSurfaceFileUri("FILE:abc"))
        assertTrue(isSurfaceDisplayUrl("https://example.com/a.png"))
        assertTrue(isSurfaceDisplayUrl("file:abc"))
        assertTrue(isSurfaceDisplayUrl("file:abc@v1"))
        assertFalse(isSurfaceDisplayUrl("http://example.com/a.png"))
        assertFalse(isSurfaceDisplayUrl("data:image/png;base64,xxx"))
        assertFalse(isSurfaceDisplayUrl("file:a/b"))
        assertFalse(isSurfaceDisplayUrl(null))
    }

    @Test
    fun extractsFirstLinesWhenNoSectionIsRequested() {
        val body = "line one\r\nline two\nline three\nline four"
        assertEquals("line one\nline two", extractPageSection(body, null, 2))
        assertEquals("line one\nline two", extractPageSection(body, "   ", 2))
        assertEquals("line one\nline two\nline three\nline four", extractPageSection(body, null, 14))
    }

    @Test
    fun extractsMatchingHeadingSectionUpToMaxLines() {
        val body = "Intro line\r\n\r\n##   Goals  \r\nFirst goal\r\n### Detail\r\nMore detail\r\n## Next\r\nOther section"
        assertEquals("##   Goals  \nFirst goal\n### Detail", extractPageSection(body, "goals", 3))
        assertEquals(
            "##   Goals  \nFirst goal\n### Detail\nMore detail",
            extractPageSection(body, "GOAL", 10),
        )
        assertEquals("##   Goals  ", extractPageSection(body, "goals", 1))
    }

    @Test
    fun missingSectionFallsBackToTheTopOfThePage() {
        val body = "# Title\nBody\n## Other\nMore"
        assertEquals("# Title\nBody", extractPageSection(body, "Nope", 2))
        assertEquals("# Title\nBody\n## Other\nMore", extractPageSection(body, "Nope", 14))
    }

    @Test
    fun sectionStopsAtSameOrHigherHeadingButKeepsDeeperOnes() {
        val body = "# Top\n## Sub\n### Deep\nText\n## Sibling\nStop\n# End\nAfter"
        assertEquals("# Top\n## Sub\n### Deep\nText\n## Sibling\nStop", extractPageSection(body, "Top", 20))
        assertEquals("## Sub\n### Deep\nText", extractPageSection(body, "Sub", 20))
    }

    @Test
    fun boardMovePathAndToneNormalization() {
        assertEquals("/items/0/columnId", surfaceChildPath("/items", "0/columnId"))
        assertEquals("/items/0/columnId", surfaceChildPath("/items/", "/0/columnId"))
        assertEquals("/0/columnId", surfaceChildPath("/", "0/columnId"))
        assertEquals("positive", normalizeSurfaceTone(" positive "))
        assertEquals("attention", normalizeSurfaceTone("attention"))
        assertEquals("negative", normalizeSurfaceTone("negative"))
        assertEquals("neutral", normalizeSurfaceTone("neutral"))
        assertEquals("neutral", normalizeSurfaceTone("loud"))
        assertEquals("neutral", normalizeSurfaceTone("Positive"))
    }

    @Test
    fun staleRevisionErrorsMapToTheRefreshMessage() {
        val stale = "This changed since you saw it. Refresh and try again."
        val fallback = "Could not send this action."
        assertEquals(stale, surfaceFailureMessage(ReiApiException(409, "stale_revision", "conflict"), stale, fallback))
        assertEquals(stale, surfaceFailureMessage(ReiApiException(400, "stale_surface", "conflict"), stale, fallback))
        assertEquals(stale, surfaceFailureMessage(SpaceStaleRevisionException(), stale, fallback))
        assertEquals(stale, surfaceFailureMessage(IllegalStateException(stale), stale, fallback))
        assertEquals("boom", surfaceFailureMessage(IllegalStateException("boom"), stale, fallback))
        assertEquals(fallback, surfaceFailureMessage(IllegalStateException(), stale, fallback))
    }
}
