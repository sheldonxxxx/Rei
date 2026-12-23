package dev.rei.android.data.offline

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.graphics.asImageBitmap
import java.io.File
import java.io.FileOutputStream

/** Disk-backed LRU cache for Library image thumbnails, stored inside `rei_thumbs`. */
class ThumbnailDiskCache(private val root: File, private val maxBytes: Long = DefaultMaxBytes) {
    fun fileFor(fileId: String, versionId: String): File {
        root.mkdirs()
        val safeFile = fileId.safeFileName("file")
        val safeVersion = versionId.safeFileName("v")
        return File(root, "thumb_${safeFile}_${safeVersion}.jpg")
    }

    fun read(fileId: String, versionId: String): ImageBitmap? {
        val file = fileFor(fileId, versionId)
        if (!file.isFile) return null
        val bitmap = runCatching { BitmapFactory.decodeFile(file.absolutePath)?.asImageBitmap() }.getOrNull()
        if (bitmap != null) {
            runCatching { file.setLastModified(System.currentTimeMillis()) }
        }
        return bitmap
    }

    fun write(fileId: String, versionId: String, bitmap: ImageBitmap) {
        val target = fileFor(fileId, versionId)
        val part = File(target.parentFile, "${target.name}.part")
        runCatching {
            FileOutputStream(part).use { out ->
                bitmap.asAndroidBitmap().compress(Bitmap.CompressFormat.JPEG, 85, out)
            }
            if (!part.renameTo(target)) {
                part.copyTo(target, overwrite = true)
                part.deleteQuietly()
            }
            trim(keep = target)
        }.onFailure {
            part.deleteQuietly()
        }
    }

    fun trim(keep: File? = null) {
        val files = root.listFiles()
            ?.filter { it.isFile && it.name.startsWith("thumb_") && !it.name.endsWith(".part") }
            ?: return
        var total = files.sumOf { it.length() }
        if (total <= maxBytes) return
        for (file in files.filter { it != keep }.sortedBy { it.lastModified() }) {
            if (total <= maxBytes) break
            val size = file.length()
            if (file.delete()) total -= size
        }
    }

    companion object {
        const val DefaultMaxBytes = 30L * 1024 * 1024
    }
}
