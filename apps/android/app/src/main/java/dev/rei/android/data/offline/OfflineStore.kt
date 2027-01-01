package dev.rei.android.data.offline

import android.content.ContentValues
import android.database.Cursor
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteException
import android.content.Context
import dev.rei.android.data.ChatAgent
import dev.rei.android.data.HistoryHit
import dev.rei.android.data.KnowledgeHit
import dev.rei.android.data.KnowledgeLink
import dev.rei.android.data.KnowledgeNode
import dev.rei.android.data.KnowledgePageData
import dev.rei.android.data.LibraryDetail
import dev.rei.android.data.LibraryFile
import dev.rei.android.data.LibraryFolder
import dev.rei.android.data.LibraryQuery
import dev.rei.android.data.LibrarySort
import dev.rei.android.data.LibraryTab
import dev.rei.android.data.LibraryVersion
import dev.rei.android.data.Message
import dev.rei.android.data.Session
import dev.rei.android.data.SpaceDetail
import dev.rei.android.data.SpaceSummary
import dev.rei.android.data.UnknownOwner
import dev.rei.android.data.sortSpaces
import dev.rei.android.feature.viewer.PreviewKind
import dev.rei.android.feature.viewer.previewKind
import java.util.UUID
import kotlinx.coroutines.channels.BufferOverflow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.json.Json

/**
 * The single SQLite entry point. Every method is synchronous and must run off the main thread; the worker, the provider
 * and the capture activities share it through [AppContainer][dev.rei.android.di.AppContainer].
 */
class OfflineStore(context: Context) : SyncStore, OfflineReadCache {
    private val helper = OfflineDatabase(context)
    private val json = Json { ignoreUnknownKeys = true }

    private val invalidation = MutableSharedFlow<Unit>(extraBufferCapacity = 32)
    val changes: SharedFlow<Unit> = invalidation.asSharedFlow()

    private val chatsChanged = MutableSharedFlow<Unit>(extraBufferCapacity = 1, onBufferOverflow = BufferOverflow.DROP_OLDEST)
    private val spacesChanged = MutableSharedFlow<Unit>(extraBufferCapacity = 1, onBufferOverflow = BufferOverflow.DROP_OLDEST)
    /** The kept chat list or agents changed. Apart from [changes], because only the home-screen widgets read these from here. */
    val chatCacheChanges: SharedFlow<Unit> = chatsChanged.asSharedFlow()
    /** A kept Space changed; for the home-screen widgets too. */
    val spaceCacheChanges: SharedFlow<Unit> = spacesChanged.asSharedFlow()

    /** A process death or a canceled worker can leave a row mid-flight. Nothing else may own SYNCING. */
    @Synchronized
    override fun resetInterrupted() {
        runCatching {
            writable().update(
                "sync_outbox",
                ContentValues().apply {
                    put("state", OutboxState.Pending.wire)
                    put("updated_at", now())
                },
                "state = ?",
                arrayOf(OutboxState.Syncing.wire),
            )
        }
    }

    private fun writable() = helper.writableDatabase
    private fun readable() = helper.readableDatabase
    private fun now() = System.currentTimeMillis()
    private fun notifyChanged() {
        invalidation.tryEmit(Unit)
    }

    private inline fun <T> transaction(block: SQLiteDatabase.() -> T): T = writable().let { db ->
        db.beginTransaction()
        try {
            val result = db.block()
            db.setTransactionSuccessful()
            result
        } finally {
            db.endTransaction()
        }
    }

    // ---- Knowledge ---------------------------------------------------------------------------------------------------

    @Synchronized
    override fun cacheKnowledgeTree(nodes: List<KnowledgeNode>) {
        val ids = nodes.mapTo(HashSet()) { it.id }
        transaction {
            val stale = mutableListOf<String>()
            rawQuery("SELECT id FROM cached_knowledge_nodes", emptyArray()).use { cursor ->
                while (cursor.moveToNext()) {
                    val id = cursor.getString(0)
                    if (id !in ids) stale += id
                }
            }
            for (id in stale) {
                execSQL("DELETE FROM cached_knowledge_nodes WHERE id = ?", arrayOf(id))
                execSQL("DELETE FROM cached_knowledge_bodies WHERE page_id = ? AND local_dirty = 0", arrayOf(id))
            }
            // The tree endpoint carries page metadata but not revisions. Keep the revision already cached by page loads
            // instead of replacing it with the placeholder in KnowledgeNode.toCache().
            val revisions = mutableMapOf<String, Int>()
            rawQuery("SELECT id, revision FROM cached_knowledge_nodes", emptyArray()).use { cursor ->
                while (cursor.moveToNext()) revisions[cursor.getString(0)] = cursor.getInt(1)
            }
            for (node in nodes) upsertNode(node.toCache().copy(revision = revisions[node.id] ?: 0))
        }
        notifyChanged()
    }

    @Synchronized
    fun cacheKnowledgePage(page: KnowledgePageData) {
        transaction {
            val existing = knowledgeBody(page.id)
            if (existing?.localDirty == true) {
                val node = knowledgeNode(page.id)
                if (node != null) {
                    upsertNode(
                        node.copy(
                            parentId = page.parentId,
                            pinned = page.pinned,
                            locked = page.locked,
                            inbox = page.inbox,
                            updatedAt = page.updatedAt,
                            syncedAt = now(),
                        ),
                    )
                }
                return@transaction
            }
            upsertNode(page.toCache())
            if (existing == null) {
                insertBody(
                    CachedKnowledgeBody(
                        pageId = page.id,
                        body = page.body,
                        tags = page.tags,
                        baseRevision = page.revision,
                        localDirty = false,
                        conflictServerBody = null,
                        conflictServerRevision = null,
                        fetchedAt = now(),
                        nodeUpdatedAt = page.updatedAt,
                    ),
                )
            } else {
                updateBody(
                    existing.copy(
                        body = page.body,
                        tags = page.tags,
                        baseRevision = page.revision,
                        fetchedAt = now(),
                        nodeUpdatedAt = page.updatedAt,
                    ),
                )
            }
        }
        notifyChanged()
    }

    /** The cache first, so a page still opens when the server is unreachable. */
    @Synchronized
    override fun knowledgeNode(id: String): CachedKnowledgeNode? =
        readable().query("cached_knowledge_nodes", null, "id = ?", arrayOf(id), null, null, null).use { cursor ->
            if (cursor.moveToFirst()) cursor.toNode() else null
        }

    @Synchronized
    fun knowledgeTree(): List<CachedKnowledgeNode> =
        readable().query(
            "cached_knowledge_nodes",
            null,
            null,
            null,
            null,
            null,
            "pinned DESC, title COLLATE NOCASE",
        ).use { cursor -> buildList { while (cursor.moveToNext()) add(cursor.toNode()) } }.orEmpty()

    @Synchronized
    override fun inboxNode(): CachedKnowledgeNode? =
        readable().query("cached_knowledge_nodes", null, "is_inbox = 1", null, null, null, null).use { cursor ->
            if (cursor.moveToFirst()) cursor.toNode() else null
        }

    @Synchronized
    override fun knowledgeBody(pageId: String): CachedKnowledgeBody? =
        readable().query("cached_knowledge_bodies", null, "page_id = ?", arrayOf(pageId), null, null, null).use { cursor ->
            if (cursor.moveToFirst()) cursor.toBody() else null
        }

    /** Every tag any cached page carries, deduplicated ignoring case, for the share sheet's chips. */
    @Synchronized
    fun knowledgeTags(): List<String> {
        val seen = LinkedHashMap<String, String>()
        readable().query("cached_knowledge_bodies", arrayOf("tags_json"), null, null, null, null, null).use { cursor ->
            while (cursor.moveToNext()) {
                val tags = runCatching {
                    json.decodeFromString(ListSerializer(String.serializer()), cursor.getString(0).orEmpty())
                }.getOrDefault(emptyList())
                for (tag in tags) seen.putIfAbsent(tag.lowercase(), tag)
            }
        }
        return seen.values.sortedBy { it.lowercase() }
    }

    /** Stores a local draft and marks it dirty so a server refresh cannot overwrite it. */
    @Synchronized
    fun writeKnowledgeDraft(
        pageId: String,
        title: String,
        description: String,
        body: String,
        tags: List<String>,
        baseRevision: Int,
    ) {
        transaction {
            val node = knowledgeNode(pageId)
            if (node != null) {
                upsertNode(node.copy(title = title, description = description, revision = baseRevision, syncedAt = now()))
            }
            val existing = knowledgeBody(pageId)
            if (existing == null) {
                insertBody(
                    CachedKnowledgeBody(
                        pageId, body, tags, baseRevision, true, null, null, now(),
                    ),
                )
            } else {
                updateBody(
                    existing.copy(
                        body = body,
                        tags = tags,
                        baseRevision = baseRevision,
                        localDirty = true,
                        conflictServerBody = null,
                        conflictServerRevision = null,
                        fetchedAt = now(),
                    ),
                )
            }
        }
        notifyChanged()
    }

    @Synchronized
    override fun applyKnowledgeServerPage(page: KnowledgePageData) {
        transaction {
            upsertNode(page.toCache())
            updateBody(
                CachedKnowledgeBody(
                    page.id, page.body, page.tags, page.revision, false, null, null, now(), page.updatedAt,
                ),
            )
        }
        notifyChanged()
    }

    /** A 409: keep the local draft and record what the server holds, so the person can choose. */
    @Synchronized
    override fun markKnowledgeConflict(pageId: String, serverBody: String, serverRevision: Int) {
        val existing = knowledgeBody(pageId) ?: return
        writable().updateBody(existing.copy(localDirty = true, conflictServerBody = serverBody, conflictServerRevision = serverRevision))
        notifyChanged()
    }

