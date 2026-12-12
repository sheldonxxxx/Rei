package dev.rei.android.feature.drive

import java.io.File

/**
 * The 250 MiB read cache for the Virtual Drive. Last use is recorded by touching the file, so eviction keeps what the
 * person and their editors opened most recently. Staging is not part of this cache.
 */
class DriveCache(private val root: File) {
    fun prepare() {
        root.mkdirs()
    }

    fun fileFor(fileId: String, versionId: String): File {
        prepare()
        return File(root, "${fileId}_${versionId}")
    }

    fun touch(file: File) {
        runCatching { file.setLastModified(System.currentTimeMillis()) }
    }

    fun trim(keep: File? = null) {
        val files = root.listFiles()?.filter { it.isFile && !it.name.endsWith(".part") } ?: return
        var total = files.sumOf { it.length() }
        if (total <= MaxBytes) return
        for (file in files.filter { it != keep }.sortedBy { it.lastModified() }) {
            if (total <= MaxBytes) break
            val size = file.length()
            if (file.delete()) total -= size
        }
    }

    /** REI's Drive cache refuses a single file that could not fit, so eviction cannot empty itself for nothing. */
    fun fits(size: Long): Boolean = size in 0..MaxBytes

    companion object {
        const val MaxBytes = 250L * 1024 * 1024
    }
}
