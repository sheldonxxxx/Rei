package dev.rei.android.data.offline

import dev.rei.android.data.KnowledgePageData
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

/** Why an item failed, where the reason is not the server's own message. The Sync sheet puts these into words. */
object SyncErrors {
    const val FileMissing = "file_missing"
    const val FolderMissing = "folder_missing"
    const val EarlierSignIn = "earlier_sign_in"
}

/** The item belongs in a folder that was made offline and is not on the server yet. */
private class FolderNotSynced(val folderId: String) : Exception()

/** What an item changes. A new page, or a clip for the inbox, has no id yet and stands alone. */
private val OutboxItem.subject: String get() = targetId ?: id

/** Text as the server keeps it: titles and descriptions on one line, bodies with plain line ends. */
private fun String.oneLine() = replace(Regex("\\s+"), " ").trim()
private fun String.stored() = replace("\r\n", "\n")

/** How often the server may answer an item with an error of its own before the person is asked. */
private const val MaxAttempts = 5
private const val MaxErrorsInARow = 3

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

    /**
     * Sends what is queued. No connection stops the drain, and nothing counts against an item. When the server answers
     * one item with an error of its own, the rest still go: that item waits for the next drain, and fails for good only
     * after [MaxAttempts] such answers and while the server takes other work, so an outage never fails anything.
     */
    suspend fun drain(): SyncOutcome = mutex.withLock {
        store.resetInterrupted()
        val api = apiProvider() ?: return SyncOutcome()
        val initialOwner = store.ownerServerUrl()
        if (initialOwner != null && initialOwner != api.serverUrl) return SyncOutcome()
        val skipUnmetered = wifiOnlyForLargeUploads() && !isUnmetered()
        var processed = 0
        /** What the server answered with an error of its own in this drain. */
        val troubled = LinkedHashMap<String, OutboxItem>()
        var errorsInARow = 0
        var serverTakesWork = false
        var pass = 0
        while (pass < 5) {
            pass++
            val pending = inTurn(store.pendingOutbox(skipUnmetered = skipUnmetered).filter { it.id !in troubled })
            if (pending.isEmpty()) return SyncOutcome(retry = settle(troubled, serverTakesWork), processed = processed)
            var hadConcurrentRewrite = false
            var waitedForFolder = false
            var madeFolder = false
            for ((index, item) in pending.withIndex()) {
                if (apiProvider() !== api) return SyncOutcome(processed = processed)
                val owner = store.ownerServerUrl()
                if (owner != null && owner != api.serverUrl) return SyncOutcome(processed = processed)
                val current = store.outboxItem(item.id) ?: continue
                if (current.state != OutboxState.Pending || (skipUnmetered && current.requiresUnmetered)) continue
                // Changes to one thing keep their order: none goes ahead of an earlier one that has to wait.
                if (troubled.values.any { it.subject == current.subject }) continue
                onProgress(index + 1, pending.size, current.stagedFilePath?.let(::File)?.name)
                store.markSyncing(current.id)
                try {
                    val asksServer = current.op != OutboxOp.KnowledgeCreate || current.targetId == null
                    val completed = execute(api, current)
                    if (asksServer) {
                        serverTakesWork = true
                        errorsInARow = 0
                    }
                    if (completed) {
                        processed++
                        if (current.op == OutboxOp.LibraryCreateFolder) madeFolder = true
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
                        failure.status == 409 -> {
                            errorsInARow = 0
                            if (store.isUnchangedSyncing(current.id, current)) markConflict(api, current)
                        }
                        failure.status == 0 -> {
                            putOff(current, failure, countAttempt = false)
                            settle(troubled, serverTakesWork)
                            return SyncOutcome(retry = true, processed = processed)
                        }
                        failure.status in 500..599 -> {
                            putOff(current, failure, countAttempt = true)
                            troubled[current.id] = current
                            // A server that is down answers everything this way: do not send it the whole queue.
                            if (++errorsInARow >= MaxErrorsInARow) {
                                settle(troubled, serverTakesWork)
                                return SyncOutcome(retry = true, processed = processed)
                            }
                        }
                        else -> {
                            errorsInARow = 0
                            if (store.isUnchangedSyncing(current.id, current)) store.markFailed(current.id, failure.message)
                        }
                    }
                } catch (failure: CancellationException) {
                    if (store.isUnchangedSyncing(current.id, current)) store.markPending(current.id)
                    throw failure
                } catch (failure: IOException) {
                    putOff(current, failure, countAttempt = false)
                    settle(troubled, serverTakesWork)
                    return SyncOutcome(retry = true, processed = processed)
                } catch (failure: FolderNotSynced) {
                    if (store.isUnchangedSyncing(current.id, current)) {
                        // The folder's own row says what is wrong with it. With no such row it will never exist.
                        if (store.outboxForPage(failure.folderId).any { it.op == OutboxOp.LibraryCreateFolder }) {
                            store.markPending(current.id)
                            waitedForFolder = true
                        } else {
                            store.markFailed(current.id, SyncErrors.FolderMissing)
                        }
                    }
                } catch (failure: Exception) {
                    if (store.isUnchangedSyncing(current.id, current)) {
                        store.markFailed(current.id, failure.message ?: failure.javaClass.simpleName)
                    }
                }
            }
            if (!hadConcurrentRewrite && !(waitedForFolder && madeFolder)) {
                return SyncOutcome(retry = settle(troubled, serverTakesWork), processed = processed)
            }
        }
        settle(troubled, serverTakesWork)
        val remaining = store.pendingOutbox(skipUnmetered = skipUnmetered).isNotEmpty()
        SyncOutcome(retry = remaining, processed = processed)
    }

    /** Oldest first, but what failed last time goes after the rest, so the same few items never hold up the queue. */
    private fun inTurn(items: List<OutboxItem>): List<OutboxItem> {
        val lastFailure = items.filter { it.lastError != null }.groupBy { it.subject }
            .mapValues { (_, failed) -> failed.maxOf { it.updatedAt } }
        return items.sortedBy { lastFailure[it.subject] ?: 0L }
    }

    private fun putOff(item: OutboxItem, failure: Exception, countAttempt: Boolean) {
        if (store.isUnchangedSyncing(item.id, item)) {
            store.recordTransientFailure(item.id, failure.message ?: failure.javaClass.simpleName, countAttempt)
        }
    }

    /** Fails what has had its attempts, if the server takes other work. Returns whether anything is left to try again. */
    private fun settle(troubled: Map<String, OutboxItem>, serverTakesWork: Boolean): Boolean {
        var left = false
        for (tried in troubled.values) {
            val item = store.outboxItem(tried.id) ?: continue
            if (item.state != OutboxState.Pending) continue
            val sameWork = item.op == tried.op && item.payloadJson == tried.payloadJson
            if (serverTakesWork && sameWork && item.attemptCount >= MaxAttempts) {
                store.markFailed(item.id, item.lastError)
            } else {
                left = true
            }
        }
        return left
    }

    /** Executes one outbox item; returns true when the item was committed and false if a newer edit replaced it in flight. */
    private suspend fun execute(api: ReiApi, item: OutboxItem): Boolean {
        return when (item.op) {
            OutboxOp.KnowledgeCreate -> {
                // A previous attempt committed and recorded its page. Do not create a second copy on retry.
                if (item.targetId != null) return store.markDoneIfUnchanged(item.id, item)
                val payload = OfflinePayloads.decodeKnowledge(item.payloadJson)
                val title = payload.title.ifBlank { defaultNoteTitle }
                // An earlier attempt got no answer, so it may have made the page. Then this one continues on it.
                val sent = payload.unconfirmed ?: payload.takeIf { item.lastError != null }?.asUnconfirmed()
                val made = sent?.let { findSentPage(api, it.copy(title = it.title.ifBlank { defaultNoteTitle }), payload.parentId) }
                val page = when {
                    made == null -> api.createKnowledgePage(title, payload.description, payload.body, payload.tags, payload.parentId)
                    made.holds(title, payload) -> made
                    else -> api.saveKnowledgePage(made.id, made.revision, title, payload.description, payload.body, payload.tags)
                }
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
                // A previous attempt can have committed with its response lost; applying it again would duplicate the clip.
                val appended = if (current.body.trimEnd().endsWith(block)) current.body else appendBlock(current.body, block)
                val tags = mergeTags(current.tags, payload.tags)
                if (appended == current.body && tags == current.tags) {
                    store.applyKnowledgeServerPage(current)
                    return store.markDoneIfUnchanged(item.id, item)
                }
                val page = api.saveKnowledgePage(pageId, current.revision, current.title, current.description, appended, tags)
                store.applyKnowledgeServerPage(page)
                store.markDoneIfUnchanged(item.id, item)
            }
            OutboxOp.LibraryUploadNew -> {
                uploadNew(api, item)
            }
            OutboxOp.LibraryUploadVersion -> {
                uploadVersion(api, item)
            }
            OutboxOp.LibraryCreateFolder -> {
                val payload = OfflinePayloads.decodeFolder(item.payloadJson) ?: error("missing folder payload")
                if (payload.parentId?.startsWith(LocalIdPrefix) == true) throw FolderNotSynced(payload.parentId)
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

    private suspend fun findSentPage(api: ReiApi, sent: UnconfirmedPage, parentId: String?): KnowledgePageData? =
        api.knowledgeTree()
            .filter { it.trashedAt == null && it.parentId == parentId && it.title == sent.title.oneLine() }
            .firstNotNullOfOrNull { node ->
                api.knowledgePage(node.id).takeIf { it.description == sent.description.oneLine() && it.body == sent.body.stored() }
            }

    private fun KnowledgePageData.holds(title: String, payload: KnowledgeWritePayload): Boolean =
        this.title == title.oneLine() && description == payload.description.oneLine() && body == payload.body.stored() &&
            tags == payload.tags

    private suspend fun uploadNew(api: ReiApi, item: OutboxItem): Boolean {
        val payload = OfflinePayloads.decodeUpload(item.payloadJson) ?: error("missing upload payload")
        val file = stagedFile(item)
        val folder = payload.folderId?.let { store.libraryFolder(it)?.id ?: it }
        if (folder?.startsWith(LocalIdPrefix) == true) throw FolderNotSynced(folder)
        val query = folder?.let { mapOf("folder" to it) } ?: emptyMap()
        val body = api.uploadFile(
            listOf("api", "files"),
            payload.fileName,
            fileUploadBody(file, payload.mimeType),
            query,
        )
        return store.completeLibraryUpload(item, body.obj("file").libraryFile()).also { file.deleteQuietly() }
    }

    private suspend fun uploadVersion(api: ReiApi, item: OutboxItem): Boolean {
        val id = item.targetId ?: error("missing file id")
        val payload = OfflinePayloads.decodeUpload(item.payloadJson) ?: error("missing upload payload")
        val file = stagedFile(item)
        val base = item.baseRevision ?: error("missing base version")
        val body = api.uploadFile(
            listOf("api", "files", id, "versions"),
            payload.fileName,
            fileUploadBody(file, payload.mimeType),
            mapOf("baseVersionId" to base),
        )
        return store.completeLibraryUpload(item, body.obj("file").libraryFile()).also { file.deleteQuietly() }
    }

    /** The private copy to send. Without it the upload can never succeed, so it must not look like a lost connection. */
    private fun stagedFile(item: OutboxItem): File =
        item.stagedFilePath?.let(::File)?.takeIf { it.isFile } ?: error(SyncErrors.FileMissing)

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
                    val payload = OfflinePayloads.decodeKnowledge(item.payloadJson)
                    if (item.op == OutboxOp.KnowledgeSave && server?.holds(payload.title, payload) == true) {
                        // The save went through earlier and only its answer was lost.
                        store.completeKnowledgeSave(item.id, item, server)
                        return
                    }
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