    @Synchronized
    override fun setKnowledgeBaseRevision(pageId: String, revision: Int) {
        val existing = knowledgeBody(pageId) ?: return
        writable().updateBody(existing.copy(baseRevision = revision, localDirty = true))
        notifyChanged()
    }

    @Synchronized
    override fun keepServerKnowledge(pageId: String) {
        val existing = knowledgeBody(pageId) ?: return
        val serverBody = existing.conflictServerBody
        val serverRevision = existing.conflictServerRevision
        if (serverBody != null && serverRevision != null) {
            writable().updateBody(
                existing.copy(
                    body = serverBody,
                    baseRevision = serverRevision,
                    localDirty = false,
                    conflictServerBody = null,
                    conflictServerRevision = null,
                    fetchedAt = now(),
                ),
            )
            knowledgeNode(pageId)?.let { writable().upsertNode(it.copy(revision = serverRevision, syncedAt = now())) }
        }
        notifyChanged()
    }

    private fun SQLiteDatabase.upsertNode(node: CachedKnowledgeNode) {
        val values = ContentValues().apply {
            put("id", node.id)
            put("parent_id", node.parentId)
            put("title", node.title)
            put("description", node.description)
            put("pinned", if (node.pinned) 1 else 0)
            put("locked", if (node.locked) 1 else 0)
            put("revision", node.revision)
            put("is_inbox", if (node.inbox) 1 else 0)
            put("updated_at", node.updatedAt.toString())
            put("synced_at", node.syncedAt)
        }
        insertWithOnConflict("cached_knowledge_nodes", null, values, SQLiteDatabase.CONFLICT_REPLACE)
    }

    private fun SQLiteDatabase.insertBody(body: CachedKnowledgeBody) {
        val values = bodyValues(body)
        insertWithOnConflict("cached_knowledge_bodies", null, values, SQLiteDatabase.CONFLICT_REPLACE)
    }

    private fun SQLiteDatabase.updateBody(body: CachedKnowledgeBody) = insertBody(body)

    private fun bodyValues(body: CachedKnowledgeBody) = ContentValues().apply {
        put("page_id", body.pageId)
        put("body", body.body)
        put("tags_json", json.encodeToString(ListSerializer(String.serializer()), body.tags))
        put("base_revision", body.baseRevision)
        put("local_dirty", if (body.localDirty) 1 else 0)
        put("conflict_server_body", body.conflictServerBody)
        put("conflict_server_revision", body.conflictServerRevision)
        put("fetched_at", body.fetchedAt)
        put("node_updated_at", body.nodeUpdatedAt)
    }

    private fun Cursor.toNode() = CachedKnowledgeNode(
        id = string("id"),
        parentId = nullableString("parent_id"),
        title = string("title"),
        description = string("description"),
        pinned = int("pinned") == 1,
        locked = int("locked") == 1,
        revision = int("revision"),
        inbox = int("is_inbox") == 1,
        updatedAt = string("updated_at").toLongOrNull() ?: 0L,
        syncedAt = long("synced_at"),
    )

    private fun Cursor.toBody() = CachedKnowledgeBody(
        pageId = string("page_id"),
        body = string("body"),
        tags = runCatching { json.decodeFromString(ListSerializer(String.serializer()), string("tags_json")) }.getOrDefault(emptyList()),
        baseRevision = int("base_revision"),
        localDirty = int("local_dirty") == 1,
        conflictServerBody = nullableString("conflict_server_body"),
        conflictServerRevision = nullableInt("conflict_server_revision"),
        fetchedAt = long("fetched_at"),
        nodeUpdatedAt = long("node_updated_at"),
    )

    // ---- Library -----------------------------------------------------------------------------------------------------

    @Synchronized
    override fun cacheLibrary(folders: List<LibraryFolder>, files: List<LibraryFile>, folderId: String?) {
        val serverIds = folders.filterNot { it.id.startsWith(LocalIdPrefix) }.mapTo(HashSet()) { it.id }
        val fileIds = files.filterNot { it.id.startsWith(LocalIdPrefix) }.mapTo(HashSet()) { it.id }
        transaction {
            for (folder in folders) upsertFolder(folder.toCache())
            for (file in files) upsertFile(file.toCache())
            val staleFolders = mutableListOf<String>()
            rawQuery("SELECT id FROM cached_library_folders", emptyArray()).use { cursor ->
                while (cursor.moveToNext()) {
                    val id = cursor.getString(0)
                    if (!id.startsWith(LocalIdPrefix) && id !in serverIds) staleFolders += id
                }
            }
            staleFolders.forEach { execSQL("DELETE FROM cached_library_folders WHERE id = ?", arrayOf(it)) }
            val staleFiles = mutableListOf<String>()
            val selection = if (folderId == null) "folder_id IS NULL" else "folder_id = ?"
            val args = if (folderId == null) emptyArray() else arrayOf(folderId)
            rawQuery("SELECT id FROM cached_library_files WHERE $selection", args).use { cursor ->
                while (cursor.moveToNext()) {
                    val id = cursor.getString(0)
                    if (!id.startsWith(LocalIdPrefix) && id !in fileIds) staleFiles += id
                }
            }
            staleFiles.forEach { execSQL("DELETE FROM cached_library_files WHERE id = ?", arrayOf(it)) }
        }
        notifyChanged()
    }

    @Synchronized
    override fun cacheLibraryFile(file: LibraryFile) {
        writable().insertWithOnConflict("cached_library_files", null, file.toCacheValues(), SQLiteDatabase.CONFLICT_REPLACE)
        notifyChanged()
    }

    /** The id the server gave a file or folder made on this phone, or [id] itself. */
    @Synchronized
    fun resolveLibraryId(id: String): String =
        if (id.startsWith(LocalIdPrefix)) lookup("library_ids", "local_id", "server_id", id) ?: id else id

    /**
     * Queues what another app saved into [path] after opening [opened]. Rei may have uploaded earlier edits, or cleared
     * its cache, since then: the edit still goes, against the version those uploads made. False when nothing is left to
     * edit, because the person deleted a document that was never uploaded.
     */
    @Synchronized
    fun queueLibraryEdit(opened: CachedLibraryFile, path: String): Boolean {
        val size = java.io.File(path).length()
        val queued = transaction {
            val id = resolveLibraryId(opened.id)
            val start = opened.latestVersionId.ifBlank { opened.id }
            val latest = latestOwnVersion(start)
            val base = latest.takeUnless { it.startsWith(LocalIdPrefix) }
            val row = libraryFile(id)
            if (row == null && base == null) return@transaction false
            val file = row ?: opened.copy(id = id, latestVersionId = latest)
            insertWithOnConflict(
                "cached_library_files",
                null,
                file.copy(sizeBytes = size, localCachePath = path, localCacheVersionId = base.orEmpty()).toValues(null),
                SQLiteDatabase.CONFLICT_REPLACE,
            )
            val op = if (base == null) OutboxOp.LibraryUploadNew else OutboxOp.LibraryUploadVersion
            val payload = OfflinePayloads.upload(
                LibraryUploadPayload(
                    localId = if (base == null) id else "",
                    fileName = file.name,
                    mimeType = file.mimeType,
                    folderId = file.folderId,
                ),
            )
            val large = size > LargeUploadBytes
            val waiting = uploadReplacedBy(outboxForTarget(id), base)
            if (waiting == null) {
                enqueue(op, id, base, payload, path, requiresUnmetered = large)
            } else {
                storeOutbox(
                    waiting.copy(
                        op = op,
                        payloadJson = payload,
                        stagedFilePath = path,
                        requiresUnmetered = large,
                        state = OutboxState.Pending,
                        attemptCount = 0,
                        lastError = null,
                    ),
                )
            }
            true
        }
        notifyChanged()
        return queued
    }

    @Synchronized
    override fun completeLibraryUpload(sent: OutboxItem, file: LibraryFile): Boolean {
        val localId = sent.targetId?.takeIf { it.startsWith(LocalIdPrefix) }
        var sentIsNewest = false
        transaction {
            val queue = outboxForTarget(sent.targetId ?: file.id).ifEmpty { listOfNotNull(outboxItem(sent.id)) }
            val followUp = followUpUpload(queue, sent, file)
            val thumb = libraryFile(localId ?: file.id)?.localThumbPath
            if (localId != null) {
                remember("library_ids", "local_id", "server_id", localId, file.id)
                delete("cached_library_files", "id = ?", arrayOf(localId))
            }
            (sent.baseRevision ?: localId)?.takeIf { it != file.current.versionId }?.let { start ->
                remember("library_versions", "base", "version_id", start, file.current.versionId)
            }
            cacheLibraryFile(file)
            setLocalPaths(file.id, followUp.newerCopy, followUp.newerCopy?.let { file.current.versionId }, thumb)
            followUp.rows.forEach { storeOutbox(it) }
            if (followUp.newName != null) {
                renameFile(file.id, followUp.newName)
                enqueue(
                    OutboxOp.LibraryRenameFile,
                    targetId = file.id,
                    baseRevision = null,
                    payloadJson = OfflinePayloads.rename(RenamePayload(followUp.newName)),
                    stagedFilePath = null,
                    requiresUnmetered = false,
                )
            }
            sentIsNewest = followUp.newName == null && outboxItem(sent.id)?.state == OutboxState.Done
        }
        notifyChanged()
        return sentIsNewest
    }

    /** Follows this phone's own uploads from the version an edit started from to the newest one they made. */
    private fun latestOwnVersion(start: String): String {
        var version = start
        val seen = HashSet<String>()
        while (seen.add(version)) version = lookup("library_versions", "base", "version_id", version) ?: break
        return version
    }

    private fun lookup(table: String, key: String, value: String, id: String): String? =
        readable().query(table, arrayOf(value), "$key = ?", arrayOf(id), null, null, null).use { cursor ->
            if (cursor.moveToFirst()) cursor.getString(0) else null
        }

