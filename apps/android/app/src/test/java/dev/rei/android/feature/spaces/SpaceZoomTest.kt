package dev.rei.android.feature.spaces

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SpaceZoomTest {
    @Test
    fun clampZoomOffsetKeepsZeroAtMinScaleOrEmptyViewport() {
        assertEquals(0f to 0f, clampZoomOffset(1f, 50f, -30f, 400f, 800f))
        assertEquals(0f to 0f, clampZoomOffset(2f, 50f, -30f, 0f, 800f))
        assertEquals(0f to 0f, clampZoomOffset(2f, 50f, -30f, 400f, 0f))
        assertEquals(0f to 0f, clampZoomOffset(Float.NaN, 50f, -30f, 400f, 800f))
    }

    @Test
    fun clampZoomOffsetBoundsToScaledViewportHalfOverflow() {
        // At 2x on a 400x800 viewport, maxX = 200 and maxY = 400.
        assertEquals(200f to -400f, clampZoomOffset(2f, 350f, -600f, 400f, 800f))
        assertEquals(42f to -18f, clampZoomOffset(2f, 42f, -18f, 400f, 800f))
    }

    @Test
    fun applyPinchZoomAnchorsCentroidAndEnforcesBounds() {
        // Pinching 2x centered at top-left (0, 0) on a 400x800 viewport shifts content toward (+200, +400).
        val zoomed = applyPinchZoom(
            current = SpaceZoomTransform(),
            zoomChange = 2f,
            panX = 0f,
            panY = 0f,
            centroidX = 0f,
            centroidY = 0f,
            viewportWidth = 400f,
            viewportHeight = 800f,
        )
        assertEquals(2f, zoomed.scale, 0.001f)
        assertEquals(200f, zoomed.offsetX, 0.01f)
        assertEquals(400f, zoomed.offsetY, 0.01f)
        assertTrue(zoomed.isZoomed)
        assertEquals(200, zoomed.percent)

        // Zooming past max clamps to SpaceMaxZoom; zooming back to <= 1.01 snaps cleanly to 1x.
        val maxZoom = applyPinchZoom(zoomed, 5f, 0f, 0f, 200f, 400f, 400f, 800f)
        assertEquals(SpaceMaxZoom, maxZoom.scale, 0.001f)

        val reset = applyPinchZoom(zoomed, 0.4f, 15f, -20f, 200f, 400f, 400f, 800f)
        assertEquals(SpaceZoomTransform(), reset)
        assertFalse(reset.isZoomed)
    }

    @Test
    fun applyPanIsNoOpAtDefaultZoomAndClampedWhenZoomed() {
        val base = SpaceZoomTransform()
        assertEquals(base, applyPan(base, 40f, -40f, 400f, 800f))

        val zoomed = SpaceZoomTransform(scale = 2f, offsetX = 50f, offsetY = -100f)
        val moved = applyPan(zoomed, 500f, -500f, 400f, 800f)
        assertEquals(200f, moved.offsetX, 0.01f)
        assertEquals(-400f, moved.offsetY, 0.01f)
    }

    @Test
    fun stepZoomIncrementsDecrementsAndSnapsBackToDefault() {
        var current = SpaceZoomTransform()
        current = stepZoom(current, zoomIn = true, viewportWidth = 400f, viewportHeight = 800f)
        assertEquals(1.25f, current.scale, 0.001f)
        assertEquals(125, current.percent)

        current = stepZoom(current, zoomIn = true, viewportWidth = 400f, viewportHeight = 800f)
        assertEquals(1.5625f, current.scale, 0.001f)

        // Clamps to maxScale.
        val maxed = stepZoom(SpaceZoomTransform(scale = 3.8f, offsetX = 120f, offsetY = -80f), true, 400f, 800f)
        assertEquals(SpaceMaxZoom, maxed.scale, 0.001f)

        // Stepping down below 1.04 snaps cleanly back to 1.0 with zero offset.
        val backToBase = stepZoom(SpaceZoomTransform(scale = 1.25f, offsetX = 25f, offsetY = -10f), false, 400f, 800f)
        assertEquals(SpaceZoomTransform(), backToBase)
    }

    @Test
    fun canvasZoomRatioNormalizesAndClampsAgainstBaseScale() {
        assertEquals(1f, canvasZoomRatio(3f, 3f), 0.001f)
        assertEquals(2.5f, canvasZoomRatio(7.5f, 3f), 0.001f)
        assertEquals(SpaceCanvasMaxZoom, canvasZoomRatio(24f, 3f), 0.001f)
        assertEquals(SpaceMinZoom, canvasZoomRatio(1.5f, 3f), 0.001f)
        assertEquals(SpaceMinZoom, canvasZoomRatio(0f, 3f), 0.001f)
        assertEquals(SpaceMinZoom, canvasZoomRatio(3f, 0f), 0.001f)
        assertEquals(SpaceMinZoom, canvasZoomRatio(Float.NaN, 3f), 0.001f)
    }
}
