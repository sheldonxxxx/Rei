package dev.rei.android.data.offline

import dev.rei.android.data.KnowledgeNode
import dev.rei.android.data.KnowledgePageData
import dev.rei.android.data.LibraryFile

/** In-memory counterpart of [OfflineStore] for the JVM outbox tests. */
class FakeSyncStore : SyncStore {
    val outbox = LinkedHashMap<String, OutboxItem>()
    val knowledgeNodes = LinkedHashMap<String, CachedKnowledgeNode>()
    val knowledgeBodies = LinkedHashMap<String, CachedKnowledgeBody>()
    val libraryFiles = LinkedHashMap<String, CachedLibraryFile>()
    val libraryFolders = LinkedHashMap<String, CachedLibraryFolder>()
    private var sequence = 0

    override fun resetInterrupted() {
        outbox.replaceAll { _, item -> if (item.state == OutboxState.Syncing) item.copy(state = OutboxState.Pending) else item }
    }

    override fun pendingOutbox(skipUnmetered: Boolean): List<OutboxItem> = outbox.values.filter {
        it.state == OutboxState.Pending && (!skipUnmetered || !it.requiresUnmetered)
    }.sortedBy { it.createdAt }

    override fun outboxItem(id: String): OutboxItem? = outbox[id]
    override fun outboxForPage(pageId: String): List<OutboxItem> =
        outbox.values.filter { it.targetId == pageId && it.state != OutboxState.Done }

    override fun markSyncing(id: String) = update(id) { it.copy(state = OutboxState.Syncing) }
    override fun markDone(id: String) = update(id) { it.copy(state = OutboxState.Done) }
    override fun markPending(id: String) = update(id) { it.copy(state = OutboxState.Pending) }
    override fun markConflict(id: String, error: String?) = update(id) { it.copy(state = OutboxState.Conflict, lastError = error) }
    override fun markFailed(id: String, error: String?) = update(id) {
        it.copy(state = OutboxState.Failed, lastError = error, attemptCount = it.attemptCount + 1)
    }

    override fun recordTransientFailure(id: String, error: String?, maxAttempts: Int): Boolean {
        val item = outbox[id] ?: return true
        val attempts = item.attemptCount + 1
        val failed = attempts >= maxAttempts
        outbox[id] = item.copy(
            state = if (failed) OutboxState.Failed else OutboxState.Pending,
            attemptCount = attempts,
            lastError = error,
        )
        return failed
    }

    override fun resetForRetry(id: String) = update(id) { it.copy(state = OutboxState.Pending, attemptCount = 0, lastError = null) }

    override fun rewritePayload(id: String, op: OutboxOp?, payloadJson: String?, baseRevision: String?, targetId: String?) =
        update(id) {
            it.copy(
                op = op ?: it.op,
                payloadJson = payloadJson ?: it.payloadJson,
                baseRevision = baseRevision ?: it.baseRevision,
                targetId = targetId ?: it.targetId,
                state = OutboxState.Pending,
                lastError = null,
            )
        }

    override fun recordOutboxTarget(id: String, targetId: String) =
        update(id) { it.copy(targetId = targetId) }

    override fun rewriteAsNewUpload(id: String, payloadJson: String) =
        update(id) {
            it.copy(
                op = OutboxOp.LibraryUploadNew,
                payloadJson = payloadJson,
                baseRevision = null,
                targetId = null,
                state = OutboxState.Pending,
                lastError = null,
            )
        }

    override fun deleteOutbox(id: String) {
        outbox.remove(id)
    }

    override fun enqueue(
        op: OutboxOp,
        targetId: String?,
        baseRevision: String?,
        payloadJson: String,
        stagedFilePath: String?,
        requiresUnmetered: Boolean,
    ): String {
        val id = "outbox-${++sequence}"
        val at = sequence.toLong()
        outbox[id] = OutboxItem(id, op, targetId, baseRevision, payloadJson, stagedFilePath, requiresUnmetered, OutboxState.Pending, 0, null, at, at)
        return id
    }