    private fun SQLiteDatabase.remember(table: String, key: String, value: String, id: String, target: String) {
        val values = ContentValues().apply {
            put(key, id)
            put(value, target)
        }
        insertWithOnConflict(table, null, values, SQLiteDatabase.CONFLICT_REPLACE)
    }

    @Synchronized
    fun libraryFolders(): List<CachedLibraryFolder> =
        readable().query(
            "cached_library_folders",
            null,
            "id NOT LIKE ?",
            arrayOf("$LocalIdPrefix%"),
            null,
            null,
            "name COLLATE NOCASE",
        ).use { cursor -> buildList { while (cursor.moveToNext()) add(cursor.toFolder()) } }.orEmpty()

    /** Folders plus any local placeholder folders, for Direct Share and the Library sheet. */
    @Synchronized
    override fun allLibraryFolders(): List<CachedLibraryFolder> =
        readable().query("cached_library_folders", null, null, null, null, null, "name COLLATE NOCASE").use { cursor ->
            buildList { while (cursor.moveToNext()) add(cursor.toFolder()) }
        }.orEmpty()

    @Synchronized
    override fun libraryFolder(id: String): CachedLibraryFolder? =
        readable().query("cached_library_folders", null, "id = ?", arrayOf(id), null, null, null).use { cursor ->
            if (cursor.moveToFirst()) cursor.toFolder() else null
        }

    @Synchronized
    fun libraryFiles(folderId: String?): List<CachedLibraryFile> {
        val (selection, args) = if (folderId == null) {
            "trashed = 0 AND folder_id IS NULL" to emptyArray<String>()
        } else {
            "trashed = 0 AND folder_id = ?" to arrayOf(folderId)
        }
        return readable().query("cached_library_files", null, selection, args, null, null, "name COLLATE NOCASE")
            .use { cursor -> buildList { while (cursor.moveToNext()) add(cursor.toFile()) } }.orEmpty()
    }

    @Synchronized
    override fun libraryFile(id: String): CachedLibraryFile? =
        readable().query("cached_library_files", null, "id = ?", arrayOf(id), null, null, null).use { cursor ->
            if (cursor.moveToFirst()) cursor.toFile() else null
        }

    @Synchronized
    fun searchLibraryFiles(query: String, limit: Int = 50): List<CachedLibraryFile> =
        readable().query(
            "cached_library_files",
            null,
            "trashed = 0 AND name LIKE ? ESCAPE '\\'",
            arrayOf("%${query.replace("%", "\\%").replace("_", "\\_")}%"),
            null,
            null,
            "name COLLATE NOCASE",
            limit.toString(),
        ).use { cursor -> buildList { while (cursor.moveToNext()) add(cursor.toFile()) } }.orEmpty()

    @Synchronized
    fun recentLibraryFiles(limit: Int = 50): List<CachedLibraryFile> =
        readable().query(
            "cached_library_files",
            null,
            "trashed = 0 AND id NOT LIKE ?",
            arrayOf("$LocalIdPrefix%"),
            null,
            null,
            "updated_at DESC",
            limit.toString(),
        ).use { cursor -> buildList { while (cursor.moveToNext()) add(cursor.toFile()) } }.orEmpty()

    @Synchronized
    fun insertPlaceholderFolder(id: String, parentId: String?, name: String) {
        writable().upsertFolder(CachedLibraryFolder(id, parentId, name, now(), now()))
        notifyChanged()
    }

    @Synchronized
    fun insertPlaceholderFile(
        id: String,
        folderId: String?,
        name: String,
        mimeType: String,
        stagedPath: String,
        thumbPath: String?,
    ) {
        writable().insertWithOnConflict(
            "cached_library_files",
            null,
            ContentValues().apply {
                put("id", id)
                put("folder_id", folderId)
                put("name", name)
                put("mime_type", mimeType)
                put("size_bytes", java.io.File(stagedPath).length())
                put("latest_version_id", "")
                put("favorite", 0)
                put("trashed", 0)
                put("updated_at", now().toString())
                put("local_cache_path", stagedPath)
                put("local_cache_version_id", "")
                put("local_thumb_path", thumbPath)
            },
            SQLiteDatabase.CONFLICT_REPLACE,
        )
        notifyChanged()
    }

    @Synchronized
    override fun setLocalPaths(fileId: String, cachePath: String?, versionId: String?, thumbPath: String?) {
        writable().update(
            "cached_library_files",
            ContentValues().apply {
                put("local_cache_path", cachePath)
                put("local_cache_version_id", versionId)
                put("local_thumb_path", thumbPath)
            },
            "id = ?",
            arrayOf(fileId),
        )
        notifyChanged()
    }

    @Synchronized
    fun setFileTrashed(id: String, trashed: Boolean) {
        writable().update("cached_library_files", ContentValues().apply { put("trashed", if (trashed) 1 else 0) }, "id = ?", arrayOf(id))
        notifyChanged()
    }

    @Synchronized
    fun renameFile(id: String, name: String) {
        writable().update("cached_library_files", ContentValues().apply { put("name", name) }, "id = ?", arrayOf(id))
        val pending = outboxForTarget(id).filter { it.op == OutboxOp.LibraryUploadNew || it.op == OutboxOp.LibraryUploadVersion }
        for (item in pending) {
            val payload = OfflinePayloads.decodeUpload(item.payloadJson) ?: continue
            writable().update(
                "sync_outbox",
                ContentValues().apply { put("payload_json", OfflinePayloads.upload(payload.copy(fileName = name))) },
                "id = ?",
                arrayOf(item.id),
            )
        }
        notifyChanged()
    }

    @Synchronized
    override fun renameFolder(id: String, name: String) {
        writable().update("cached_library_folders", ContentValues().apply { put("name", name) }, "id = ?", arrayOf(id))
        for (item in outboxForTarget(id).filter { it.op == OutboxOp.LibraryCreateFolder }) {
            val payload = OfflinePayloads.decodeFolder(item.payloadJson) ?: continue
            writable().update(
                "sync_outbox",
                ContentValues().apply { put("payload_json", OfflinePayloads.folder(payload.copy(name = name))) },
                "id = ?",
                arrayOf(item.id),
            )
        }
        notifyChanged()
    }

    @Synchronized
    override fun deleteLocalFolder(id: String) {
        transaction {
            execSQL("DELETE FROM cached_library_folders WHERE id = ?", arrayOf(id))
            execSQL("UPDATE cached_library_files SET folder_id = NULL WHERE folder_id = ?", arrayOf(id))
            execSQL("UPDATE cached_library_folders SET parent_id = NULL WHERE parent_id = ?", arrayOf(id))
            // Server deletion keeps the folder's files and child folders at the root; queued children must follow.
            val rows = mutableListOf<Pair<String, String>>()
            rawQuery("SELECT id, payload_json FROM sync_outbox WHERE payload_json LIKE ?", arrayOf("%$id%")).use { cursor ->
                while (cursor.moveToNext()) rows += cursor.getString(0) to cursor.getString(1)
            }
            for ((rowId, payload) in rows) {
                val upload = OfflinePayloads.decodeUpload(payload)
                if (upload != null && upload.folderId == id) {
                    execSQL(
                        "UPDATE sync_outbox SET payload_json = ?, updated_at = ? WHERE id = ?",
                        arrayOf<Any?>(OfflinePayloads.upload(upload.copy(folderId = null)), now(), rowId),
                    )
                    continue
                }
                val folder = OfflinePayloads.decodeFolder(payload)
                if (folder != null && folder.parentId == id) {
                    execSQL(
                        "UPDATE sync_outbox SET payload_json = ?, updated_at = ? WHERE id = ?",
                        arrayOf<Any?>(OfflinePayloads.folder(folder.copy(parentId = null)), now(), rowId),
                    )
                }
            }
        }
        notifyChanged()
    }

    /** Once a local folder exists on the server, every reference to its provisional id follows it. */
    @Synchronized
    override fun replaceFolderId(localId: String, serverId: String) {
        if (localId == serverId) return
        transaction {
            remember("library_ids", "local_id", "server_id", localId, serverId)
            val folder = libraryFolder(localId)
            if (folder != null) {
                execSQL("DELETE FROM cached_library_folders WHERE id = ?", arrayOf(localId))
                upsertFolder(folder.copy(id = serverId))
            }
            execSQL("UPDATE cached_library_folders SET parent_id = ? WHERE parent_id = ?", arrayOf(serverId, localId))
            execSQL("UPDATE cached_library_files SET folder_id = ? WHERE folder_id = ?", arrayOf(serverId, localId))
            val rows = mutableListOf<Pair<String, String>>()
            rawQuery("SELECT id, payload_json FROM sync_outbox WHERE payload_json LIKE ?", arrayOf("%$localId%")).use { cursor ->
                while (cursor.moveToNext()) rows += cursor.getString(0) to cursor.getString(1)
            }
            for ((id, payload) in rows) {
                val upload = OfflinePayloads.decodeUpload(payload)
                if (upload != null && upload.folderId == localId) {
                    val next = OfflinePayloads.upload(upload.copy(folderId = serverId))
                    execSQL("UPDATE sync_outbox SET payload_json = ?, updated_at = ? WHERE id = ?", arrayOf<Any?>(next, now(), id))
                    continue
                }
                val folder = OfflinePayloads.decodeFolder(payload)
                if (folder != null && folder.parentId == localId) {
                    val next = OfflinePayloads.folder(folder.copy(parentId = serverId))
                    execSQL("UPDATE sync_outbox SET payload_json = ?, updated_at = ? WHERE id = ?", arrayOf<Any?>(next, now(), id))
                }
            }
        }
        notifyChanged()
    }

    private fun SQLiteDatabase.upsertFolder(folder: CachedLibraryFolder) {
        insertWithOnConflict(
            "cached_library_folders",
            null,
            ContentValues().apply {
                put("id", folder.id)
                put("parent_id", folder.parentId)
                put("name", folder.name)
                put("updated_at", folder.updatedAt.toString())
                put("synced_at", folder.syncedAt)
            },
            SQLiteDatabase.CONFLICT_REPLACE,
        )
    }

