package dev.rei.android.feature.media

import android.graphics.Bitmap
import android.graphics.Color
import android.net.Uri
import androidx.exifinterface.media.ExifInterface
import androidx.test.platform.app.InstrumentationRegistry
import dev.rei.android.data.MediaPreset
import dev.rei.android.data.offline.OfflinePaths
import java.io.File
import java.io.FileOutputStream
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Device-side check that staging rewrites orientation and removes location tags from the uploaded bytes. */
class MediaPreprocessorTest {

    @Test
    fun originalKeepsTheExactBytesWhenLocationStrippingIsOff() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val source = File(context.cacheDir, "rei-original-${System.nanoTime()}.jpg")
        val bitmap = Bitmap.createBitmap(64, 48, Bitmap.Config.ARGB_8888)
        bitmap.eraseColor(Color.rgb(20, 100, 180))
        FileOutputStream(source).use { bitmap.compress(Bitmap.CompressFormat.JPEG, 90, it) }
        bitmap.recycle()
        val expected = source.readBytes()
        val paths = OfflinePaths(context).also { it.prepare() }

        val staged = MediaPreprocessor(context, paths).stage(
            Uri.fromFile(source),
            StageOptions(preset = MediaPreset.Original, stripGps = false, mimeType = "image/jpeg"),
        )

        assertTrue(expected.contentEquals(staged.file.readBytes()))
        source.delete()
        staged.file.delete()
        staged.thumbnailPath?.let(::File)?.delete()
        Unit
    }

    @Test
    fun compactDownscalesToTheSmallerLongEdge() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val source = File(context.cacheDir, "rei-compact-${System.nanoTime()}.png")
        val random = kotlin.random.Random(7)
        val bitmap = Bitmap.createBitmap(2000, 1000, Bitmap.Config.ARGB_8888)
        bitmap.setPixels(IntArray(2000 * 1000) { random.nextInt() or Color.BLACK }, 0, 2000, 0, 0, 2000, 1000)
        FileOutputStream(source).use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
        bitmap.recycle()
        val paths = OfflinePaths(context).also { it.prepare() }

        val staged = MediaPreprocessor(context, paths).stage(
            Uri.fromFile(source),
            StageOptions(preset = MediaPreset.Compact, stripGps = true, mimeType = "image/png"),
        )

        val bounds = android.graphics.BitmapFactory.Options().apply { inJustDecodeBounds = true }
        android.graphics.BitmapFactory.decodeFile(staged.file.absolutePath, bounds)
        assertEquals(1280, maxOf(bounds.outWidth, bounds.outHeight))
        source.delete()
        staged.file.delete()
        staged.thumbnailPath?.let(::File)?.delete()
        Unit
    }

    @Test
    fun orientationAndGpsAreFixedForBalancedUploads() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val source = File(context.cacheDir, "rei-exif-source-${System.nanoTime()}.png")
        val bitmap = Bitmap.createBitmap(3000, 1500, Bitmap.Config.ARGB_8888)
        val random = kotlin.random.Random(42)
        val pixels = IntArray(3000 * 1500) { random.nextInt() or Color.BLACK }
        bitmap.setPixels(pixels, 0, 3000, 0, 0, 3000, 1500)
        FileOutputStream(source).use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
        bitmap.recycle()
        ExifInterface(source.absolutePath).apply {
            setAttribute(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_ROTATE_90.toString())
            setAttribute(ExifInterface.TAG_GPS_LATITUDE, "51/1")
            setAttribute(ExifInterface.TAG_GPS_LATITUDE_REF, "N")
            setAttribute(ExifInterface.TAG_GPS_LONGITUDE, "0/1")
            setAttribute(ExifInterface.TAG_GPS_LONGITUDE_REF, "W")
            saveAttributes()
        }
        val paths = OfflinePaths(context).also { it.prepare() }
        val options = android.graphics.BitmapFactory.Options().apply { inJustDecodeBounds = true }
        android.graphics.BitmapFactory.decodeFile(source.absolutePath, options)
        assertEquals(3000, options.outWidth)

        val staged = MediaPreprocessor(context, paths).stage(
            Uri.fromFile(source),
            StageOptions(preset = MediaPreset.Balanced, stripGps = true, mimeType = "image/png"),
        )

        val exif = ExifInterface(staged.file.absolutePath)
        assertEquals(ExifInterface.ORIENTATION_NORMAL, exif.getAttributeInt(ExifInterface.TAG_ORIENTATION, -1))
        assertNull(exif.getAttribute(ExifInterface.TAG_GPS_LATITUDE))
        assertNull(exif.getAttribute(ExifInterface.TAG_GPS_LONGITUDE))
        val output = android.graphics.BitmapFactory.Options().apply { inJustDecodeBounds = true }
        android.graphics.BitmapFactory.decodeFile(staged.file.absolutePath, output)
        assertEquals(1024, output.outWidth)
        assertEquals(2048, output.outHeight)
        assertTrue(staged.thumbnailPath?.let { File(it).isFile } == true)
        source.delete()
        staged.file.delete()
        staged.thumbnailPath?.let(::File)?.delete()
        Unit
    }
}
