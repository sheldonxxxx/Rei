package dev.rei.android.feature.settings

import android.content.ContentResolver
import android.net.Uri
import dev.rei.android.R
import dev.rei.android.readUpTo
import dev.rei.android.ui.UiText
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject

private const val MaxImportBytes = 8 * 1024 * 1024

/** A file picked for a skill or plugin import: its request body, or why it was refused. */
internal sealed interface ImportFile {
    data class Ready(val body: JsonObject) : ImportFile
    data class Refused(val reason: UiText) : ImportFile
}

/** Reads [uri] and builds its request away from the main thread: a cloud file can take long to arrive, and up to 8 MB is encoded. */
internal suspend fun readImport(resolver: ContentResolver, uri: Uri, body: (ByteArray) -> JsonObject): ImportFile = withContext(Dispatchers.IO) {
    val bytes = resolver.openInputStream(uri)?.use { it.readUpTo(MaxImportBytes + 1) }
    when {
        bytes == null -> ImportFile.Refused(UiText.Resource(R.string.settings_skills_read_err))
        bytes.size > MaxImportBytes -> ImportFile.Refused(UiText.Resource(R.string.settings_skills_too_large))
        else -> ImportFile.Ready(body(bytes))
    }
}