    private fun SQLiteDatabase.upsertFile(file: CachedLibraryFile) {
        val existing = libraryFile(file.id)
        insertWithOnConflict("cached_library_files", null, file.toValues(existing), SQLiteDatabase.CONFLICT_REPLACE)
    }

    private fun LibraryFile.toCache() = CachedLibraryFile(
        id = id,
        folderId = folderId,
        name = name,
        mimeType = current.mediaType,
        sizeBytes = current.size,
        latestVersionId = current.versionId,
        favorite = favorite,
        trashed = trashed,
        updatedAt = updatedAt,
        localCachePath = null,
        localCacheVersionId = null,
        localThumbPath = null,
    )

    private fun LibraryFile.toCacheValues(): ContentValues {
        val cached = toCache()
        val existing = libraryFile(id)
        return ContentValues().apply {
            put("id", cached.id)
            put("folder_id", cached.folderId)
            put("name", cached.name)
            put("mime_type", cached.mimeType)
            put("size_bytes", cached.sizeBytes)
            put("latest_version_id", cached.latestVersionId)
            put("favorite", if (cached.favorite) 1 else 0)
            put("trashed", if (cached.trashed) 1 else 0)
            put("updated_at", cached.updatedAt.toString())
            put("local_cache_path", existing?.localCachePath)
            put("local_cache_version_id", existing?.localCacheVersionId)
            put("local_thumb_path", existing?.localThumbPath)
        }
    }

    private fun CachedLibraryFile.toValues(existing: CachedLibraryFile?) = ContentValues().apply {
        put("id", id)
        put("folder_id", folderId)
        put("name", name)
        put("mime_type", mimeType)
        put("size_bytes", sizeBytes)
        put("latest_version_id", latestVersionId)
        put("favorite", if (favorite) 1 else 0)
        put("trashed", if (trashed) 1 else 0)
        put("updated_at", updatedAt.toString())
        put("local_cache_path", localCachePath ?: existing?.localCachePath)
        put("local_cache_version_id", localCacheVersionId ?: existing?.localCacheVersionId)
        put("local_thumb_path", localThumbPath ?: existing?.localThumbPath)
    }

    private fun Cursor.toFolder() = CachedLibraryFolder(
        id = string("id"),
        parentId = nullableString("parent_id"),
        name = string("name"),
        updatedAt = string("updated_at").toLongOrNull() ?: 0L,
        syncedAt = long("synced_at"),
    )

    private fun Cursor.toFile() = CachedLibraryFile(
        id = string("id"),
        folderId = nullableString("folder_id"),
        name = string("name"),
        mimeType = string("mime_type"),
        sizeBytes = long("size_bytes"),
        latestVersionId = string("latest_version_id"),
        favorite = int("favorite") == 1,
        trashed = int("trashed") == 1,
        updatedAt = string("updated_at").toLongOrNull() ?: 0L,
        localCachePath = nullableString("local_cache_path"),
        localCacheVersionId = nullableString("local_cache_version_id"),
        localThumbPath = nullableString("local_thumb_path"),
    )

    // ---- Outbox ------------------------------------------------------------------------------------------------------

    @Synchronized
    override fun enqueue(
        op: OutboxOp,
        targetId: String?,
        baseRevision: String?,
        payloadJson: String,
        stagedFilePath: String?,
        requiresUnmetered: Boolean,
    ): String {
        val id = UUID.randomUUID().toString()
        val at = now()
        // Finished rows are evidence for a while, then only clutter. Keep a month.
        writable().execSQL("DELETE FROM sync_outbox WHERE state = ? AND updated_at < ?", arrayOf<Any?>(OutboxState.Done.wire, at - 30L * 24 * 60 * 60 * 1000))
        writable().insertOrThrow(
            "sync_outbox",
            null,
            ContentValues().apply {
                put("id", id)
                put("op_type", op.wire)
                put("target_id", targetId)
                put("base_revision", baseRevision)
                put("payload_json", payloadJson)
                put("staged_file_path", stagedFilePath)
                put("requires_unmetered", if (requiresUnmetered) 1 else 0)
                put("state", OutboxState.Pending.wire)
                put("attempt_count", 0)
                putNull("last_error")
                put("created_at", at)
                put("updated_at", at)
            },
        )
        notifyChanged()
        return id
    }

    @Synchronized
    override fun outboxItem(id: String): OutboxItem? =
        readable().query("sync_outbox", null, "id = ?", arrayOf(id), null, null, null).use { cursor ->
            if (cursor.moveToFirst()) cursor.toOutbox() else null
        }

    @Synchronized
    fun outbox(includeDone: Boolean = false): List<OutboxItem> {
        val selection = if (includeDone) null else "state != ?"
        val args = if (includeDone) null else arrayOf(OutboxState.Done.wire)
        return readable().query("sync_outbox", null, selection, args, null, null, "created_at, rowid")
            .use { cursor -> buildList { while (cursor.moveToNext()) add(cursor.toOutbox()) } }.orEmpty()
    }

    @Synchronized
    override fun pendingOutbox(skipUnmetered: Boolean): List<OutboxItem> {
        val selection = if (skipUnmetered) "state = ? AND requires_unmetered = 0" else "state = ?"
        val args = if (skipUnmetered) arrayOf(OutboxState.Pending.wire) else arrayOf(OutboxState.Pending.wire)
        return readable().query("sync_outbox", null, selection, args, null, null, "created_at, rowid")
            .use { cursor -> buildList { while (cursor.moveToNext()) add(cursor.toOutbox()) } }.orEmpty()
    }

    @Synchronized
    fun pendingCount(): Int = count("state = ?", arrayOf(OutboxState.Pending.wire)) +
        count("state = ?", arrayOf(OutboxState.Syncing.wire))

    @Synchronized
    fun failedCount(): Int = count("state = ?", arrayOf(OutboxState.Failed.wire))

    @Synchronized
    fun conflictCount(): Int = count("state = ?", arrayOf(OutboxState.Conflict.wire))

    @Synchronized
    fun conflictedOutbox(): List<OutboxItem> = readable().query(
        "sync_outbox", null, "state = ?", arrayOf(OutboxState.Conflict.wire), null, null, "created_at, rowid",
    ).use { cursor -> buildList { while (cursor.moveToNext()) add(cursor.toOutbox()) } }.orEmpty()

    @Synchronized
    override fun outboxForPage(pageId: String): List<OutboxItem> = readable().query(
        "sync_outbox",
        null,
        "target_id = ? AND state != ?",
        arrayOf(pageId, OutboxState.Done.wire),
        null,
        null,
        "created_at, rowid",
    ).use { cursor -> buildList { while (cursor.moveToNext()) add(cursor.toOutbox()) } }.orEmpty()

    @Synchronized
    fun outboxForTarget(targetId: String): List<OutboxItem> = readable().query(
        "sync_outbox",
        null,
        "target_id = ? AND state != ?",
        arrayOf(targetId, OutboxState.Done.wire),
        null,
        null,
        "created_at, rowid",
    ).use { cursor -> buildList { while (cursor.moveToNext()) add(cursor.toOutbox()) } }.orEmpty()

    @Synchronized
    override fun deleteLocalFile(id: String) {
        writable().delete("cached_library_files", "id = ?", arrayOf(id))
        notifyChanged()
    }

    @Synchronized
    override fun markSyncing(id: String) {
        updateState(id, OutboxState.Syncing, null)
    }

    @Synchronized
    override fun markDone(id: String) {
        updateState(id, OutboxState.Done, null)
        notifyChanged()
    }

    @Synchronized
    override fun markPending(id: String) {
        updateState(id, OutboxState.Pending, null)
        notifyChanged()
    }

    @Synchronized
    override fun markConflict(id: String, error: String?) {
        updateState(id, OutboxState.Conflict, error)
        notifyChanged()
    }

    @Synchronized
    override fun markFailed(id: String, error: String?) {
        writable().update(
            "sync_outbox",
            ContentValues().apply {
                put("state", OutboxState.Failed.wire)
                put("attempt_count", attemptCount(id) + 1)
                put("last_error", error)
                put("updated_at", now())
            },
            "id = ?",
            arrayOf(id),
        )
        notifyChanged()
    }

    /** Keeps a transient failure queued for a later drain. [countAttempt] is false when the server was not reached. */
    @Synchronized
    override fun recordTransientFailure(id: String, error: String?, countAttempt: Boolean) {
        val attempts = attemptCount(id) + if (countAttempt) 1 else 0
        writable().update(
            "sync_outbox",
            ContentValues().apply {
                put("state", OutboxState.Pending.wire)
                put("attempt_count", attempts)
                put("last_error", error)
                put("updated_at", now())
            },
            "id = ?",
            arrayOf(id),
        )
        notifyChanged()
    }

    @Synchronized
    override fun isUnchangedSyncing(id: String, expected: OutboxItem): Boolean =
        matchesExpectedSyncing(outboxItem(id), expected)

    @Synchronized
    override fun markDoneIfUnchanged(id: String, expected: OutboxItem): Boolean {
        var marked = false
        transaction {
            if (!matchesExpectedSyncing(outboxItem(id), expected)) return@transaction
            updateState(id, OutboxState.Done, null)
            marked = true
        }
        if (marked) notifyChanged()
        return marked
    }

