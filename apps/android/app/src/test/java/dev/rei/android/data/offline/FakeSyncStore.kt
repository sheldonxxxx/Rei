package dev.rei.android.data.offline

import dev.rei.android.data.KnowledgeNode
import dev.rei.android.data.KnowledgePageData
import dev.rei.android.data.LibraryFile

/** In-memory counterpart of [OfflineStore] for the JVM outbox tests. */
class FakeSyncStore(var ownerUrl: String? = null) : SyncStore {
    val outbox = LinkedHashMap<String, OutboxItem>()
    val knowledgeNodes = LinkedHashMap<String, CachedKnowledgeNode>()
    val knowledgeBodies = LinkedHashMap<String, CachedKnowledgeBody>()
    val libraryFiles = LinkedHashMap<String, CachedLibraryFile>()
    val libraryFolders = LinkedHashMap<String, CachedLibraryFolder>()
    private var sequence = 0

    override fun ownerServerUrl(): String? = ownerUrl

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
    override fun markPending(id: String) = update(id) { it.copy(state = OutboxState.Pending, lastError = null) }
    override fun markConflict(id: String, error: String?) = update(id) { it.copy(state = OutboxState.Conflict, lastError = error) }
    override fun markFailed(id: String, error: String?) = update(id) {
        it.copy(state = OutboxState.Failed, lastError = error, attemptCount = it.attemptCount + 1)
    }

    override fun recordTransientFailure(id: String, error: String?, countAttempt: Boolean) = update(id) {
        it.copy(
            state = OutboxState.Pending,
            attemptCount = it.attemptCount + if (countAttempt) 1 else 0,
            lastError = error,
            updatedAt = (++sequence).toLong(),
        )
    }

    override fun isUnchangedSyncing(id: String, expected: OutboxItem): Boolean =
        matchesExpectedSyncing(outbox[id], expected)

    override fun markDoneIfUnchanged(id: String, expected: OutboxItem): Boolean {
        val current = outbox[id] ?: return false
        if (!matchesExpectedSyncing(current, expected)) return false
        outbox[id] = current.copy(state = OutboxState.Done, lastError = null)
        return true
    }

    override fun completeKnowledgeSave(outboxId: String, expected: OutboxItem, page: KnowledgePageData): Boolean {
        val current = outbox[outboxId]
        if (matchesExpectedSyncing(current, expected)) {
            applyKnowledgeServerPage(page)
            outbox[outboxId] = current!!.copy(state = OutboxState.Done, lastError = null)
            return true
        }
        if (current != null &&
            current.state == OutboxState.Pending &&
            current.op == OutboxOp.KnowledgeSave &&
            current.targetId == page.id &&
            current.baseRevision == expected.baseRevision
        ) {
            outbox[outboxId] = current.copy(baseRevision = page.revision.toString())
            knowledgeNodes[page.id]?.let { knowledgeNodes[page.id] = it.copy(revision = page.revision) }
            knowledgeBodies[page.id]?.let { knowledgeBodies[page.id] = it.copy(baseRevision = page.revision, localDirty = true) }
        }
        return false
    }

    override fun completeKnowledgeCreate(outboxId: String, expected: OutboxItem, page: KnowledgePageData): Boolean {
        val current = outbox[outboxId]
        knowledgeNodes[page.id] = CachedKnowledgeNode(
            page.id, page.parentId, page.title, page.description, page.pinned, page.locked, page.revision,
            page.inbox, page.updatedAt, 0,
        )
        if (matchesExpectedSyncing(current, expected)) {
            knowledgeBodies[page.id] = CachedKnowledgeBody(
                page.id, page.body, page.tags, page.revision, false, null, null, 0, page.updatedAt,
            )
            outbox[outboxId] = current!!.copy(targetId = page.id, state = OutboxState.Done, lastError = null)
            return true
        }
        if (current != null &&
            current.state == OutboxState.Pending &&
            current.op == OutboxOp.KnowledgeCreate
        ) {
            val payload = OfflinePayloads.decodeKnowledge(current.payloadJson)
            knowledgeNodes[page.id] = knowledgeNodes.getValue(page.id).copy(
                title = payload.title,
                description = payload.description,
                revision = page.revision,
            )
            knowledgeBodies[page.id] = CachedKnowledgeBody(
                page.id, payload.body, payload.tags, page.revision, true, null, null, 0, page.updatedAt,
            )
            outbox[outboxId] = current.copy(
                op = OutboxOp.KnowledgeSave,
                targetId = page.id,
                baseRevision = page.revision.toString(),
            )
        } else {
            knowledgeBodies[page.id] = CachedKnowledgeBody(
                page.id, page.body, page.tags, page.revision, false, null, null, 0, page.updatedAt,
            )
        }
        return false
    }

    override fun discardKnowledgeDraft(pageId: String) {
        val existing = knowledgeBodies[pageId] ?: return
        if (existing.conflictServerBody != null && existing.conflictServerRevision != null) {
            keepServerKnowledge(pageId)
            return
        }
        knowledgeBodies.remove(pageId)
    }

    private fun matchesExpectedSyncing(current: OutboxItem?, expected: OutboxItem): Boolean =
        current != null &&
            current.state == OutboxState.Syncing &&
            current.op == expected.op &&
            current.payloadJson == expected.payloadJson &&
            current.baseRevision == expected.baseRevision &&
            current.stagedFilePath == expected.stagedFilePath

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

    override fun completeLibraryUpload(sent: OutboxItem, file: LibraryFile): Boolean {
        val target = sent.targetId
        val queue = outbox.values.filter { it.id == sent.id || (target != null && it.targetId == target && it.state != OutboxState.Done) }
        val followUp = followUpUpload(queue, sent, file)
        val thumb = libraryFiles[target ?: file.id]?.localThumbPath
        if (target?.startsWith(LocalIdPrefix) == true) libraryFiles.remove(target)
        cacheLibraryFile(file)
        libraryFiles[file.id] = libraryFiles.getValue(file.id).copy(
            name = followUp.newName ?: file.name,
            localCachePath = followUp.newerCopy,
            localCacheVersionId = followUp.newerCopy?.let { file.current.versionId },
            localThumbPath = thumb,
        )
        followUp.rows.forEach { outbox[it.id] = it }
        followUp.newName?.let { enqueue(OutboxOp.LibraryRenameFile, file.id, null, OfflinePayloads.rename(RenamePayload(it))) }
        return followUp.newName == null && outbox[sent.id]?.state == OutboxState.Done
    }

    override fun cacheLibraryFile(file: LibraryFile) {
        libraryFiles[file.id] = CachedLibraryFile(
            file.id, file.folderId, file.name, file.current.mediaType, file.current.size, file.current.versionId,
            file.favorite, file.trashed, file.updatedAt, null, null, null,
        )
    }

    override fun replaceFolderId(localId: String, serverId: String) {
        libraryFolders.remove(localId)?.let { libraryFolders[serverId] = it.copy(id = serverId) }
        for (file in libraryFiles.values) {
            if (file.folderId == localId) libraryFiles[file.id] = file.copy(folderId = serverId)
        }
        outbox.replaceAll { _, item ->
            val upload = OfflinePayloads.decodeUpload(item.payloadJson)
            val folder = OfflinePayloads.decodeFolder(item.payloadJson)
            when {
                upload?.folderId == localId ->
                    item.copy(payloadJson = OfflinePayloads.upload(upload.copy(folderId = serverId)))
                folder?.parentId == localId ->
                    item.copy(payloadJson = OfflinePayloads.folder(folder.copy(parentId = serverId)))
                else -> item
            }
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
