package dev.rei.android.feature.media

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.net.Uri
import android.os.Build
import androidx.exifinterface.media.ExifInterface
import dev.rei.android.data.MaxUploadBytes
import dev.rei.android.data.MediaPreset
import dev.rei.android.data.offline.OfflinePaths
import dev.rei.android.data.offline.SourceDocument
import dev.rei.android.data.offline.StagedFile
import dev.rei.android.data.offline.deleteQuietly
import dev.rei.android.data.offline.readSourceDocument
import dev.rei.android.data.offline.safeFileName
import dev.rei.android.data.offline.stageUri
import java.io.File
import java.io.FileOutputStream
import java.util.UUID
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okio.buffer
import okio.sink

/** How one capture should be staged. The share sheet can override the device default per item. */
data class StageOptions(
    val preset: MediaPreset,
    val stripGps: Boolean,
    val displayName: String? = null,
    val mimeType: String? = null,
)

/**
 * Stages a source URI into the private outbox. Photos are oriented, optionally downscaled and re-encoded before upload;
 * everything else is a bounded byte-for-byte copy. A 256 px thumbnail is written for every raster image so grids and the
 * DocumentsProvider can draw before the upload finishes.
 */
class MediaPreprocessor(private val context: Context, private val paths: OfflinePaths) {
    suspend fun stage(uri: Uri, options: StageOptions): StagedFile = withContext(Dispatchers.IO) {
        paths.prepare()
        val source = context.readSourceDocument(uri, options.displayName ?: "attachment")
        val displayName = (options.displayName ?: source.displayName).safeFileName()
        val mimeType = options.mimeType ?: source.mimeType
        if (source.sizeBytes != null && source.sizeBytes > MaxUploadBytes) throw tooLarge()
        val localId = UUID.randomUUID().toString()
        if (!isRaster(mimeType)) {
            val destination = File(paths.staging, "$localId-$displayName")
            context.stageUri(uri, destination)
            return@withContext StagedFile(destination, displayName, mimeType)
        }
        stageImage(uri, localId, displayName, mimeType, options)
    }