    @Synchronized
    override fun completeKnowledgeSave(outboxId: String, expected: OutboxItem, page: KnowledgePageData): Boolean {
        var completed = false
        transaction {
            val current = outboxItem(outboxId)
            if (matchesExpectedSyncing(current, expected)) {
                upsertNode(page.toCache())
                updateBody(
                    CachedKnowledgeBody(
                        page.id, page.body, page.tags, page.revision, false, null, null, now(), page.updatedAt,
                    ),
                )
                updateState(outboxId, OutboxState.Done, null)
                completed = true
                return@transaction
            }
            // A newer edit arrived while this PUT was in flight: advance baseRevision to avoid a self-409
            // while keeping the newer local draft and pending outbox payload intact.
            if (current != null &&
                current.state == OutboxState.Pending &&
                current.op == OutboxOp.KnowledgeSave &&
                current.targetId == page.id &&
                current.baseRevision == expected.baseRevision
            ) {
                writable().update(
                    "sync_outbox",
                    ContentValues().apply {
                        put("base_revision", page.revision.toString())
                        put("updated_at", now())
                    },
                    "id = ?",
                    arrayOf(outboxId),
                )
                knowledgeNode(page.id)?.let { upsertNode(it.copy(revision = page.revision, syncedAt = now())) }
                knowledgeBody(page.id)?.let {
                    updateBody(it.copy(baseRevision = page.revision, localDirty = true, fetchedAt = now()))
                }
            }
        }
        notifyChanged()
        return completed
    }

    @Synchronized
    override fun completeKnowledgeCreate(outboxId: String, expected: OutboxItem, page: KnowledgePageData): Boolean {
        var completed = false
        transaction {
            val current = outboxItem(outboxId)
            upsertNode(page.toCache())
            if (matchesExpectedSyncing(current, expected)) {
                updateBody(
                    CachedKnowledgeBody(
                        page.id, page.body, page.tags, page.revision, false, null, null, now(), page.updatedAt,
                    ),
                )
                writable().update(
                    "sync_outbox",
                    ContentValues().apply {
                        put("target_id", page.id)
                        put("state", OutboxState.Done.wire)
                        putNull("last_error")
                        put("updated_at", now())
                    },
                    "id = ?",
                    arrayOf(outboxId),
                )
                completed = true
                return@transaction
            }
            // User edited the new page again while POST was in flight: turn the pending create into a save
            // targeting the created page so the newer text is sent without creating a duplicate page.
            if (current != null &&
                current.state == OutboxState.Pending &&
                current.op == OutboxOp.KnowledgeCreate
            ) {
                val payload = OfflinePayloads.decodeKnowledge(current.payloadJson)
                val node = knowledgeNode(page.id)
                if (node != null) {
                    upsertNode(
                        node.copy(
                            title = payload.title,
                            description = payload.description,
                            revision = page.revision,
                            syncedAt = now(),
                        ),
                    )
                }
                insertBody(
                    CachedKnowledgeBody(
                        pageId = page.id,
                        body = payload.body,
                        tags = payload.tags,
                        baseRevision = page.revision,
                        localDirty = true,
                        conflictServerBody = null,
                        conflictServerRevision = null,
                        fetchedAt = now(),
                        nodeUpdatedAt = page.updatedAt,
                    ),
                )
                writable().update(
                    "sync_outbox",
                    ContentValues().apply {
                        put("op_type", OutboxOp.KnowledgeSave.wire)
                        put("target_id", page.id)
                        put("base_revision", page.revision.toString())
                        put("updated_at", now())
                    },
                    "id = ?",
                    arrayOf(outboxId),
                )
            } else {
                updateBody(
                    CachedKnowledgeBody(
                        page.id, page.body, page.tags, page.revision, false, null, null, now(), page.updatedAt,
                    ),
                )
            }
        }
        notifyChanged()
        return completed
    }

    @Synchronized
    override fun discardKnowledgeDraft(pageId: String) {
        val existing = knowledgeBody(pageId) ?: return
        if (existing.conflictServerBody != null && existing.conflictServerRevision != null) {
            keepServerKnowledge(pageId)
            return
        }
        writable().delete("cached_knowledge_bodies", "page_id = ?", arrayOf(pageId))
        notifyChanged()
    }

    private fun matchesExpectedSyncing(current: OutboxItem?, expected: OutboxItem): Boolean =
        current != null &&
            current.state == OutboxState.Syncing &&
            current.op == expected.op &&
            current.payloadJson == expected.payloadJson &&
            current.baseRevision == expected.baseRevision &&
            current.stagedFilePath == expected.stagedFilePath

    @Synchronized
    override fun resetForRetry(id: String) {
        writable().update(
            "sync_outbox",
            ContentValues().apply {
                put("state", OutboxState.Pending.wire)
                put("attempt_count", 0)
                putNull("last_error")
                put("updated_at", now())
            },
            "id = ?",
            arrayOf(id),
        )
        notifyChanged()
    }

    private fun SQLiteDatabase.storeOutbox(item: OutboxItem) {
        update(
            "sync_outbox",
            ContentValues().apply {
                put("op_type", item.op.wire)
                put("target_id", item.targetId)
                put("base_revision", item.baseRevision)
                put("payload_json", item.payloadJson)
                put("staged_file_path", item.stagedFilePath)
                put("requires_unmetered", if (item.requiresUnmetered) 1 else 0)
                put("state", item.state.wire)
                put("attempt_count", item.attemptCount)
                put("last_error", item.lastError)
                put("updated_at", now())
            },
            "id = ?",
            arrayOf(item.id),
        )
    }

    @Synchronized
    override fun rewritePayload(id: String, op: OutboxOp?, payloadJson: String?, baseRevision: String?, targetId: String?) {
        val values = ContentValues().apply {
            put("updated_at", now())
            put("state", OutboxState.Pending.wire)
            putNull("last_error")
            if (op != null) put("op_type", op.wire)
            if (payloadJson != null) put("payload_json", payloadJson)
            if (baseRevision != null) put("base_revision", baseRevision)
            if (targetId != null) put("target_id", targetId)
        }
        writable().update("sync_outbox", values, "id = ?", arrayOf(id))
        notifyChanged()
    }

    @Synchronized
    override fun recordOutboxTarget(id: String, targetId: String) {
        writable().update(
            "sync_outbox",
            ContentValues().apply {
                put("target_id", targetId)
                put("updated_at", now())
            },
            "id = ?",
            arrayOf(id),
        )
        notifyChanged()
    }

    @Synchronized
    override fun rewriteAsNewUpload(id: String, payloadJson: String) {
        writable().update(
            "sync_outbox",
            ContentValues().apply {
                put("op_type", OutboxOp.LibraryUploadNew.wire)
                put("payload_json", payloadJson)
                putNull("base_revision")
                putNull("target_id")
                put("state", OutboxState.Pending.wire)
                putNull("last_error")
                put("updated_at", now())
            },
            "id = ?",
            arrayOf(id),
        )
        notifyChanged()
    }

    @Synchronized
    override fun deleteOutbox(id: String) {
        writable().delete("sync_outbox", "id = ?", arrayOf(id))
        notifyChanged()
    }

    private fun updateState(id: String, state: OutboxState, error: String?) {
        writable().update(
            "sync_outbox",
            ContentValues().apply {
                put("state", state.wire)
                put("last_error", error)
                put("updated_at", now())
            },
            "id = ?",
            arrayOf(id),
        )
    }

    private fun attemptCount(id: String): Int = readable().query(
        "sync_outbox", arrayOf("attempt_count"), "id = ?", arrayOf(id), null, null, null,
    ).use { if (it.moveToFirst()) it.getInt(0) else 0 }

    private fun count(selection: String, args: Array<String>): Int = readable().query(
        "sync_outbox", arrayOf("COUNT(*)"), selection, args, null, null, null,
    ).use { if (it.moveToFirst()) it.getInt(0) else 0 }

    private fun Cursor.toOutbox() = OutboxItem(
        id = string("id"),
        op = OutboxOp.parse(string("op_type")) ?: OutboxOp.KnowledgeAppend,
        targetId = nullableString("target_id"),
        baseRevision = nullableString("base_revision"),
        payloadJson = string("payload_json"),
        stagedFilePath = nullableString("staged_file_path"),
        requiresUnmetered = int("requires_unmetered") == 1,
        state = OutboxState.parse(string("state")),
        attemptCount = int("attempt_count"),
        lastError = nullableString("last_error"),
        createdAt = long("created_at"),
        updatedAt = long("updated_at"),
    )

    // ---- Read-only offline caches (v2) ------------------------------------------------------------------------------

    @Synchronized
    override fun cacheChatCatalog(
        agents: List<ChatAgent>,
        defaultAgentId: String?,
        sessions: List<Session>,
        replaceSessions: Boolean,
    ) {
        val at = now()
        transaction {
            if (agents.isNotEmpty() || replaceSessions) {
                val keepAgents = agents.mapTo(HashSet()) { it.id }
                if (replaceSessions) {
                    val existing = mutableListOf<String>()
                    rawQuery("SELECT id FROM cached_agents", emptyArray()).use { cursor ->
                        while (cursor.moveToNext()) existing += cursor.getString(0)
                    }
                    existing.filterNot { it in keepAgents }.forEach {
                        execSQL("DELETE FROM cached_agents WHERE id = ?", arrayOf(it))
                    }
                }
                for (agent in agents) {
                    upsertAgent(agent, isDefault = agent.id == defaultAgentId, syncedAt = at)
                }
            }
            if (replaceSessions) {
                val keepSessions = sessions.mapTo(HashSet()) { it.id }
                val existing = mutableListOf<String>()
                rawQuery("SELECT id FROM cached_sessions", emptyArray()).use { cursor ->
                    while (cursor.moveToNext()) existing += cursor.getString(0)
                }
                existing.filterNot { it in keepSessions }.forEach {
                    execSQL("DELETE FROM cached_sessions WHERE id = ?", arrayOf(it))
                }
            }
            for (session in sessions) {
                upsertSession(session, syncedAt = at)
            }
        }
        chatsChanged.tryEmit(Unit)
    }

    @Synchronized
    override fun upsertCachedSession(session: Session) {
        writable().upsertSession(session, now())
        chatsChanged.tryEmit(Unit)
    }