    override fun inboxNode(): CachedKnowledgeNode? = knowledgeNodes.values.firstOrNull { it.inbox }
    override fun knowledgeNode(id: String): CachedKnowledgeNode? = knowledgeNodes[id]
    override fun knowledgeBody(pageId: String): CachedKnowledgeBody? = knowledgeBodies[pageId]

    override fun cacheKnowledgeTree(nodes: List<KnowledgeNode>) {
        nodes.forEach { node ->
            knowledgeNodes[node.id] = CachedKnowledgeNode(
                node.id, node.parentId, node.title, node.description, node.pinned, node.locked,
                knowledgeNodes[node.id]?.revision ?: 0,
                node.inbox, node.updatedAt, 0,
            )
        }
    }

    override fun applyKnowledgeServerPage(page: KnowledgePageData) {
        knowledgeNodes[page.id] = CachedKnowledgeNode(
            page.id, page.parentId, page.title, page.description, page.pinned, page.locked, page.revision,
            page.inbox, page.updatedAt, 0,
        )
        knowledgeBodies[page.id] = CachedKnowledgeBody(
            page.id, page.body, page.tags, page.revision, false, null, null, 0,
        )
    }

    override fun markKnowledgeConflict(pageId: String, serverBody: String, serverRevision: Int) {
        val body = knowledgeBodies[pageId] ?: return
        knowledgeBodies[pageId] = body.copy(localDirty = true, conflictServerBody = serverBody, conflictServerRevision = serverRevision)
    }

    override fun setKnowledgeBaseRevision(pageId: String, revision: Int) {
        val body = knowledgeBodies[pageId] ?: return
        knowledgeBodies[pageId] = body.copy(baseRevision = revision, localDirty = true)
    }

    override fun keepServerKnowledge(pageId: String) {
        val body = knowledgeBodies[pageId] ?: return
        val serverBody = body.conflictServerBody ?: return
        val revision = body.conflictServerRevision ?: return
        knowledgeBodies[pageId] = body.copy(
            body = serverBody, baseRevision = revision, localDirty = false,
            conflictServerBody = null, conflictServerRevision = null,
        )
    }

    override fun libraryFile(id: String): CachedLibraryFile? = libraryFiles[id]
    override fun libraryFolder(id: String): CachedLibraryFolder? = libraryFolders[id]

    override fun replaceLocalFile(localId: String, file: LibraryFile) {
        libraryFiles.remove(localId)
        cacheLibraryFile(file)
    }

    override fun cacheLibraryFile(file: LibraryFile) {
        libraryFiles[file.id] = CachedLibraryFile(
            file.id, file.folderId, file.name, file.current.mediaType, file.current.size, file.current.versionId,
            file.favorite, file.trashed, file.updatedAt, null, null, null,
        )
    }

    override fun setLocalPaths(fileId: String, cachePath: String?, versionId: String?, thumbPath: String?) {
        val file = libraryFiles[fileId] ?: return
        libraryFiles[fileId] = file.copy(localCachePath = cachePath, localCacheVersionId = versionId, localThumbPath = thumbPath)
    }

    override fun replaceFolderId(localId: String, serverId: String) {
        libraryFolders.remove(localId)?.let { libraryFolders[serverId] = it.copy(id = serverId) }
        for (file in libraryFiles.values) {
            if (file.folderId == localId) libraryFiles[file.id] = file.copy(folderId = serverId)
        }
    }

    override fun renameFolder(id: String, name: String) {
        libraryFolders[id]?.let { libraryFolders[id] = it.copy(name = name) }
    }

    override fun deleteLocalFile(id: String) {
        libraryFiles.remove(id)
    }

    override fun deleteLocalFolder(id: String) {
        libraryFolders.remove(id)
        for (file in libraryFiles.values) {
            if (file.folderId == id) libraryFiles[file.id] = file.copy(folderId = null)
        }
        for (folder in libraryFolders.values) {
            if (folder.parentId == id) libraryFolders[folder.id] = folder.copy(parentId = null)
        }
    }

    private fun update(id: String, block: (OutboxItem) -> OutboxItem) {
        outbox[id]?.let { outbox[id] = block(it) }
    }
}
