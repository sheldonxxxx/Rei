package dev.rei.android.data.offline

import dev.rei.android.data.ReiApi
import dev.rei.android.data.ReiApiException
import dev.rei.android.data.knowledgeTrash
import dev.rei.android.data.knowledgeTree
import dev.rei.android.data.libraryDetail

/** Ids an earlier sign-in left on the phone. Servers make them at random, so a shared one means the same server. */
data class ServerIds(val pages: Set<String>, val files: List<String>)

enum class WorkOrigin { SameServer, OtherServer, Unknown }

/** How many files to look for before taking the server for another one. */
private const val MaxFilesAsked = 10

/**
 * Whether the work on this phone came from the server [api] is signed in to. Older versions of the app did not record
 * that. Throws when the server cannot be asked, so nothing is decided on a bad connection.
 */
suspend fun workOrigin(api: ReiApi, ids: ServerIds): WorkOrigin {
    if (ids.pages.isEmpty() && ids.files.isEmpty()) return WorkOrigin.Unknown
    if (ids.pages.isNotEmpty() &&
        (api.knowledgeTree().any { it.id in ids.pages } || api.knowledgeTrash().any { it.id in ids.pages })
    ) {
        return WorkOrigin.SameServer
    }
    for (id in ids.files.take(MaxFilesAsked)) {
        try {
            api.libraryDetail(id)
            return WorkOrigin.SameServer
        } catch (failure: ReiApiException) {
            if (failure.status != 404) throw failure
        }
    }
    return WorkOrigin.OtherServer
}