    @Synchronized
    override fun removeCachedSessions(ids: Set<String>) {
        if (ids.isEmpty()) return
        transaction {
            for (id in ids) {
                execSQL("DELETE FROM cached_sessions WHERE id = ?", arrayOf(id))
                execSQL("DELETE FROM cached_chat_transcripts WHERE session_id = ?", arrayOf(id))
            }
        }
        chatsChanged.tryEmit(Unit)
    }

    @Synchronized
    override fun upsertCachedAgent(agent: ChatAgent) {
        val wasDefault = readable().query("cached_agents", arrayOf("is_default"), "id = ?", arrayOf(agent.id), null, null, null).use {
            it.moveToFirst() && it.getInt(0) == 1
        }
        writable().upsertAgent(agent, isDefault = wasDefault, syncedAt = now())
        chatsChanged.tryEmit(Unit)
    }

    @Synchronized
    override fun removeCachedAgent(id: String) {
        writable().delete("cached_agents", "id = ?", arrayOf(id))
        chatsChanged.tryEmit(Unit)
    }

    @Synchronized
    override fun cachedAgents(): Pair<List<ChatAgent>, String?> {
        var defaultId: String? = null
        val agents = readable().query("cached_agents", arrayOf("id", "is_default", "json"), null, null, null, null, "name COLLATE NOCASE").use { cursor ->
            buildList {
                while (cursor.moveToNext()) {
                    val agent = OfflineCacheCodecs.decodeAgent(cursor.getString(2).orEmpty()) ?: continue
                    if (cursor.getInt(1) == 1) defaultId = cursor.getString(0)
                    add(agent)
                }
            }
        }
        return agents to (defaultId ?: agents.firstOrNull()?.id)
    }

    @Synchronized
    override fun cachedSessions(): List<Session> =
        readable().query("cached_sessions", arrayOf("json"), null, null, null, null, "pinned DESC, updated_at DESC").use { cursor ->
            buildList {
                while (cursor.moveToNext()) {
                    OfflineCacheCodecs.decodeSession(cursor.getString(0).orEmpty())?.let(::add)
                }
            }
        }

    @Synchronized
    override fun cacheChatTranscript(sessionId: String, beforeCursor: String?, messages: List<Message>) {
        val capped = messages.filterNot(Message::internal).takeLast(MaxMessagesPerTranscript)
        val encoded = OfflineCacheCodecs.encodeNewestMessages(capped, MaxTranscriptBytes) ?: return forgetChatTranscript(sessionId)
        val at = now()
        transaction {
            insertWithOnConflict(
                "cached_chat_transcripts",
                null,
                ContentValues().apply {
                    put("session_id", sessionId)
                    put("before_cursor", beforeCursor)
                    put("messages_json", encoded)
                    put("fetched_at", at)
                },
                SQLiteDatabase.CONFLICT_REPLACE,
            )
            // Keep Home & pinned chats first, then newest fetched_at, up to MaxCachedTranscripts.
            val keep = mutableSetOf<String>()
            rawQuery(
                """
                SELECT t.session_id
                FROM cached_chat_transcripts t
                LEFT JOIN cached_sessions s ON s.id = t.session_id
                ORDER BY
                    CASE WHEN s.origin = 'home' OR s.pinned = 1 THEN 1 ELSE 0 END DESC,
                    t.fetched_at DESC
                """.trimIndent(),
                emptyArray(),
            ).use { cursor ->
                val toDelete = mutableListOf<String>()
                while (cursor.moveToNext()) {
                    val id = cursor.getString(0)
                    if (keep.size < MaxCachedTranscripts) keep += id else toDelete += id
                }
                for (id in toDelete) {
                    execSQL("DELETE FROM cached_chat_transcripts WHERE session_id = ?", arrayOf(id))
                }
            }
        }
    }

    @Synchronized
    override fun cachedChatTranscript(sessionId: String): CachedChatTranscript? = try {
        readTranscript(sessionId)
    } catch (_: SQLiteException) {
        // Android refuses a row over 2 MB, which earlier versions could store. The server still has the chat.
        forgetChatTranscript(sessionId)
        null
    }

    private fun forgetChatTranscript(sessionId: String) {
        writable().delete("cached_chat_transcripts", "session_id = ?", arrayOf(sessionId))
    }

    private fun readTranscript(sessionId: String): CachedChatTranscript? =
        readable().query(
            "cached_chat_transcripts",
            arrayOf("session_id", "before_cursor", "messages_json", "fetched_at"),
            "session_id = ?",
            arrayOf(sessionId),
            null,
            null,
            null,
        ).use { cursor ->
            if (!cursor.moveToFirst()) return@use null
            CachedChatTranscript(
                sessionId = cursor.string("session_id"),
                beforeCursor = cursor.nullableString("before_cursor"),
                messages = OfflineCacheCodecs.decodeMessages(cursor.string("messages_json")),
                fetchedAt = cursor.long("fetched_at"),
            )
        }

    @Synchronized
    override fun cachedChatTranscriptTimestamp(sessionId: String): Long? =
        readable().query(
            "cached_chat_transcripts",
            arrayOf("fetched_at"),
            "session_id = ?",
            arrayOf(sessionId),
            null,
            null,
            null,
        ).use { cursor ->
            if (cursor.moveToFirst()) cursor.getLong(0) else null
        }

    @Synchronized
    override fun searchCachedChats(query: String, agentId: String?, limit: Int): List<HistoryHit> {
        val needle = query.trim().lowercase()
        if (needle.isEmpty()) return emptyList()
        val sessions = cachedSessions()
            .filter { agentId == null || it.agentId == agentId }
            .associateBy { it.id }
        val results = mutableListOf<HistoryHit>()
        val cached = readable().query("cached_chat_transcripts", arrayOf("session_id"), null, null, null, null, "fetched_at DESC")
            .use { cursor -> buildList { while (cursor.moveToNext()) add(cursor.getString(0)) } }
        for (sessionId in cached) {
            if (results.size >= limit) break
            val session = sessions[sessionId] ?: continue
            for (message in cachedChatTranscript(sessionId)?.messages.orEmpty().asReversed()) {
                if (results.size >= limit) break
                if (message.internal) continue
                val idx = message.text.lowercase().indexOf(needle)
                if (idx >= 0) {
                    results += HistoryHit(
                        id = "local:$sessionId:${message.id}",
                        sessionId = sessionId,
                        title = session.title,
                        messageId = message.id,
                        snippet = excerpt(message.text, idx, needle.length),
                    )
                }
            }
        }
        return results
    }

    private fun SQLiteDatabase.upsertAgent(agent: ChatAgent, isDefault: Boolean, syncedAt: Long) {
        insertWithOnConflict(
            "cached_agents",
            null,
            ContentValues().apply {
                put("id", agent.id)
                put("name", agent.name)
                put("home_session_id", agent.homeSessionId)
                put("is_default", if (isDefault) 1 else 0)
                put("json", OfflineCacheCodecs.encodeAgent(agent))
                put("synced_at", syncedAt)
            },
            SQLiteDatabase.CONFLICT_REPLACE,
        )
    }

    private fun SQLiteDatabase.upsertSession(session: Session, syncedAt: Long) {
        insertWithOnConflict(
            "cached_sessions",
            null,
            ContentValues().apply {
                put("id", session.id)
                put("agent_id", session.agentId)
                put("title", session.title)
                put("origin", session.origin)
                put("pinned", if (session.pinned) 1 else 0)
                put("updated_at", session.updatedAt)
                put("json", OfflineCacheCodecs.encodeSession(session))
                put("synced_at", syncedAt)
            },
            SQLiteDatabase.CONFLICT_REPLACE,
        )
    }

    @Synchronized
    override fun cacheSpaces(status: String, spaces: List<SpaceSummary>) {
        val at = now()
        val keepIds = spaces.mapTo(HashSet()) { it.id }
        transaction {
            val stale = mutableListOf<String>()
            rawQuery("SELECT id FROM cached_spaces WHERE status = ?", arrayOf(status)).use { cursor ->
                while (cursor.moveToNext()) {
                    val id = cursor.getString(0)
                    if (id !in keepIds) stale += id
                }
            }
            for (id in stale) {
                execSQL("DELETE FROM cached_spaces WHERE id = ?", arrayOf(id))
            }
            for (space in spaces) {
                upsertSpace(space, at)
            }
        }
        spacesChanged.tryEmit(Unit)
    }

    @Synchronized
    override fun upsertCachedSpace(space: SpaceSummary) {
        writable().upsertSpace(space, now())
        spacesChanged.tryEmit(Unit)
    }

    @Synchronized
    override fun removeCachedSpace(id: String) {
        transaction {
            execSQL("DELETE FROM cached_spaces WHERE id = ?", arrayOf(id))
            execSQL("DELETE FROM cached_space_details WHERE space_id = ?", arrayOf(id))
            execSQL("DELETE FROM cached_space_canvas_frames WHERE space_id = ?", arrayOf(id))
        }
        spacesChanged.tryEmit(Unit)
    }

    @Synchronized
    override fun cachedSpaces(status: String?, query: String?, tag: String?): List<SpaceSummary> {
        val selection = if (!status.isNullOrBlank()) "status = ?" else null
        val args = if (!status.isNullOrBlank()) arrayOf(status) else null
        val needle = query?.trim()?.lowercase().orEmpty()
        val wantedTag = tag?.trim()?.lowercase().orEmpty()
        val decoded = readable().query(
            "cached_spaces",
            arrayOf("json"),
            selection,
            args,
            null,
            null,
            "pinned DESC, updated_at DESC",
        ).use { cursor ->
            buildList {
                while (cursor.moveToNext()) {
                    OfflineCacheCodecs.decodeSpaceSummary(cursor.getString(0).orEmpty())?.let(::add)
                }
            }
        }
        return sortSpaces(
            decoded.filter { space ->
                val matchesQuery = needle.isEmpty() ||
                    space.title.lowercase().contains(needle) ||
                    space.description.lowercase().contains(needle) ||
                    space.tags.any { it.lowercase().contains(needle) }
                val matchesTag = wantedTag.isEmpty() || space.tags.any { it.lowercase() == wantedTag }
                matchesQuery && matchesTag
            },
        )
    }