    private fun stageImage(uri: Uri, localId: String, displayName: String, mimeType: String, options: StageOptions): StagedFile {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        context.contentResolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, bounds) }
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) {
            val fallback = File(paths.staging, "$localId-$displayName")
            context.stageUriBlocking(uri, fallback)
            return StagedFile(fallback, displayName, mimeType)
        }
        val exif = readExif(uri)
        val maxEdge = options.preset.longEdge
        val needsScale = maxEdge != null && maxOf(bounds.outWidth, bounds.outHeight) > maxEdge
        val original = File(paths.staging, "$localId-$displayName")
        context.stageUriBlocking(uri, original)
        val stripLocation = options.stripGps
        // Decoding keeps one frame, so an animation goes as it is.
        if ((options.preset == MediaPreset.Original && !needsScale) || isAnimatedWebp(original.head(WebpHeaderBytes))) {
            if (stripLocation && !stripGps(original)) throw gpsStripFailed()
            createThumbnail(uri, localId, exif)
            return StagedFile(original, displayName, mimeType, thumbnailPath = thumbnailPath(localId), isImage = true)
        }

        val bitmap = try {
            decode(uri, bounds, maxEdge)
        } catch (_: OutOfMemoryError) {
            null
        } ?: run {
            if (stripLocation && !stripGps(original)) throw gpsStripFailed()
            createThumbnail(uri, localId, exif)
            return StagedFile(original, displayName, mimeType, thumbnailPath = thumbnailPath(localId), isImage = true)
        }
        val oriented = try {
            orient(bitmap, exif)
        } catch (_: OutOfMemoryError) {
            bitmap
        }
        if (oriented != bitmap) bitmap.recycle()
        val webp = Build.VERSION.SDK_INT >= Build.VERSION_CODES.R
        val extension = if (webp) "webp" else "jpg"
        val encoded = File(paths.staging, "$localId-${displayName.substringBeforeLast('.')}.$extension")
        val format = if (webp) Bitmap.CompressFormat.WEBP_LOSSY else Bitmap.CompressFormat.JPEG
        val compressed = FileOutputStream(encoded).use { output -> oriented.compress(format, options.preset.quality, output) }
        // A re-encode that grew the file helps nobody: keep the original bytes instead.
        val keepOriginal = !compressed || encoded.length() == 0L || encoded.length() >= original.length()
        val finalFile: File
        val finalMime: String
        val finalName: String
        if (keepOriginal) {
            encoded.deleteQuietly()
            if (stripLocation && !stripGps(original)) throw gpsStripFailed()
            finalFile = original
            finalMime = mimeType
            finalName = displayName
        } else {
            original.deleteQuietly()
            applyMetadata(encoded, exif, stripLocation)
            if (stripLocation && hasGps(encoded)) throw gpsStripFailed()
            finalFile = encoded
            finalMime = if (webp) "image/webp" else "image/jpeg"
            finalName = displayName.substringBeforeLast('.') + "." + extension
        }
        writeThumbnail(oriented, localId)
        oriented.recycle()
        return StagedFile(finalFile, finalName, finalMime, thumbnailPath = thumbnailPath(localId), isImage = true)
    }

    private fun readExif(uri: Uri): ExifInfo = try {
        context.contentResolver.openInputStream(uri)?.use { input ->
            val exif = ExifInterface(input)
            ExifInfo(
                orientation = exif.getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL),
                dateTimeOriginal = exif.getAttribute(ExifInterface.TAG_DATETIME_ORIGINAL),
                make = exif.getAttribute(ExifInterface.TAG_MAKE),
                model = exif.getAttribute(ExifInterface.TAG_MODEL),
                gps = GpsTags.mapNotNull { tag -> exif.getAttribute(tag)?.let { tag to it } }.toMap(),
            )
        } ?: ExifInfo()
    } catch (_: Exception) {
        ExifInfo()
    }

    private fun decode(uri: Uri, bounds: BitmapFactory.Options, maxEdge: Int?): Bitmap? {
        val options = BitmapFactory.Options().apply {
            inSampleSize = sampleSize(bounds.outWidth, bounds.outHeight, maxEdge)
            inPreferredConfig = Bitmap.Config.ARGB_8888
        }
        val decoded = context.contentResolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, options) } ?: return null
        val target = maxEdge ?: return decoded
        val (width, height) = scaledSize(decoded.width, decoded.height, target)
        if (width == decoded.width && height == decoded.height) return decoded
        val scaled = Bitmap.createScaledBitmap(decoded, width, height, true)
        if (scaled != decoded) decoded.recycle()
        return scaled
    }

    private fun orient(bitmap: Bitmap, exif: ExifInfo): Bitmap {
        val matrix = Matrix()
        when (exif.orientation) {
            ExifInterface.ORIENTATION_ROTATE_90 -> matrix.postRotate(90f)
            ExifInterface.ORIENTATION_ROTATE_180 -> matrix.postRotate(180f)
            ExifInterface.ORIENTATION_ROTATE_270 -> matrix.postRotate(270f)
            ExifInterface.ORIENTATION_FLIP_HORIZONTAL -> matrix.postScale(-1f, 1f)
            ExifInterface.ORIENTATION_FLIP_VERTICAL -> matrix.postScale(1f, -1f)
            ExifInterface.ORIENTATION_TRANSPOSE -> {
                matrix.postRotate(90f)
                matrix.postScale(-1f, 1f)
            }
            ExifInterface.ORIENTATION_TRANSVERSE -> {
                matrix.postRotate(270f)
                matrix.postScale(-1f, 1f)
            }
        }
        if (matrix.isIdentity) return bitmap
        return Bitmap.createBitmap(bitmap, 0, 0, bitmap.width, bitmap.height, matrix, true)
    }

    private fun applyMetadata(file: File, source: ExifInfo, stripLocation: Boolean) {
        runCatching {
            val exif = ExifInterface(file.absolutePath)
            exif.setAttribute(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL.toString())
            source.dateTimeOriginal?.let { exif.setAttribute(ExifInterface.TAG_DATETIME_ORIGINAL, it) }
            source.make?.let { exif.setAttribute(ExifInterface.TAG_MAKE, it) }
            source.model?.let { exif.setAttribute(ExifInterface.TAG_MODEL, it) }
            if (stripLocation) clearGps(exif) else source.gps.forEach { (tag, value) -> exif.setAttribute(tag, value) }
            exif.saveAttributes()
        }
    }

    /** True when the file no longer carries a latitude or longitude. */
    private fun stripGps(file: File): Boolean = runCatching {
        // ExifInterface cannot write HEIF/AVIF metadata. Files without GPS tags need no rewrite at all.
        if (!hasGps(file)) return true
        val exif = ExifInterface(file.absolutePath)
        clearGps(exif)
        exif.saveAttributes()
        !hasGps(file)
    }.getOrDefault(false)

    private fun hasGps(file: File): Boolean = runCatching {
        val exif = ExifInterface(file.absolutePath)
        exif.getAttribute(ExifInterface.TAG_GPS_LATITUDE) != null || exif.getAttribute(ExifInterface.TAG_GPS_LONGITUDE) != null
    }.getOrDefault(false)

    private fun gpsStripFailed() = dev.rei.android.ui.ReiInputException(dev.rei.android.ui.UiText.Resource(dev.rei.android.R.string.media_gps_strip_failed))

    private fun clearGps(exif: ExifInterface) {
        GpsTags.forEach { exif.setAttribute(it, null) }
    }

    private fun createThumbnail(uri: Uri, localId: String, exif: ExifInfo) {
        val bitmap = try {
            decode(uri, BitmapFactory.Options().apply {
                inJustDecodeBounds = true
                context.contentResolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, this) }
            }, ThumbnailEdge)
        } catch (_: OutOfMemoryError) {
            null
        } ?: return
        val oriented = try {
            orient(bitmap, exif)
        } catch (_: OutOfMemoryError) {
            bitmap
        }
        writeThumbnail(oriented, localId)
        if (oriented != bitmap) bitmap.recycle()
        oriented.recycle()
    }

    private fun writeThumbnail(bitmap: Bitmap, localId: String) {
        runCatching {
            val (width, height) = scaledSize(bitmap.width, bitmap.height, ThumbnailEdge)
            val scaled = if (width == bitmap.width && height == bitmap.height) bitmap else Bitmap.createScaledBitmap(bitmap, width, height, true)
            FileOutputStream(File(paths.thumbs, "$localId.jpg")).use { output ->
                scaled.compress(Bitmap.CompressFormat.JPEG, 85, output)
            }
            if (scaled != bitmap) scaled.recycle()
        }
    }

    private fun File.head(bytes: Int): ByteArray = inputStream().use { input ->
        val buffer = ByteArray(bytes)
        var filled = 0
        while (filled < bytes) {
            val read = input.read(buffer, filled, bytes - filled)
            if (read < 0) break
            filled += read
        }
        buffer.copyOf(filled)
    }

    private fun thumbnailPath(localId: String) = File(paths.thumbs, "$localId.jpg").takeIf { it.isFile }?.absolutePath

    private fun Context.stageUriBlocking(uri: Uri, destination: File) {
        destination.parentFile?.mkdirs()
        val input = contentResolver.openInputStream(uri) ?: throw java.io.FileNotFoundException("Cannot read $uri")
        try {
            FileOutputStream(destination).sink().buffer().use { sink ->
                dev.rei.android.data.copyWithinLimit(input, sink, MaxUploadBytes)
            }
        } finally {
            runCatching { input.close() }
        }
    }

    private fun tooLarge() = dev.rei.android.data.ReiApiException(
        413,
        "attachment_too_large",
        "attachment_too_large",
        dev.rei.android.ui.UiText.Resource(dev.rei.android.R.string.upload_err_too_large),
    )

    private data class ExifInfo(
        val orientation: Int = ExifInterface.ORIENTATION_NORMAL,
        val dateTimeOriginal: String? = null,
        val make: String? = null,
        val model: String? = null,
        val gps: Map<String, String> = emptyMap(),
    )

    companion object {
        const val ThumbnailEdge = 256
        private val GpsTags = listOf(
            ExifInterface.TAG_GPS_LATITUDE,
            ExifInterface.TAG_GPS_LATITUDE_REF,
            ExifInterface.TAG_GPS_LONGITUDE,
            ExifInterface.TAG_GPS_LONGITUDE_REF,
            ExifInterface.TAG_GPS_ALTITUDE,
            ExifInterface.TAG_GPS_ALTITUDE_REF,
            ExifInterface.TAG_GPS_TIMESTAMP,
            ExifInterface.TAG_GPS_DATESTAMP,
            ExifInterface.TAG_GPS_SPEED,
            ExifInterface.TAG_GPS_SPEED_REF,
            ExifInterface.TAG_GPS_TRACK,
            ExifInterface.TAG_GPS_TRACK_REF,
            ExifInterface.TAG_GPS_IMG_DIRECTION,
            ExifInterface.TAG_GPS_IMG_DIRECTION_REF,
            ExifInterface.TAG_GPS_PROCESSING_METHOD,
            ExifInterface.TAG_GPS_AREA_INFORMATION,
            ExifInterface.TAG_GPS_DEST_LATITUDE,
            ExifInterface.TAG_GPS_DEST_LATITUDE_REF,
            ExifInterface.TAG_GPS_DEST_LONGITUDE,
            ExifInterface.TAG_GPS_DEST_LONGITUDE_REF,
            ExifInterface.TAG_GPS_DEST_BEARING,
            ExifInterface.TAG_GPS_DEST_BEARING_REF,
            ExifInterface.TAG_GPS_DEST_DISTANCE,
            ExifInterface.TAG_GPS_DEST_DISTANCE_REF,
        )

        fun isRaster(mimeType: String): Boolean = mimeType.lowercase() in setOf(
            "image/jpeg", "image/jpg", "image/png", "image/webp", "image/heic", "image/heif", "image/avif",
        )
    }
}

