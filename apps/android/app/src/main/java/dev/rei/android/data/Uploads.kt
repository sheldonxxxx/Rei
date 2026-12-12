package dev.rei.android.data

import android.content.ContentResolver
import android.net.Uri
import android.provider.OpenableColumns
import dev.rei.android.R
import dev.rei.android.ui.UiText
import okhttp3.MediaType
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.RequestBody
import okio.Buffer
import okio.BufferedSink
import okio.source

fun ContentResolver.uploadBody(uri: Uri, defaultFilename: String = "attachment"): Pair<String, RequestBody> {
    var filename = defaultFilename
    var size = -1L
    query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { cursor ->
        if (cursor.moveToFirst()) {
            val nameIndex = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
            val sizeIndex = cursor.getColumnIndex(OpenableColumns.SIZE)
            if (nameIndex >= 0) filename = cursor.getString(nameIndex)?.takeIf { it.isNotBlank() } ?: filename
            if (sizeIndex >= 0 && !cursor.isNull(sizeIndex)) size = cursor.getLong(sizeIndex)
        }
    }
    if (size > MaxUploadBytes) throw attachmentTooLarge()
    val type = getType(uri)?.toMediaTypeOrNull() ?: "application/octet-stream".toMediaTypeOrNull()
    return filename to object : RequestBody() {
        override fun contentType(): MediaType? = type

        // Some document providers return unreliable sizes. Cap the actual stream and let OkHttp frame it.
        override fun isOneShot(): Boolean = true

        override fun writeTo(sink: BufferedSink) {
            val input = openInputStream(uri)
                ?: throw ReiApiException(0, "missing_document", "missing_document", UiText.Resource(R.string.upload_err_missing))
            copyWithinLimit(input, sink)
        }
    }
}

/** Streams [input] into [sink], failing with "too large" as soon as more than [limit] bytes have been read. */
internal fun copyWithinLimit(input: java.io.InputStream, sink: BufferedSink, limit: Long = MaxUploadBytes) {
    input.source().use { source ->
        val buffer = Buffer()
        var total = 0L
        while (true) {
            val sizeRead = source.read(buffer, 8_192L)
            if (sizeRead < 0) break
            total += sizeRead
            if (total > limit) throw attachmentTooLarge()
            sink.write(buffer, sizeRead)
        }
    }
}

internal const val MaxUploadBytes = 1024L * 1024 * 1024
private fun attachmentTooLarge() = ReiApiException(413, "attachment_too_large", "attachment_too_large", UiText.Resource(R.string.upload_err_too_large))

/** Streams a staged file straight from disk; [writeTo] reopens it, so WorkManager retries can replay the body. */
fun fileUploadBody(file: java.io.File, mimeType: String): RequestBody = object : RequestBody() {
    override fun contentType(): MediaType? = mimeType.toMediaTypeOrNull()

    override fun contentLength(): Long = file.length()

    override fun writeTo(sink: BufferedSink) {
        file.inputStream().use { input ->
            copyWithinLimit(input, sink, MaxUploadBytes)
        }
    }
}