    @Synchronized
    override fun cachedSpaceTags(): List<String> {
        val seen = LinkedHashMap<String, String>()
        for (space in cachedSpaces(status = null)) {
            for (tag in space.tags) {
                seen.putIfAbsent(tag.lowercase(), tag)
            }
        }
        return seen.values.sortedBy { it.lowercase() }
    }

    @Synchronized
    override fun cacheSpaceDetail(detail: SpaceDetail) {
        val at = now()
        transaction {
            upsertSpace(detail.space, at)
            insertWithOnConflict(
                "cached_space_details",
                null,
                ContentValues().apply {
                    put("space_id", detail.space.id)
                    put("revision", detail.space.revision)
                    put("json", OfflineCacheCodecs.encodeSpaceDetail(detail))
                    put("fetched_at", at)
                },
                SQLiteDatabase.CONFLICT_REPLACE,
            )
            val toDelete = mutableListOf<String>()
            var kept = 0
            rawQuery(
                """
                SELECT d.space_id
                FROM cached_space_details d
                LEFT JOIN cached_spaces s ON s.id = d.space_id
                ORDER BY COALESCE(s.pinned, 0) DESC, d.fetched_at DESC
                """.trimIndent(),
                emptyArray(),
            ).use { cursor ->
                while (cursor.moveToNext()) {
                    if (kept < MaxCachedSpaceDetails) kept++ else toDelete += cursor.getString(0)
                }
            }
            for (id in toDelete) {
                execSQL("DELETE FROM cached_space_details WHERE space_id = ?", arrayOf(id))
                execSQL("DELETE FROM cached_space_canvas_frames WHERE space_id = ?", arrayOf(id))
            }
        }
        spacesChanged.tryEmit(Unit)
    }

    @Synchronized
    override fun cachedSpaceDetail(spaceId: String): SpaceDetail? =
        readable().query("cached_space_details", arrayOf("json"), "space_id = ?", arrayOf(spaceId), null, null, null).use { cursor ->
            if (!cursor.moveToFirst()) null else OfflineCacheCodecs.decodeSpaceDetail(cursor.getString(0).orEmpty())
        }

    @Synchronized
    override fun cacheSpaceCanvasFrame(spaceId: String, contentKey: String, nonce: String, html: String, csp: String?) {
        writable().insertWithOnConflict(
            "cached_space_canvas_frames",
            null,
            ContentValues().apply {
                put("space_id", spaceId)
                put("content_key", contentKey)
                put("nonce", nonce)
                put("html", html)
                put("csp", csp)
                put("fetched_at", now())
            },
            SQLiteDatabase.CONFLICT_REPLACE,
        )
    }

    @Synchronized
    override fun cachedSpaceCanvasFrame(spaceId: String, contentKey: String): CachedCanvasFrame? =
        readable().query(
            "cached_space_canvas_frames",
            arrayOf("space_id", "content_key", "nonce", "html", "csp", "fetched_at"),
            "space_id = ? AND content_key = ?",
            arrayOf(spaceId, contentKey),
            null,
            null,
            null,
        ).use { cursor ->
            if (!cursor.moveToFirst()) return@use null
            CachedCanvasFrame(
                spaceId = cursor.string("space_id"),
                contentKey = cursor.string("content_key"),
                nonce = cursor.string("nonce"),
                html = cursor.string("html"),
                csp = cursor.nullableString("csp"),
                fetchedAt = cursor.long("fetched_at"),
            )
        }

    private fun SQLiteDatabase.upsertSpace(space: SpaceSummary, syncedAt: Long) {
        insertWithOnConflict(
            "cached_spaces",
            null,
            ContentValues().apply {
                put("id", space.id)
                put("status", space.status.wire)
                put("pinned", if (space.pinned) 1 else 0)
                put("updated_at", space.updatedAt)
                put("json", OfflineCacheCodecs.encodeSpaceSummary(space))
                put("synced_at", syncedAt)
            },
            SQLiteDatabase.CONFLICT_REPLACE,
        )
    }

    @Synchronized
    override fun knowledgePageIdsNeedingBody(limit: Int): List<String> =
        readable().rawQuery(
            """
            SELECT n.id
            FROM cached_knowledge_nodes n
            LEFT JOIN cached_knowledge_bodies b ON b.page_id = n.id
            WHERE b.page_id IS NULL
               OR (b.local_dirty = 0 AND b.node_updated_at < CAST(n.updated_at AS INTEGER))
            ORDER BY n.is_inbox DESC, n.pinned DESC, CAST(n.updated_at AS INTEGER) DESC
            LIMIT ?
            """.trimIndent(),
            arrayOf(limit.toString()),
        ).use { cursor ->
            buildList {
                while (cursor.moveToNext()) add(cursor.getString(0))
            }
        }

    @Synchronized
    override fun cachedKnowledgeAncestors(pageId: String): List<KnowledgeLink> {
        val nodes = knowledgeTree().associateBy { it.id }
        val result = mutableListOf<KnowledgeLink>()
        val visited = mutableSetOf(pageId)
        var currentParent = nodes[pageId]?.parentId
        while (currentParent != null && visited.add(currentParent)) {
            val node = nodes[currentParent] ?: break
            result += KnowledgeLink(node.id, node.title)
            currentParent = node.parentId
        }
        return result.asReversed()
    }

    @Synchronized
    override fun cachedKnowledgeChildren(pageId: String): List<KnowledgeNode> {
        val all = knowledgeTree()
        val counts = all.groupingBy { it.parentId }.eachCount()
        return all.filter { it.parentId == pageId }.map { node ->
            KnowledgeNode(
                id = node.id,
                parentId = node.parentId,
                title = node.title,
                description = node.description,
                updatedAt = node.updatedAt,
                updatedBy = "",
                locked = node.locked,
                pinned = node.pinned,
                inbox = node.inbox,
                childCount = counts[node.id] ?: 0,
                trashedAt = null,
            )
        }
    }

    @Synchronized
    override fun searchCachedKnowledge(query: String, tags: List<String>, limit: Int): List<KnowledgeHit> {
        val needle = query.trim().lowercase()
        val requiredTags = tags.map { it.trim().lowercase() }.filter { it.isNotEmpty() }.toSet()
        if (needle.isEmpty() && requiredTags.isEmpty()) return emptyList()
        val nodes = knowledgeTree()
        val nodeById = nodes.associateBy { it.id }
        val bodies = mutableMapOf<String, CachedKnowledgeBody>()
        readable().query("cached_knowledge_bodies", null, null, null, null, null, null).use { cursor ->
            while (cursor.moveToNext()) {
                val body = cursor.toBody()
                bodies[body.pageId] = body
            }
        }
        val hits = mutableListOf<KnowledgeHit>()
        for (node in nodes) {
            if (hits.size >= limit) break
            val body = bodies[node.id]
            val pageTags = body?.tags.orEmpty().map { it.lowercase() }.toSet()
            if (!requiredTags.all { it in pageTags }) continue
            val titleMatch = needle.isNotEmpty() && node.title.lowercase().contains(needle)
            val descMatch = needle.isNotEmpty() && node.description.lowercase().contains(needle)
            val bodyIdx = if (needle.isNotEmpty()) body?.body?.lowercase()?.indexOf(needle) ?: -1 else -1
            if (needle.isNotEmpty() && !titleMatch && !descMatch && bodyIdx < 0) continue
            val path = buildAncestorPath(node.id, nodeById)
            val snippet = when {
                bodyIdx >= 0 && body != null -> excerpt(body.body, bodyIdx, needle.length)
                node.description.isNotBlank() -> node.description.take(180)
                else -> body?.body?.take(180).orEmpty()
            }
            hits += KnowledgeHit(
                pageId = node.id,
                title = node.title,
                path = path,
                section = "",
                snippet = snippet,
                updatedAt = node.updatedAt,
            )
        }
        return hits
    }

    private fun buildAncestorPath(pageId: String, nodes: Map<String, CachedKnowledgeNode>): String {
        val parts = mutableListOf<String>()
        val visited = mutableSetOf(pageId)
        var parentId = nodes[pageId]?.parentId
        while (parentId != null && visited.add(parentId)) {
            val node = nodes[parentId] ?: break
            parts += node.title
            parentId = node.parentId
        }
        return parts.asReversed().joinToString(" / ")
    }

    @Synchronized
    override fun cachedLibraryFiles(query: LibraryQuery): List<LibraryFile> {
        val trashedFlag = if (query.tab == LibraryTab.Trash) 1 else 0
        val all = readable().query("cached_library_files", null, "trashed = ?", arrayOf(trashedFlag.toString()), null, null, null).use { cursor ->
            buildList { while (cursor.moveToNext()) add(cursor.toFile()) }
        }
        val needle = query.text.trim().lowercase()
        val filtered = all.filter { file ->
            if (query.tab == LibraryTab.Favorites && !file.favorite) return@filter false
            val matchesFolder = when {
                query.tab != LibraryTab.All -> query.folderId == null || file.folderId == query.folderId
                query.filtered && query.folderId == null -> true
                else -> file.folderId == query.folderId
            }
            if (!matchesFolder) return@filter false
            if (needle.isNotEmpty() && !file.name.lowercase().contains(needle)) return@filter false
            if (query.type.isNotEmpty() && !matchesLibraryType(file.name, file.mimeType, query.type)) return@filter false
            true
        }
        val sorted = when (query.sort) {
            LibrarySort.Recent -> filtered.sortedByDescending { it.updatedAt }
            LibrarySort.Oldest -> filtered.sortedBy { it.updatedAt }
            LibrarySort.Name -> filtered.sortedBy { it.name.lowercase() }
        }
        return sorted.map { it.toLibraryFile() }
    }

