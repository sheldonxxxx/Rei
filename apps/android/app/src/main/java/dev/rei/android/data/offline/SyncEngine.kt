package dev.rei.android.data.offline

import dev.rei.android.data.ReiApi
import dev.rei.android.data.ReiApiException
import dev.rei.android.data.fileUploadBody
import dev.rei.android.data.knowledgePage
import dev.rei.android.data.knowledgeTree
import dev.rei.android.data.libraryFile
import dev.rei.android.data.obj
import dev.rei.android.data.saveKnowledgePage
import dev.rei.android.data.saveLibraryFolder
import dev.rei.android.data.setFileTrashed
import dev.rei.android.data.createKnowledgePage
import dev.rei.android.data.libraryDetail
import java.io.File
import java.io.IOException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** The result of one drain. [retry] asks WorkManager for its exponential backoff; [authFailure] halts until sign-in. */
data class SyncOutcome(
    val retry: Boolean = false,
    val authFailure: Boolean = false,
    val processed: Int = 0,
)

/** What a foreground upload notification needs: how many operations are queued and how many bytes are staged. */
data class SyncBatch(val total: Int, val bytes: Long, val firstName: String?)

/** The current file and position, shared between the engine and its foreground notification. */
data class SyncProgress(val index: Int, val total: Int, val fileName: String?)

/** A conflict attached to one page, so the Knowledge editor can show its own banner. */
data class KnowledgeSyncConflict(
    val outboxId: String,
    val pageId: String,
    val pageTitle: String,
    val localBody: String,
    val serverBody: String,
    val serverRevision: Int,
)

/**
 * Drains the outbox. It never uploads whole files into memory, never deletes a queued change it cannot finish, and
 * leaves conflict rows for the person to resolve. The worker is a thin Android shell around this class.
 */