/** RIFF, size, WEBP, the VP8X chunk's name and size, and its first byte with the flags. */
const val WebpHeaderBytes = 21

/** Whether a file that starts with [header] is a WebP with the animation flag set. */
fun isAnimatedWebp(header: ByteArray): Boolean {
    fun tag(at: Int) = String(header, at, 4, Charsets.US_ASCII)
    return header.size >= WebpHeaderBytes && tag(0) == "RIFF" && tag(8) == "WEBP" && tag(12) == "VP8X" &&
        header[20].toInt() and 0x02 != 0
}

/** Longest-edge scaling that never upscales. */
fun scaledSize(width: Int, height: Int, maxEdge: Int): Pair<Int, Int> {
    val longest = maxOf(width, height)
    if (longest <= maxEdge || longest <= 0) return width to height
    val ratio = maxEdge.toDouble() / longest
    return maxOf(1, (width * ratio).toInt()) to maxOf(1, (height * ratio).toInt())
}

/** A power of two under-sample first, so decoding a 100 MP photo does not allocate the full bitmap. */
fun sampleSize(width: Int, height: Int, maxEdge: Int?): Int {
    if (maxEdge == null) return 1
    var sample = 1
    var longest = maxOf(width, height)
    while (longest / 2 >= maxEdge) {
        longest /= 2
        sample *= 2
    }
    return sample
}
