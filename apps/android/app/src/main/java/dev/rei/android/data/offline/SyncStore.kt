package dev.rei.android.data.offline

import dev.rei.android.data.KnowledgePageData

/**
 * The slice of local persistence the sync engine needs. Keeping it narrow lets the outbox be exercised on the JVM with
 * MockWebServer, while [OfflineStore] remains the only Android SQLite implementation.
 */
interface SyncStore {
    /** Normalized server URL that owns the queued outbox rows, or null when unbound. */
    fun ownerServerUrl(): String? = null

    /** Put any row left mid-flight by a canceled worker back in the queue. */
    fun resetInterrupted()
    fun pendingOutbox(skipUnmetered: Boolean = false): List<OutboxItem>
    fun outboxItem(id: String): OutboxItem?
    fun outboxForPage(pageId: String): List<OutboxItem>
    fun markSyncing(id: String)
    fun markDone(id: String)
    fun markPending(id: String)
    fun markConflict(id: String, error: String?)
    fun markFailed(id: String, error: String?)
    fun recordTransientFailure(id: String, error: String?, countAttempt: Boolean)
    fun isUnchangedSyncing(id: String, expected: OutboxItem): Boolean
    fun markDoneIfUnchanged(id: String, expected: OutboxItem): Boolean
    fun completeKnowledgeSave(outboxId: String, expected: OutboxItem, page: KnowledgePageData): Boolean
    fun completeKnowledgeCreate(outboxId: String, expected: OutboxItem, page: KnowledgePageData): Boolean
    fun discardKnowledgeDraft(pageId: String)
    fun resetForRetry(id: String)
    fun rewritePayload(id: String, op: OutboxOp?, payloadJson: String?, baseRevision: String?, targetId: String? = null)

    /** Records the created server id without reopening a row whose write already committed. */
    fun recordOutboxTarget(id: String, targetId: String)

    /** Turns a failed version upload into a fresh file upload, clearing the old target and base version. */
    fun rewriteAsNewUpload(id: String, payloadJson: String)
    fun deleteOutbox(id: String)
    fun enqueue(
        op: OutboxOp,
        targetId: String?,
        baseRevision: String?,
        payloadJson: String,
        stagedFilePath: String? = null,
        requiresUnmetered: Boolean = false,
    ): String

    fun inboxNode(): CachedKnowledgeNode?
    fun knowledgeNode(id: String): CachedKnowledgeNode?
    fun knowledgeBody(pageId: String): CachedKnowledgeBody?
    fun cacheKnowledgeTree(nodes: List<dev.rei.android.data.KnowledgeNode>)
    fun applyKnowledgeServerPage(page: KnowledgePageData)
    fun markKnowledgeConflict(pageId: String, serverBody: String, serverRevision: Int)
    fun setKnowledgeBaseRevision(pageId: String, revision: Int)
    fun keepServerKnowledge(pageId: String)

    fun libraryFile(id: String): CachedLibraryFile?
    fun libraryFolder(id: String): CachedLibraryFolder?

    /**
     * The server accepted [sent] and holds it as [file]. A placeholder gives way to it, and what was queued meanwhile
     * follows. Returns false when the file changed on this phone meanwhile, which then still waits in the outbox.
     */
    fun completeLibraryUpload(sent: OutboxItem, file: dev.rei.android.data.LibraryFile): Boolean
    fun cacheLibraryFile(file: dev.rei.android.data.LibraryFile)
    fun replaceFolderId(localId: String, serverId: String)
    fun renameFolder(id: String, name: String)
    fun deleteLocalFile(id: String)
    fun deleteLocalFolder(id: String)
}
