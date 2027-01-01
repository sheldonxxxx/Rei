package dev.rei.android.data.offline

import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import dev.rei.android.data.MaxUploadBytes
import dev.rei.android.data.copyWithinLimit
import java.io.File
import java.io.FileOutputStream
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okio.buffer
import okio.sink

/** The private directories that outlive an Activity but never an account. */
class OfflinePaths(context: Context) {
    private val appContext = context.applicationContext
    val staging: File = File(appContext.filesDir, "rei_staging")
    val thumbs: File = File(appContext.cacheDir, "rei_thumbs")
    val driveCache: File = File(appContext.cacheDir, "rei_drive_cache")
    /** Long unsaved text of an open editor ([LongDrafts]). */
    val drafts: File = File(appContext.noBackupFilesDir, "rei_drafts")

    fun prepare() {
        staging.mkdirs()
        thumbs.mkdirs()
        driveCache.mkdirs()
    }

    fun purge() {
        listOf(staging, thumbs, driveCache, drafts).forEach { it.deleteRecursively() }
    }

    /** Removes captures no chat accepted, old thumbnails and drafts nobody came back to; queued uploads are referenced by outbox rows. */
    fun sweepStaging(keep: Set<String>, now: Long = System.currentTimeMillis(), maxAgeMs: Long = 7L * 24 * 60 * 60 * 1000) {
        for (folder in listOf(staging, thumbs, drafts)) {
            folder.listFiles()?.forEach { file ->
                if (file.isFile && file.absolutePath !in keep && now - file.lastModified() > maxAgeMs) file.deleteQuietly()
            }
        }
    }

    /** Clears read caches on disk (Drive cache, video cache, thumbnails) while keeping [keepPaths] untouched. */
    fun clearReadCaches(keepPaths: Set<String>, videoCacheDir: File? = null) {
        driveCache.listFiles()?.forEach { file ->
            if (file.isFile && file.absolutePath !in keepPaths) file.deleteQuietly()
        }
        thumbs.listFiles()?.forEach { file ->
            if (file.isFile && file.absolutePath !in keepPaths) file.deleteQuietly()
        }
        videoCacheDir?.listFiles()?.forEach { file ->
            if (file.isFile && file.absolutePath !in keepPaths) file.deleteQuietly()
        }
    }

    /** Approximate size of cached read data (SQLite DB files + Drive cache + thumbnails + video cache), excluding [keepPaths]. */
    fun readCacheSizeBytes(dbFile: File, keepPaths: Set<String>, videoCacheDir: File? = null): Long {
        var total = 0L
        for (suffix in listOf("", "-wal", "-shm")) {
            val file = File(dbFile.path + suffix)
            if (file.isFile) total += file.length()
        }
        for (dir in listOfNotNull(driveCache, thumbs, videoCacheDir)) {
            dir.listFiles()?.forEach { file ->
                if (file.isFile && file.absolutePath !in keepPaths) total += file.length()
            }
        }
        return total
    }
}

/** A display name and media type read from a content URI, before its bytes are staged. */
data class SourceDocument(val displayName: String, val mimeType: String, val sizeBytes: Long?)

fun Context.readSourceDocument(uri: Uri, fallbackName: String = "attachment"): SourceDocument {
    var name = fallbackName
    var size: Long? = null
    runCatching {
        contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { cursor ->
            if (cursor.moveToFirst()) {
                val nameIndex = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                val sizeIndex = cursor.getColumnIndex(OpenableColumns.SIZE)
                if (nameIndex >= 0) name = cursor.getString(nameIndex)?.takeIf { it.isNotBlank() } ?: name
                if (sizeIndex >= 0 && !cursor.isNull(sizeIndex)) size = cursor.getLong(sizeIndex)
            }
        }
    }
    val mime = runCatching { contentResolver.getType(uri) }.getOrNull()?.takeIf { it.isNotBlank() } ?: "application/octet-stream"
    return SourceDocument(name, mime, size)
}

/** Copies a source URI into private staging, enforcing the 1 GiB per-file limit as the bytes arrive. */
suspend fun Context.stageUri(uri: Uri, destination: File): File = withContext(Dispatchers.IO) {
    destination.parentFile?.mkdirs()
    val input = contentResolver.openInputStream(uri)
        ?: throw java.io.FileNotFoundException("Cannot read $uri")
    try {
        FileOutputStream(destination).sink().buffer().use { sink ->
            copyWithinLimit(input, sink, MaxUploadBytes)
        }
    } finally {
        runCatching { input.close() }
    }
    destination
}

fun File.deleteQuietly(): Boolean = runCatching { delete() }.getOrDefault(false)

fun String.safeFileName(fallback: String = "attachment"): String =
    replace(Regex("[\\p{Cntrl}/\\\\]"), "_").trim().takeIf { it.isNotBlank() && it != "." && it != ".." } ?: fallback

fun File.safeFileName(fallback: String = "attachment"): String = name.safeFileName(fallback)
