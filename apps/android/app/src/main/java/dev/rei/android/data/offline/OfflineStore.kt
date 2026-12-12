package dev.rei.android.data.offline

import android.content.ContentValues
import android.database.Cursor
import android.database.sqlite.SQLiteDatabase
import android.content.Context
import dev.rei.android.data.KnowledgeNode
import dev.rei.android.data.KnowledgePageData
import dev.rei.android.data.LibraryFile
import dev.rei.android.data.LibraryFolder
import java.util.UUID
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
class OfflineStore(context: Context) : SyncStore {
    private val helper = OfflineDatabase(context)
    private val json = Json { ignoreUnknownKeys = true }

    private val invalidation = MutableSharedFlow<Unit>(extraBufferCapacity = 32)
    val changes: SharedFlow<Unit> = invalidation.asSharedFlow()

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
            upsertNode(page.toCache())
            val existing = knowledgeBody(page.id)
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
                    ),
                )
            } else if (!existing.localDirty) {
                updateBody(existing.copy(body = page.body, tags = page.tags, baseRevision = page.revision, fetchedAt = now()))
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
                    page.id, page.body, page.tags, page.revision, false, null, null, now(),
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
    )

    // ---- Library -----------------------------------------------------------------------------------------------------

    @Synchronized
    fun cacheLibrary(folders: List<LibraryFolder>, files: List<LibraryFile>, folderId: String?) {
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

    @Synchronized
    override fun replaceLocalFile(localId: String, file: LibraryFile) {
        transaction {
            execSQL("DELETE FROM cached_library_files WHERE id = ?", arrayOf(localId))
            insertWithOnConflict("cached_library_files", null, file.toCacheValues(), SQLiteDatabase.CONFLICT_REPLACE)
        }
        notifyChanged()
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
    fun allLibraryFolders(): List<CachedLibraryFolder> =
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

    /** Counts one transient failure; after [maxAttempts] the row stops retrying on its own. */
    @Synchronized
    override fun recordTransientFailure(id: String, error: String?, maxAttempts: Int): Boolean {
        val attempts = attemptCount(id) + 1
        val failed = attempts >= maxAttempts
        writable().update(
            "sync_outbox",
            ContentValues().apply {
                put("state", if (failed) OutboxState.Failed.wire else OutboxState.Pending.wire)
                put("attempt_count", attempts)
                put("last_error", error)
                put("updated_at", now())
            },
            "id = ?",
            arrayOf(id),
        )
        notifyChanged()
        return failed
    }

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

    @Synchronized
    fun updateStagedFilePath(id: String, path: String) {
        writable().update(
            "sync_outbox",
            ContentValues().apply {
                put("staged_file_path", path)
                put("updated_at", now())
            },
            "id = ?",
            arrayOf(id),
        )
        notifyChanged()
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
                execSQL("DELETE FROM sync_outbox")
            }
            helper.wipe()
        }
        notifyChanged()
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