class SyncEngine(
    private val store: SyncStore,
    private val apiProvider: () -> ReiApi?,
    private val onAuthFailure: (Exception) -> Unit = {},
    private val onProgress: (index: Int, total: Int, fileName: String?) -> Unit = { _, _, _ -> },
    private val isUnmetered: () -> Boolean = { true },
    private val wifiOnlyForLargeUploads: () -> Boolean = { false },
    private val conflictCopySuffix: String = " (Conflict copy)",
    private val defaultNoteTitle: String = "Shared note",
    private val onSynced: (OutboxOp) -> Unit = {},
) {
    private val mutex = Mutex()

    fun batch(): SyncBatch {
        val pending = store.pendingOutbox(skipUnmetered = false)
        var bytes = 0L
        var firstName: String? = null
        for (item in pending) {
            val file = item.stagedFilePath?.let(::File)
            if (file != null && file.exists()) {
                bytes += file.length()
                if (firstName == null) firstName = OfflinePayloads.decodeUpload(item.payloadJson)?.fileName ?: file.name
            }
        }
        return SyncBatch(pending.size, bytes, firstName)
    }

    suspend fun drain(): SyncOutcome = mutex.withLock {
        store.resetInterrupted()
        val api = apiProvider() ?: return SyncOutcome()
        val initialOwner = store.ownerServerUrl()
        if (initialOwner != null && initialOwner != api.serverUrl) return SyncOutcome()
        val skipUnmetered = wifiOnlyForLargeUploads() && !isUnmetered()
        var processed = 0
        var pass = 0
        while (pass < 5) {
            pass++
            val pending = store.pendingOutbox(skipUnmetered = skipUnmetered)
            if (pending.isEmpty()) return SyncOutcome(processed = processed)
            var hadConcurrentRewrite = false
            for ((index, item) in pending.withIndex()) {
                if (apiProvider() !== api) return SyncOutcome(processed = processed)
                val owner = store.ownerServerUrl()
                if (owner != null && owner != api.serverUrl) return SyncOutcome(processed = processed)
                val current = store.outboxItem(item.id) ?: continue
                if (current.state != OutboxState.Pending || (skipUnmetered && current.requiresUnmetered)) continue
                onProgress(index + 1, pending.size, current.stagedFilePath?.let(::File)?.name)
                store.markSyncing(current.id)
                try {
                    val completed = execute(api, current)
                    if (completed) {
                        processed++
                        onSynced(current.op)
                    } else {
                        hadConcurrentRewrite = true
                    }
                } catch (failure: ReiApiException) {
                    when {
                        failure.status in setOf(401, 426) -> {
                            if (store.isUnchangedSyncing(current.id, current)) store.markPending(current.id)
                            onAuthFailure(failure)
                            return SyncOutcome(retry = false, authFailure = true, processed = processed)
                        }
                        failure.status == 409 -> if (store.isUnchangedSyncing(current.id, current)) markConflict(api, current)
                        failure.status == 0 || failure.status in 500..599 -> {
                            if (store.isUnchangedSyncing(current.id, current)) {
                                store.recordTransientFailure(current.id, failure.message ?: failure.javaClass.simpleName)
                            }
                            return SyncOutcome(retry = true, processed = processed)
                        }
                        else -> if (store.isUnchangedSyncing(current.id, current)) store.markFailed(current.id, failure.message)
                    }
                } catch (failure: CancellationException) {
                    if (store.isUnchangedSyncing(current.id, current)) store.markPending(current.id)
                    throw failure
                } catch (failure: IOException) {
                    if (store.isUnchangedSyncing(current.id, current)) {
                        store.recordTransientFailure(current.id, failure.message ?: failure.javaClass.simpleName)
                    }
                    return SyncOutcome(retry = true, processed = processed)
                } catch (failure: Exception) {
                    if (store.isUnchangedSyncing(current.id, current)) {
                        store.markFailed(current.id, failure.message ?: failure.javaClass.simpleName)
                    }
                }
            }
            if (!hadConcurrentRewrite) return SyncOutcome(processed = processed)
        }
        val remaining = store.pendingOutbox(skipUnmetered = skipUnmetered).isNotEmpty()
        SyncOutcome(retry = remaining, processed = processed)
    }

    /** Executes one outbox item; returns true when the item was committed and false if a newer edit replaced it in flight. */
    private suspend fun execute(api: ReiApi, item: OutboxItem): Boolean {
        return when (item.op) {
            OutboxOp.KnowledgeCreate -> {
                // A previous attempt committed and recorded its page. Do not create a second copy on retry.
                if (item.targetId != null) return store.markDoneIfUnchanged(item.id, item)
                val payload = OfflinePayloads.decodeKnowledge(item.payloadJson)
                val page = api.createKnowledgePage(
                    payload.title.ifBlank { defaultNoteTitle },
                    payload.description,
                    payload.body,
                    payload.tags,
                    payload.parentId,
                )
                item.stagedFilePath?.let { File(it).deleteQuietly() }
                store.completeKnowledgeCreate(item.id, item, page)
            }
            OutboxOp.KnowledgeSave -> {
                val pageId = item.targetId ?: error("missing page id")
                val payload = OfflinePayloads.decodeKnowledge(item.payloadJson)
                val base = item.baseRevision?.toIntOrNull() ?: store.knowledgeBody(pageId)?.baseRevision ?: 0
                val page = api.saveKnowledgePage(pageId, base, payload.title, payload.description, payload.body, payload.tags)
                store.completeKnowledgeSave(item.id, item, page)
            }
            OutboxOp.KnowledgeAppend -> {
                val pageId = item.targetId ?: resolveInbox(api)
                val payload = OfflinePayloads.decodeKnowledge(item.payloadJson)
                val current = api.knowledgePage(pageId)
                val block = payload.appendText.trim('\n').trimEnd()
                if (block.isNotEmpty() && current.body.trimEnd().endsWith(block)) {
                    // A previous attempt committed but its response was lost; applying it again would duplicate the clip.
                    store.applyKnowledgeServerPage(current)
                    return store.markDoneIfUnchanged(item.id, item)
                }
                val appended = appendBlock(current.body, payload.appendText)
                val page = api.saveKnowledgePage(pageId, current.revision, current.title, current.description, appended, current.tags)
                store.applyKnowledgeServerPage(page)
                store.markDoneIfUnchanged(item.id, item)
            }
            OutboxOp.LibraryUploadNew -> {
                uploadNew(api, item)
                store.markDoneIfUnchanged(item.id, item)
            }
            OutboxOp.LibraryUploadVersion -> {
                uploadVersion(api, item)
                store.markDoneIfUnchanged(item.id, item)
            }
            OutboxOp.LibraryCreateFolder -> {
                val payload = OfflinePayloads.decodeFolder(item.payloadJson) ?: error("missing folder payload")
                if (payload.parentId?.startsWith(LocalIdPrefix) == true) throw IOException("parent_folder_not_synced")
                val folder = api.saveLibraryFolder(payload.name, payload.parentId)
                item.targetId?.let { store.replaceFolderId(it, folder.id) }
                store.markDoneIfUnchanged(item.id, item)
            }
            OutboxOp.LibraryTrashFile -> {
                val id = item.targetId ?: error("missing file id")
                val file = api.setFileTrashed(id, true)
                store.cacheLibraryFile(file)
                store.markDoneIfUnchanged(item.id, item)
            }
            OutboxOp.LibraryRenameFile -> {
                val id = item.targetId ?: error("missing file id")
                val name = OfflinePayloads.decodeRename(item.payloadJson)?.name ?: error("missing name")
                val file = api.request("PATCH", listOf("api", "files", id), buildJsonObject { put("name", name) })
                    .obj("file").libraryFile()
                store.cacheLibraryFile(file)
                store.markDoneIfUnchanged(item.id, item)
            }
            OutboxOp.LibraryRenameFolder -> {
                val id = item.targetId ?: error("missing folder id")
                val name = OfflinePayloads.decodeRename(item.payloadJson)?.name ?: error("missing name")
                val parent = store.libraryFolder(id)?.parentId
                val folder = api.saveLibraryFolder(name, parent, id)
                store.renameFolder(folder.id, folder.name)
                store.markDoneIfUnchanged(item.id, item)
            }
            OutboxOp.LibraryDeleteFolder -> {
                val id = item.targetId ?: error("missing folder id")
                api.request("DELETE", listOf("api", "library", "folders", id))
                store.markDoneIfUnchanged(item.id, item)
            }
        }
    }

    private suspend fun uploadNew(api: ReiApi, item: OutboxItem) {
        val payload = OfflinePayloads.decodeUpload(item.payloadJson) ?: error("missing upload payload")
        val file = item.stagedFilePath?.let(::File) ?: error("missing staged file")
        val localId = payload.localId.ifBlank { item.targetId.orEmpty() }
        val thumb = localId.takeIf { it.isNotBlank() }?.let { store.libraryFile(it)?.localThumbPath }
        val folder = payload.folderId?.let { store.libraryFolder(it)?.id ?: it }
        if (folder?.startsWith(LocalIdPrefix) == true) throw IOException("folder_not_synced")
        val query = folder?.let { mapOf("folder" to it) } ?: emptyMap()
        val body = api.uploadFile(
            listOf("api", "files"),
            payload.fileName,
            fileUploadBody(file, payload.mimeType),
            query,
        )
        val uploaded = body.obj("file").libraryFile()
        if (localId.isNotBlank()) store.replaceLocalFile(localId, uploaded) else store.cacheLibraryFile(uploaded)
        store.setLocalPaths(uploaded.id, null, null, thumb)
        file.deleteQuietly()
    }

    private suspend fun uploadVersion(api: ReiApi, item: OutboxItem) {
        val id = item.targetId ?: error("missing file id")
        val payload = OfflinePayloads.decodeUpload(item.payloadJson) ?: error("missing upload payload")
        val file = item.stagedFilePath?.let(::File) ?: error("missing staged file")
        val base = item.baseRevision ?: error("missing base version")
        val body = api.uploadFile(
            listOf("api", "files", id, "versions"),
            payload.fileName,
            fileUploadBody(file, payload.mimeType),
            mapOf("baseVersionId" to base),
        )
        val uploaded = body.obj("file").libraryFile()
        store.cacheLibraryFile(uploaded)
        store.setLocalPaths(uploaded.id, null, null, store.libraryFile(uploaded.id)?.localThumbPath)
        file.deleteQuietly()
    }

    private suspend fun resolveInbox(api: ReiApi): String {
        store.inboxNode()?.let { return it.id }
        val tree = api.knowledgeTree()
        store.cacheKnowledgeTree(tree)
        return tree.firstOrNull { it.inbox }?.id ?: error("missing_inbox")
    }

    private suspend fun markConflict(api: ReiApi, item: OutboxItem) {
        when (item.op) {
            OutboxOp.KnowledgeAppend, OutboxOp.KnowledgeSave, OutboxOp.KnowledgeCreate -> {
                val pageId = item.targetId ?: runCatching { api.knowledgeTree().firstOrNull { it.inbox }?.id }.getOrNull()
                if (pageId != null) {
                    val server = runCatching { api.knowledgePage(pageId) }.getOrNull()
                    if (server != null) {
                        if (store.knowledgeBody(pageId) == null) store.applyKnowledgeServerPage(server)
                        store.markKnowledgeConflict(pageId, server.body, server.revision)
                        if (item.targetId == null) {
                            store.recordOutboxTarget(item.id, pageId)
                        }
                    }
                }
                store.markConflict(item.id, "conflict")
            }
            OutboxOp.LibraryUploadVersion -> {
                val id = item.targetId
                val current = id?.let { runCatching { api.libraryDetail(it).file }.getOrNull() }
                store.markConflict(item.id, current?.current?.versionId ?: "version_conflict")
            }
            else -> store.markConflict(item.id, "conflict")
        }
    }

    // ---- Resolutions -------------------------------------------------------------------------------------------------

    /** Re-send the local Knowledge draft against the revision the server last reported. */
    fun keepMine(outboxId: String) {
        val item = store.outboxItem(outboxId) ?: return
        val pageId = item.targetId ?: return
        val body = store.knowledgeBody(pageId) ?: return
        val revision = body.conflictServerRevision ?: body.baseRevision
        store.setKnowledgeBaseRevision(pageId, revision)
        store.rewritePayload(outboxId, null, null, revision.toString())
    }

    fun keepServer(outboxId: String) {
        val item = store.outboxItem(outboxId) ?: return
        item.targetId?.let { store.keepServerKnowledge(it) }
        store.deleteOutbox(outboxId)
    }

    fun saveAsCopy(outboxId: String) {
        val item = store.outboxItem(outboxId) ?: return
        val pageId = item.targetId
        val payload = OfflinePayloads.decodeKnowledge(item.payloadJson)
        val body = pageId?.let { store.knowledgeBody(it) }
        val node = pageId?.let { store.knowledgeNode(it) }
        val title = payload.title.ifBlank { node?.title ?: defaultNoteTitle } + conflictCopySuffix
        val copyBody = when (item.op) {
            OutboxOp.KnowledgeAppend -> payload.appendText.trim().ifBlank { payload.body.ifBlank { body?.body.orEmpty() } }
            else -> payload.body
        }
        store.enqueue(
            OutboxOp.KnowledgeCreate,
            targetId = null,
            baseRevision = null,
            payloadJson = OfflinePayloads.knowledge(
                payload.copy(
                    title = title,
                    body = copyBody,
                    appendText = "",
                    parentId = node?.parentId,
                ),
            ),
        )
        store.deleteOutbox(outboxId)
        if (pageId != null && store.outboxForPage(pageId).none { it.op == OutboxOp.KnowledgeSave || it.op == OutboxOp.KnowledgeAppend }) {
            store.keepServerKnowledge(pageId)
        }
    }

    fun uploadAsNewFile(outboxId: String) {
        val item = store.outboxItem(outboxId) ?: return
        val payload = OfflinePayloads.decodeUpload(item.payloadJson) ?: return
        val folder = item.targetId?.let { store.libraryFile(it)?.folderId } ?: payload.folderId
        store.rewriteAsNewUpload(outboxId, OfflinePayloads.upload(payload.copy(localId = "", folderId = folder)))
    }

    suspend fun overwriteAsNextVersion(outboxId: String): Boolean {
        val item = store.outboxItem(outboxId) ?: return false
        val id = item.targetId ?: return false
        val api = apiProvider() ?: return false
        val latest = runCatching { api.libraryDetail(id).file }.getOrNull() ?: return false
        store.rewritePayload(outboxId, OutboxOp.LibraryUploadVersion, item.payloadJson, latest.current.versionId, id)
        return true
    }

    fun retry(outboxId: String) = store.resetForRetry(outboxId)

    /** Removes a capture the person does not want to retry, together with its private staged bytes/placeholder. */
    fun discard(outboxId: String) {
        val item = store.outboxItem(outboxId) ?: return
        item.stagedFilePath?.let { File(it).deleteQuietly() }
        when (item.op) {
            OutboxOp.LibraryUploadNew -> item.targetId?.let { store.deleteLocalFile(it) }
            OutboxOp.LibraryUploadVersion -> Unit
            OutboxOp.LibraryCreateFolder ->
                item.targetId?.let { store.deleteLocalFolder(it) }
            else -> Unit
        }
        store.deleteOutbox(outboxId)
        if ((item.op == OutboxOp.KnowledgeSave || item.op == OutboxOp.KnowledgeAppend) &&
            item.targetId != null &&
            store.outboxForPage(item.targetId).none { it.op == OutboxOp.KnowledgeSave || it.op == OutboxOp.KnowledgeAppend }
        ) {
            store.discardKnowledgeDraft(item.targetId)
        }
    }

    /** The conflict banner for one page, if its queued write lost a race. */
    fun knowledgeConflict(pageId: String): KnowledgeSyncConflict? {
        val item = store.outboxForPage(pageId).firstOrNull { it.state == OutboxState.Conflict } ?: return null
        val body = store.knowledgeBody(pageId) ?: return null
        val serverBody = body.conflictServerBody ?: return null
        val serverRevision = body.conflictServerRevision ?: return null
        return KnowledgeSyncConflict(
            outboxId = item.id,
            pageId = pageId,
            pageTitle = store.knowledgeNode(pageId)?.title.orEmpty(),
            localBody = body.body,
            serverBody = serverBody,
            serverRevision = serverRevision,
        )
    }

    private fun appendBlock(body: String, text: String): String {
        val block = text.trim('\n').trimEnd()
        if (block.isEmpty()) return body
        return if (body.isBlank()) block else body.trimEnd() + "\n\n" + block
    }
}
