package dev.rei.android.feature.media

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class MediaMathTest {
    @Test
    fun longEdgeScalingNeverUpscales() {
        assertEquals(2048 to 1365, scaledSize(4000, 2667, 2048))
        assertEquals(100 to 50, scaledSize(100, 50, 2048))
        assertEquals(1 to 1, scaledSize(1, 1, 1280))
    }

    @Test
    fun sampleSizeHalvesUntilTheTargetFits() {
        assertEquals(1, sampleSize(2000, 1000, 2048))
        assertEquals(2, sampleSize(4096, 2000, 2048))
        assertEquals(4, sampleSize(8192, 4000, 2048))
        assertEquals(1, sampleSize(8000, 6000, null))
    }

    @Test
    fun onlyDecodableRasterImagesAreReencoded() {
        assertEquals(true, MediaPreprocessor.isRaster("image/jpeg"))
        assertEquals(true, MediaPreprocessor.isRaster("IMAGE/WEBP"))
        assertEquals(false, MediaPreprocessor.isRaster("image/gif"))
        assertEquals(false, MediaPreprocessor.isRaster("application/pdf"))
    }

    @Test
    fun animatedWebpIsToldFromAStillOne() {
        fun webp(chunk: String, flags: Int) = "RIFF".toByteArray() + ByteArray(4) + "WEBP$chunk".toByteArray() + ByteArray(4) + flags.toByte()
        assertTrue(isAnimatedWebp(webp("VP8X", 0x02)))
        assertTrue(isAnimatedWebp(webp("VP8X", 0x12)))
        assertFalse(isAnimatedWebp(webp("VP8X", 0x10)))
        assertFalse(isAnimatedWebp(webp("VP8 ", 0x02)))
        assertFalse(isAnimatedWebp(ByteArray(0)))
        assertFalse(isAnimatedWebp(ByteArray(WebpHeaderBytes)))
    }
}