    @Synchronized
    override fun cachedLibraryFileAsDetail(fileId: String): LibraryDetail? {
        val cached = libraryFile(fileId) ?: return null
        val file = cached.toLibraryFile()
        val folderName = cached.folderId?.let { libraryFolder(it)?.name }
        return LibraryDetail(
            file = file,
            versions = listOf(file.current),
            folderName = folderName,
            chats = emptyList(),
        )
    }

    private fun CachedLibraryFile.toLibraryFile() = LibraryFile(
        id = id,
        name = name,
        origin = "upload",
        creator = "",
        createdAt = updatedAt,
        updatedAt = updatedAt,
        favorite = favorite,
        trashedAt = if (trashed) updatedAt else null,
        current = LibraryVersion(
            fileId = id,
            versionId = latestVersionId,
            number = 1,
            name = name,
            mediaType = mimeType,
            size = sizeBytes,
            createdAt = updatedAt,
            creator = "",
        ),
        folderId = folderId,
        localThumbPath = localThumbPath,
        pendingUpload = id.startsWith(LocalIdPrefix),
    )

    private fun matchesLibraryType(name: String, mediaType: String, type: String): Boolean {
        val kind = previewKind(name, mediaType)
        return when (type.lowercase()) {
            "image" -> kind == PreviewKind.Image
            "pdf" -> kind == PreviewKind.Pdf
            "office" -> kind == PreviewKind.Office
            "markdown" -> kind == PreviewKind.Markdown
            "text" -> kind == PreviewKind.Text
            "csv" -> kind == PreviewKind.Csv
            "html" -> kind == PreviewKind.Html
            "audio" -> kind == PreviewKind.Audio
            "video" -> kind == PreviewKind.Video
            else -> true
        }
    }

    @Synchronized
    override fun clearReadCaches() {
        transaction {
            execSQL("DELETE FROM cached_agents")
            execSQL("DELETE FROM cached_sessions")
            execSQL("DELETE FROM cached_chat_transcripts")
            execSQL("DELETE FROM cached_spaces")
            execSQL("DELETE FROM cached_space_details")
            execSQL("DELETE FROM cached_space_canvas_frames")
            execSQL("DELETE FROM cached_knowledge_bodies WHERE local_dirty = 0")
            execSQL("DELETE FROM cached_library_files WHERE id NOT LIKE ?", arrayOf("$LocalIdPrefix%"))
            execSQL(
                "DELETE FROM cached_library_folders WHERE id NOT LIKE ? AND id NOT IN (SELECT folder_id FROM cached_library_files WHERE folder_id IS NOT NULL)",
                arrayOf("$LocalIdPrefix%"),
            )
            execSQL(
                "UPDATE cached_library_files SET local_cache_path = NULL, local_cache_version_id = NULL, local_thumb_path = NULL WHERE id NOT LIKE ?",
                arrayOf("$LocalIdPrefix%"),
            )
        }
        notifyChanged()
    }

    @Synchronized
    override fun pendingStagedAndPlaceholderPaths(): Set<String> {
        val paths = mutableSetOf<String>()
        readable().query(
            "sync_outbox",
            arrayOf("staged_file_path"),
            "state != ? AND staged_file_path IS NOT NULL",
            arrayOf(OutboxState.Done.wire),
            null,
            null,
            null,
        ).use { cursor ->
            while (cursor.moveToNext()) cursor.getString(0)?.takeIf { it.isNotBlank() }?.let(paths::add)
        }
        readable().query(
            "cached_library_files",
            arrayOf("local_cache_path", "local_thumb_path"),
            "id LIKE ?",
            arrayOf("$LocalIdPrefix%"),
            null,
            null,
            null,
        ).use { cursor ->
            while (cursor.moveToNext()) {
                if (!cursor.isNull(0)) cursor.getString(0)?.takeIf { it.isNotBlank() }?.let(paths::add)
                if (!cursor.isNull(1)) cursor.getString(1)?.takeIf { it.isNotBlank() }?.let(paths::add)
            }
        }
        return paths
    }

    private fun excerpt(text: String, matchIndex: Int, matchLength: Int): String {
        val start = (matchIndex - 50).coerceAtLeast(0)
        val end = (matchIndex + matchLength + 110).coerceAtMost(text.length)
        val snippet = text.substring(start, end).replace(Regex("\\s+"), " ").trim()
        return buildString {
            if (start > 0) append("…")
            append(snippet)
            if (end < text.length) append("…")
        }
    }

    companion object {
        const val MaxMessagesPerTranscript = 100
        /** Half of the 2 MB that Android reads as one row. */
        const val MaxTranscriptBytes = 1024 * 1024
        const val MaxCachedTranscripts = 50
        const val MaxCachedSpaceDetails = 40
        private const val OwnerServerUrlKey = "owner_server_url"
    }

    // ---- Common ------------------------------------------------------------------------------------------------------

    /** Removes every cached row and queued change. Staged files are the caller's to delete. */
    @Synchronized
    fun wipe() {
        runCatching {
            transaction {
                execSQL("DELETE FROM cached_knowledge_nodes")
                execSQL("DELETE FROM cached_knowledge_bodies")
                execSQL("DELETE FROM cached_library_folders")
                execSQL("DELETE FROM cached_library_files")
                execSQL("DELETE FROM cached_agents")
                execSQL("DELETE FROM cached_sessions")
                execSQL("DELETE FROM cached_chat_transcripts")
                execSQL("DELETE FROM cached_spaces")
                execSQL("DELETE FROM cached_space_details")
                execSQL("DELETE FROM cached_space_canvas_frames")
                execSQL("DELETE FROM sync_outbox")
                execSQL("DELETE FROM offline_meta")
                execSQL("DELETE FROM library_ids")
                execSQL("DELETE FROM library_versions")
            }
            helper.wipe()
        }
        notifyChanged()
    }

    @Synchronized
    override fun ownerServerUrl(): String? =
        readable().query(
            "offline_meta",
            arrayOf("value"),
            "key = ?",
            arrayOf(OwnerServerUrlKey),
            null,
            null,
            null,
        ).use { cursor ->
            if (cursor.moveToFirst()) cursor.getString(0).takeIf { it.isNotBlank() } else null
        }

    @Synchronized
    fun setOwnerServerUrl(serverUrl: String) {
        val normalized = if (serverUrl == UnknownOwner) serverUrl else dev.rei.android.data.ReiApi(serverUrl).serverUrl
        writable().insertWithOnConflict(
            "offline_meta",
            null,
            ContentValues().apply {
                put("key", OwnerServerUrlKey)
                put("value", normalized)
            },
            SQLiteDatabase.CONFLICT_REPLACE,
        )
    }

    /** What this phone knows of the server its data came from, the newest files first. */
    @Synchronized
    fun serverIds(): ServerIds {
        fun ids(sql: String) = readable().rawQuery(sql, emptyArray()).use { cursor ->
            buildList { while (cursor.moveToNext()) add(cursor.getString(0)) }.filterNot { it.startsWith(LocalIdPrefix) }
        }
        return ServerIds(
            pages = ids("SELECT id FROM cached_knowledge_nodes UNION SELECT page_id FROM cached_knowledge_bodies").toSet(),
            files = ids("SELECT id FROM cached_library_files ORDER BY CAST(updated_at AS INTEGER) DESC"),
        )
    }

    /** Queued work that may be from another server: it stays, but each item goes only when the person says so. */
    @Synchronized
    fun holdOutboxForReview() {
        clearReadCaches()
        writable().update(
            "sync_outbox",
            ContentValues().apply {
                put("state", OutboxState.Failed.wire)
                put("last_error", SyncErrors.EarlierSignIn)
                put("updated_at", now())
            },
            "state != ?",
            arrayOf(OutboxState.Done.wire),
        )
        notifyChanged()
    }

    @Synchronized
    fun hasAccountData(): Boolean {
        val tables = listOf(
            "sync_outbox",
            "cached_knowledge_nodes",
            "cached_knowledge_bodies",
            "cached_library_folders",
            "cached_library_files",
            "cached_sessions",
            "cached_chat_transcripts",
            "cached_spaces",
        )
        val db = readable()
        return tables.any { table ->
            db.rawQuery("SELECT 1 FROM $table LIMIT 1", emptyArray()).use { it.moveToFirst() }
        }
    }

    private fun Cursor.string(column: String): String = getString(getColumnIndexOrThrow(column)).orEmpty()
    private fun Cursor.nullableString(column: String): String? {
        val index = getColumnIndexOrThrow(column)
        return if (isNull(index)) null else getString(index)
    }
    private fun Cursor.int(column: String): Int = getInt(getColumnIndexOrThrow(column))
    private fun Cursor.nullableInt(column: String): Int? {
        val index = getColumnIndexOrThrow(column)
        return if (isNull(index)) null else getInt(index)
    }
    private fun Cursor.long(column: String): Long = getLong(getColumnIndexOrThrow(column))
}

private fun KnowledgeNode.toCache() = CachedKnowledgeNode(
    id = id,
    parentId = parentId,
    title = title,
    description = description,
    pinned = pinned,
    locked = locked,
    revision = 0,
    inbox = inbox,
    updatedAt = updatedAt,
    syncedAt = System.currentTimeMillis(),
)

private fun KnowledgePageData.toCache() = CachedKnowledgeNode(
    id = id,
    parentId = parentId,
    title = title,
    description = description,
    pinned = pinned,
    locked = locked,
    revision = revision,
    inbox = inbox,
    updatedAt = updatedAt,
    syncedAt = System.currentTimeMillis(),
)

private fun LibraryFolder.toCache() = CachedLibraryFolder(
    id = id,
    parentId = parentId,
    name = name,
    updatedAt = 0L,
    syncedAt = System.currentTimeMillis(),
)
