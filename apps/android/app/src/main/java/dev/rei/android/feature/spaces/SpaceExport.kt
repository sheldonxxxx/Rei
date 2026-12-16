package dev.rei.android.feature.spaces

import android.content.ContentResolver
import android.net.Uri
import android.provider.DocumentsContract
import dev.rei.android.data.ReiApi
import dev.rei.android.data.SpaceExportResult
import dev.rei.android.data.spaceExport
import java.io.IOException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext

/**
 * Exports a Space to the document the user picked with `CreateDocument`: fetches
 * `GET /api/spaces/:id/export?format=md|html` via [api.spaceExport], then writes the returned bytes to [uri] through
 * [resolver]'s output stream. API and I/O failures propagate to the caller (which reports them); a failed write removes
 * the incomplete document when the provider allows it, matching the Knowledge download path. Returns the export result
 * so the caller can confirm the filename.
 */
suspend fun exportSpaceToUri(
    api: ReiApi,
    spaceId: String,
    format: String,
    resolver: ContentResolver,
    uri: Uri,
): SpaceExportResult {
    val result = api.spaceExport(spaceId, spaceExportFormat(format))
    try {
        withContext(Dispatchers.IO) {
            val stream = resolver.openOutputStream(uri, "wt")
                ?: throw IOException("The export destination could not be opened.")
            stream.use { output -> output.write(result.bytes) }
        }
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (failure: Exception) {
        withContext(NonCancellable + Dispatchers.IO) {
            runCatching { DocumentsContract.deleteDocument(resolver, uri) }
        }
        throw failure
    }
    return result
}
