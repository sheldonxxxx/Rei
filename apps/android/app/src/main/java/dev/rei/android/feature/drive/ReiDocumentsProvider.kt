package dev.rei.android.feature.drive

import android.content.Context
import android.content.res.AssetFileDescriptor
import android.database.Cursor
import android.database.MatrixCursor
import android.net.Uri
import android.os.Bundle
import android.os.CancellationSignal
import android.os.Handler
import android.os.Looper
import android.os.ParcelFileDescriptor
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import android.provider.DocumentsContract.Root
import android.provider.DocumentsProvider
import dev.rei.android.R
import dev.rei.android.ReiApplication
import dev.rei.android.data.ReiApi
import dev.rei.android.data.ReiApiException
import dev.rei.android.data.SessionRepository
import dev.rei.android.data.offline.CachedLibraryFile
import dev.rei.android.data.offline.CachedLibraryFolder
import dev.rei.android.data.offline.OfflineCatalog
import dev.rei.android.data.offline.OfflineCleanup
import dev.rei.android.data.offline.OfflinePaths
import dev.rei.android.data.offline.OfflinePayloads
import dev.rei.android.data.offline.OfflineStore
import dev.rei.android.data.offline.FolderPayload
import dev.rei.android.data.offline.LargeUploadBytes
import dev.rei.android.data.offline.LocalIdPrefix
import dev.rei.android.data.offline.OutboxOp
import dev.rei.android.data.offline.RenamePayload
import dev.rei.android.data.offline.SyncScheduler
import dev.rei.android.data.offline.deleteQuietly
import dev.rei.android.data.offline.localId
import dev.rei.android.data.offline.safeFileName
import dev.rei.android.di.AppContainer
import dev.rei.android.feature.media.MediaPreprocessor
import java.io.File
import java.io.FileNotFoundException
import java.io.FileOutputStream
import java.util.zip.CRC32
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking

/** Rei's Library inside the system Files app and every Storage Access Framework picker. */
class ReiDocumentsProvider : DocumentsProvider() {
    private val container: AppContainer get() = (requireNotNull(context).applicationContext as ReiApplication).container
    private val store: OfflineStore get() = container.offlineStore
    private val session: SessionRepository get() = container.sessionRepository
    private val catalog: OfflineCatalog get() = container.offlineCatalog
    private val paths: OfflinePaths get() = container.offlinePaths
    private val cache: DriveCache get() = DriveCache(paths.driveCache)

    override fun onCreate(): Boolean = true

    /**
     * Android starts Rei for a provider call, and reading the saved sign-in takes a moment then. Calls come in on binder
     * threads, which can wait for it; the main thread is the one that finishes it.
     */
    private val signedIn: Boolean
        get() {
            if (Looper.myLooper() == Looper.getMainLooper()) return session.state.value.signedIn
            return runBlocking { session.awaitSignedIn(RestoreWaitMs) }
        }

    private sealed interface DriveDocument {
        data object Root : DriveDocument
        data class Folder(val id: String) : DriveDocument
        data class File(val id: String) : DriveDocument
    }

    /** Another app keeps the id it was given, so one made on this phone still leads to its file after the upload. */
    private fun parse(documentId: String): DriveDocument = when {
        documentId == "root" -> DriveDocument.Root
        documentId.startsWith("folder:") -> DriveDocument.Folder(store.resolveLibraryId(documentId.removePrefix("folder:")))
        documentId.startsWith("file:") -> DriveDocument.File(store.resolveLibraryId(documentId.removePrefix("file:")))
        else -> throw FileNotFoundException(documentId)
    }

    override fun queryRoots(projection: Array<out String>?): Cursor {
        val columns = projection ?: RootsProjection
        val cursor = MatrixCursor(columns).also { it.notifyAt(DocumentsContract.buildRootsUri(OfflineCleanup.Authority)) }
        if (!signedIn) return cursor
        val row = cursor.newRow()
        for (column in columns) {
            when (column) {
                Root.COLUMN_ROOT_ID -> row.add("rei-library")
                Root.COLUMN_DOCUMENT_ID -> row.add("root")
                Root.COLUMN_TITLE -> row.add(context?.getString(R.string.drive_root_title).orEmpty())
                Root.COLUMN_SUMMARY -> row.add(context?.getString(R.string.drive_root_summary).orEmpty())
                Root.COLUMN_ICON -> row.add(R.drawable.ic_rei_notification)
                Root.COLUMN_FLAGS -> row.add(
                    Root.FLAG_SUPPORTS_CREATE or Root.FLAG_SUPPORTS_RECENTS or
                        Root.FLAG_SUPPORTS_SEARCH or Root.FLAG_SUPPORTS_IS_CHILD,
                )
                Root.COLUMN_MIME_TYPES -> row.add("*/*")
                Root.COLUMN_AVAILABLE_BYTES -> row.add(null)
            }
        }
        return cursor
    }

    override fun queryDocument(documentId: String, projection: Array<out String>?): Cursor {
        requireSignedIn()
        val columns = projection ?: DocumentProjection
        val cursor = MatrixCursor(columns)
        addDocument(cursor, columns, documentId)
        return cursor
    }

    override fun queryChildDocuments(parentDocumentId: String, projection: Array<out String>?, sortOrder: String?): Cursor {
        requireSignedIn()
        val columns = projection ?: DocumentProjection
        val parent = parse(parentDocumentId)
        val cursor = MatrixCursor(columns)
        // The Files app shows what the background refresh brings only if the cursor says where to listen for it.
        cursor.notifyAt(childrenUri((parent as? DriveDocument.Folder)?.id))
        when (parent) {
            DriveDocument.Root -> {
                maybeRefresh(null, cursor)
                store.allLibraryFolders().filter { it.parentId == null }.forEach { folder ->
                    addFolder(cursor, columns, folder)
                }
                store.libraryFiles(null).forEach { file -> addFile(cursor, columns, file) }
            }
            is DriveDocument.Folder -> {
                val folder = store.libraryFolder(parent.id) ?: throw FileNotFoundException(parent.id)
                maybeRefresh(folder.id, cursor)
                store.allLibraryFolders().filter { it.parentId == folder.id }.forEach { child ->
                    addFolder(cursor, columns, child)
                }
                store.libraryFiles(folder.id).forEach { file -> addFile(cursor, columns, file) }
            }
            is DriveDocument.File -> throw FileNotFoundException(parentDocumentId)
        }
        return cursor
    }

    override fun queryRecentDocuments(rootId: String, projection: Array<out String>?): Cursor {
        requireSignedIn()
        val columns = projection ?: DocumentProjection
        val cursor = MatrixCursor(columns).also { it.notifyAt(DocumentsContract.buildRootsUri(OfflineCleanup.Authority)) }
        store.recentLibraryFiles().forEach { file -> addFile(cursor, columns, file) }
        return cursor
    }

    override fun querySearchDocuments(rootId: String, query: String, projection: Array<out String>?): Cursor {
        requireSignedIn()
        val columns = projection ?: DocumentProjection
        val cursor = MatrixCursor(columns).also { it.notifyAt(DocumentsContract.buildRootsUri(OfflineCleanup.Authority)) }
        store.searchLibraryFiles(query).forEach { file -> addFile(cursor, columns, file) }
        return cursor
    }

    override fun isChildDocument(parentDocumentId: String, documentId: String): Boolean {
        if (!signedIn) return false
        return runCatching {
            when (val parent = parse(parentDocumentId)) {
                DriveDocument.Root -> true
                is DriveDocument.File -> false
                is DriveDocument.Folder -> when (val child = parse(documentId)) {
                    DriveDocument.Root -> false
                    is DriveDocument.File -> store.libraryFile(child.id)?.folderId?.let { isDescendantFolder(it, parent.id) } == true
                    is DriveDocument.Folder -> isDescendantFolder(child.id, parent.id)
                }
            }
        }.getOrDefault(false)
    }

    private fun isDescendantFolder(childId: String, parentId: String): Boolean {
        var current: String? = childId
        val visited = HashSet<String>()
        while (current != null && visited.add(current)) {
            if (current == parentId) return true
            current = store.libraryFolder(current)?.parentId
        }
        return false
    }

    override fun openDocument(documentId: String, mode: String, signal: CancellationSignal?): ParcelFileDescriptor {
        requireSignedIn()
        val document = parse(documentId)
        if (document !is DriveDocument.File) throw FileNotFoundException(documentId)
        val file = store.libraryFile(document.id) ?: throw FileNotFoundException(documentId)
        return if (mode.contains('w')) openWritable(file, mode, signal) else openReadable(file, signal)
    }

    private fun openReadable(file: CachedLibraryFile, signal: CancellationSignal?): ParcelFileDescriptor {
        if (file.latestVersionId.isBlank()) {
            val local = file.localCachePath?.let(::File)?.takeIf { it.isFile } ?: throw FileNotFoundException(file.id)
            return ParcelFileDescriptor.open(local, ParcelFileDescriptor.MODE_READ_ONLY)
        }
        val cacheFile = ensureCached(file, signal)
        return ParcelFileDescriptor.open(cacheFile, ParcelFileDescriptor.MODE_READ_ONLY)
    }

    private fun ensureCached(file: CachedLibraryFile, signal: CancellationSignal?): File {
        val cached = file.localCachePath?.let(::File)
        if (cached != null && cached.isFile && file.localCacheVersionId == file.latestVersionId) {
            cache.touch(cached)
            return cached
        }
        val dest = cache.fileFor(file.id, file.latestVersionId)
        if (dest.isFile) {
            store.setLocalPaths(file.id, dest.absolutePath, file.latestVersionId, file.localThumbPath)
            cache.touch(dest)
            return dest
        }
        if (!cache.fits(file.sizeBytes)) throw FileNotFoundException(file.id)
        val api = session.currentApi ?: throw FileNotFoundException(file.id)
        download(api, api.fileRequest(file.id, file.latestVersionId), dest, signal)
        cache.touch(dest)
        cache.trim(keep = dest)
        store.setLocalPaths(file.id, dest.absolutePath, file.latestVersionId, file.localThumbPath)
        return dest
    }

    private fun download(api: ReiApi, request: okhttp3.Request, destination: File, signal: CancellationSignal?) {
        val part = File(destination.path + ".${java.util.UUID.randomUUID()}.part")
        val call = api.client.newCall(request)
        signal?.setOnCancelListener { call.cancel() }
        try {
            call.execute().use { response ->
                if (!response.isSuccessful) {
                    val failure = response.apiFailure()
                    if (failure.status in setOf(401, 426)) session.reportFailure(failure)
                    throw FileNotFoundException(failure.message)
                }
                val body = response.body
                val length = body.contentLength()
                if (length > 0 && !cache.fits(length)) throw FileNotFoundException(destination.name)
                body.byteStream().use { input ->
                    FileOutputStream(part).use { output ->
                        val buffer = ByteArray(64 * 1024)
                        var total = 0L
                        while (true) {
                            signal?.throwIfCanceled()
                            val read = input.read(buffer)
                            if (read < 0) break
                            total += read
                            if (total > DriveCache.MaxBytes) throw FileNotFoundException(destination.name)
                            output.write(buffer, 0, read)
                        }
                    }
                }
            }
            signal?.let { it.throwIfCanceled() }
            if (destination.exists()) destination.delete()
            if (!part.renameTo(destination)) throw FileNotFoundException(destination.name)
        } finally {
            if (part.exists()) part.delete()
            signal?.setOnCancelListener(null)
        }
    }

    /**
     * The editor writes into a private copy. The file keeps its present content for every reader until that copy is
     * complete, so an app that dies half-way leaves nothing behind.
     */
    private fun openWritable(file: CachedLibraryFile, mode: String, signal: CancellationSignal?): ParcelFileDescriptor {
        val truncate = mode.contains('t')
        val content = when {
            truncate -> null
            file.latestVersionId.isBlank() -> file.localCachePath?.let(::File)?.takeIf { it.isFile }
            else -> ensureCached(file, signal)
        }
        val copy = File(paths.staging, "edit-${file.id}-${java.util.UUID.randomUUID()}").also {
            it.parentFile?.mkdirs()
            if (content == null) it.createNewFile() else content.copyTo(it, overwrite = true)
        }
        // Write-only editors can rewrite the same byte length inside one mtime tick. Always enqueue those; for
        // read-write editors compare content because an edit can keep both the size and the timestamp.
        val before = if (truncate || !mode.contains('r')) null else fingerprint(copy)
        val access = if (mode.contains('r')) ParcelFileDescriptor.MODE_READ_WRITE else ParcelFileDescriptor.MODE_WRITE_ONLY
        val flags = access or if (truncate) ParcelFileDescriptor.MODE_TRUNCATE else 0
        return ParcelFileDescriptor.open(copy, flags, Handler(Looper.getMainLooper())) { error ->
            // The close listener runs on the main thread; hashing and SQLite work belong on the IO dispatcher.
            container.appScope.launch(container.dispatchers.io) {
                when (error) {
                    null -> saveEdit(file, copy, before)
                    // Native code took the descriptor over, so nobody reports the end: take the file once it rests.
                    is ParcelFileDescriptor.FileDescriptorDetachedException -> {
                        awaitRest(copy)
                        val finished = File(copy.path + "-detached")
                        copy.copyTo(finished, overwrite = true)
                        copy.deleteQuietly()
                        saveEdit(file, finished, before)
                    }
                    else -> copy.deleteQuietly()
                }
            }
        }
    }

    private suspend fun awaitRest(file: File) {
        var seen: Pair<Long, Long>? = null
        repeat(DetachedChecks) {
            val now = file.length() to file.lastModified()
            if (now == seen) return
            seen = now
            delay(DetachedCheckMs)
        }
    }

    private fun saveEdit(opened: CachedLibraryFile, copy: File, before: Long?) {
        val after = fingerprint(copy)
        if (after == null || after == before || !store.queueLibraryEdit(opened, copy.absolutePath)) {
            copy.deleteQuietly()
            return
        }
        if (copy.length() > LargeUploadBytes && container.behaviorStore.state.value.wifiOnlyLargeUploads) {
            runCatching { SyncScheduler.enqueue(container.appContext, requiresUnmetered = true) }
        }
        runCatching { SyncScheduler.enqueue(container.appContext) }
        notifyChildren(store.libraryFile(store.resolveLibraryId(opened.id))?.folderId)
    }

    /** Size plus CRC, so a same-size rewrite within the same mtime tick still counts as an edit. */
    private fun fingerprint(file: File): Long? = runCatching {
        val crc = CRC32()
        file.inputStream().use { input ->
            val buffer = ByteArray(64 * 1024)
            while (true) {
                val read = input.read(buffer)
                if (read < 0) break
                crc.update(buffer, 0, read)
            }
        }
        (crc.value shl 32) xor file.length()
    }.getOrNull()

    override fun openDocumentThumbnail(documentId: String, sizeHint: android.graphics.Point?, signal: CancellationSignal?): AssetFileDescriptor {
        requireSignedIn()
        val document = parse(documentId)
        if (document !is DriveDocument.File) throw FileNotFoundException(documentId)
        val file = store.libraryFile(document.id) ?: throw FileNotFoundException(documentId)
        if (!MediaPreprocessor.isRaster(file.mimeType)) throw FileNotFoundException(documentId)
        file.localThumbPath?.let(::File)?.takeIf { it.isFile }?.let { thumb ->
            return asset(thumb)
        }
        if (file.latestVersionId.isBlank()) throw FileNotFoundException(documentId)
        val api = session.currentApi ?: throw FileNotFoundException(documentId)
        paths.thumbs.mkdirs()
        val thumb = File(paths.thumbs, "${file.id}-${file.latestVersionId}.jpg")
        if (!thumb.isFile) {
            download(api, api.fileRequest(file.id, file.latestVersionId, thumbnail = true), thumb, signal)
        }
        store.setLocalPaths(file.id, file.localCachePath, file.localCacheVersionId, thumb.absolutePath)
        return asset(thumb)
    }

    private fun asset(file: File): AssetFileDescriptor {
        val descriptor = ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
        val length = descriptor.statSize.takeIf { it >= 0 } ?: AssetFileDescriptor.UNKNOWN_LENGTH
        return AssetFileDescriptor(descriptor, 0, length)
    }

    override fun createDocument(parentDocumentId: String, mimeType: String, displayName: String): String {
        requireSignedIn()
        val parent = when (val value = parse(parentDocumentId)) {
            DriveDocument.Root -> null
            is DriveDocument.Folder -> value.id
            is DriveDocument.File -> throw FileNotFoundException(parentDocumentId)
        }
        val name = displayName.safeFileName()
        if (mimeType == Document.MIME_TYPE_DIR) {
            val id = localId()
            store.insertPlaceholderFolder(id, parent, name)
            store.enqueue(
                OutboxOp.LibraryCreateFolder,
                targetId = id,
                baseRevision = null,
                payloadJson = OfflinePayloads.folder(FolderPayload(name, parent)),
            )
            runCatching { SyncScheduler.enqueue(container.appContext) }
            notifyChildren(parent)
            return "folder:$id"
        }
        val id = localId()
        val staged = File(paths.staging, "$id-$name").also {
            it.parentFile?.mkdirs()
            it.createNewFile()
        }
        store.insertPlaceholderFile(id, parent, name, mimeType, staged.absolutePath, null)
        notifyChildren(parent)
        return "file:$id"
    }

    override fun renameDocument(documentId: String, displayName: String): String {
        requireSignedIn()
        val name = displayName.safeFileName()
        when (val document = parse(documentId)) {
            DriveDocument.Root -> throw FileNotFoundException(documentId)
            is DriveDocument.Folder -> {
                store.renameFolder(document.id, name)
                if (!document.id.startsWith(LocalIdPrefix)) {
                    store.enqueue(
                        OutboxOp.LibraryRenameFolder,
                        targetId = document.id,
                        baseRevision = null,
                        payloadJson = OfflinePayloads.rename(RenamePayload(name)),
                    )
                    runCatching { SyncScheduler.enqueue(container.appContext) }
                }
                notifyChildren(store.libraryFolder(document.id)?.parentId)
            }
            is DriveDocument.File -> {
                store.renameFile(document.id, name)
                if (!document.id.startsWith(LocalIdPrefix)) {
                    store.enqueue(
                        OutboxOp.LibraryRenameFile,
                        targetId = document.id,
                        baseRevision = null,
                        payloadJson = OfflinePayloads.rename(RenamePayload(name)),
                    )
                    runCatching { SyncScheduler.enqueue(container.appContext) }
                }
                notifyChildren(store.libraryFile(document.id)?.folderId)
            }
        }
        return documentId
    }

    override fun deleteDocument(documentId: String) {
        requireSignedIn()
        when (val document = parse(documentId)) {
            DriveDocument.Root -> throw FileNotFoundException(documentId)
            is DriveDocument.Folder -> {
                val parent = store.libraryFolder(document.id)?.parentId
                store.outboxForTarget(document.id).forEach { store.deleteOutbox(it.id) }
                store.deleteLocalFolder(document.id)
                if (!document.id.startsWith(LocalIdPrefix)) {
                    store.enqueue(
                        OutboxOp.LibraryDeleteFolder,
                        targetId = document.id,
                        baseRevision = null,
                        payloadJson = "{}",
                    )
                    runCatching { SyncScheduler.enqueue(container.appContext) }
                }
                notifyChildren(parent)
            }
            is DriveDocument.File -> {
                val file = store.libraryFile(document.id) ?: throw FileNotFoundException(documentId)
                if (document.id.startsWith(LocalIdPrefix)) {
                    store.outboxForTarget(document.id).forEach { store.deleteOutbox(it.id) }
                    store.deleteLocalFile(document.id)
                    file.localCachePath?.let(::File)?.delete()
                } else {
                    store.setFileTrashed(document.id, true)
                    store.enqueue(
                        OutboxOp.LibraryTrashFile,
                        targetId = document.id,
                        baseRevision = null,
                        payloadJson = "{}",
                    )
                    runCatching { SyncScheduler.enqueue(container.appContext) }
                }
                notifyChildren(file.folderId)
            }
        }
    }

    /** The row carries [documentId] itself: that is the id the other app knows, whatever the server calls the file. */
    private fun addDocument(cursor: MatrixCursor, columns: Array<out String>, documentId: String) {
        when (val document = parse(documentId)) {
            DriveDocument.Root -> addRow(
                cursor,
                columns,
                mapOf(
                    Document.COLUMN_DOCUMENT_ID to "root",
                    Document.COLUMN_DISPLAY_NAME to context?.getString(R.string.drive_root_title).orEmpty(),
                    Document.COLUMN_MIME_TYPE to Document.MIME_TYPE_DIR,
                    Document.COLUMN_FLAGS to Document.FLAG_DIR_SUPPORTS_CREATE,
                ),
            )
            is DriveDocument.Folder -> store.libraryFolder(document.id)?.let { addFolder(cursor, columns, it, documentId) }
                ?: throw FileNotFoundException(document.id)
            is DriveDocument.File -> store.libraryFile(document.id)?.let { addFile(cursor, columns, it, documentId) }
                ?: throw FileNotFoundException(document.id)
        }
    }

    private fun addFolder(
        cursor: MatrixCursor,
        columns: Array<out String>,
        folder: CachedLibraryFolder,
        documentId: String = "folder:${folder.id}",
    ) {
        addRow(
            cursor,
            columns,
            mapOf(
                Document.COLUMN_DOCUMENT_ID to documentId,
                Document.COLUMN_DISPLAY_NAME to folder.name,
                Document.COLUMN_MIME_TYPE to Document.MIME_TYPE_DIR,
                Document.COLUMN_FLAGS to (
                    Document.FLAG_DIR_SUPPORTS_CREATE or Document.FLAG_SUPPORTS_DELETE or Document.FLAG_SUPPORTS_RENAME
                    ),
                Document.COLUMN_LAST_MODIFIED to folder.syncedAt,
            ),
        )
    }

    private fun addFile(
        cursor: MatrixCursor,
        columns: Array<out String>,
        file: CachedLibraryFile,
        documentId: String = "file:${file.id}",
    ) {
        var flags = Document.FLAG_SUPPORTS_WRITE or Document.FLAG_SUPPORTS_DELETE or Document.FLAG_SUPPORTS_RENAME
        if (MediaPreprocessor.isRaster(file.mimeType) && (file.localThumbPath != null || file.latestVersionId.isNotBlank())) {
            flags = flags or Document.FLAG_SUPPORTS_THUMBNAIL
        }
        addRow(
            cursor,
            columns,
            mapOf(
                Document.COLUMN_DOCUMENT_ID to documentId,
                Document.COLUMN_DISPLAY_NAME to file.name,
                Document.COLUMN_MIME_TYPE to file.mimeType,
                Document.COLUMN_FLAGS to flags,
                Document.COLUMN_LAST_MODIFIED to file.updatedAt,
                Document.COLUMN_SIZE to file.sizeBytes,
            ),
        )
    }

    private fun addRow(cursor: MatrixCursor, columns: Array<out String>, values: Map<String, Any?>) {
        val row = cursor.newRow()
        for (column in columns) row.add(values[column])
    }

    private fun maybeRefresh(folderId: String?, cursor: MatrixCursor) {
        if (catalog.refreshIfStale(folderId)) {
            cursor.extras = Bundle().apply { putBoolean(DocumentsContract.EXTRA_LOADING, true) }
        }
    }

    private fun requireSignedIn() {
        if (!signedIn) throw FileNotFoundException("not_signed_in")
    }

    private fun childrenUri(folderId: String?): Uri =
        DocumentsContract.buildChildDocumentsUri(OfflineCleanup.Authority, folderId?.let { "folder:$it" } ?: "root")

    private fun MatrixCursor.notifyAt(uri: Uri) {
        context?.contentResolver?.let { setNotificationUri(it, uri) }
    }

    private fun notifyChildren(folderId: String?) {
        runCatching { context?.contentResolver?.notifyChange(childrenUri(folderId), null) }
    }

    private fun okhttp3.Response.apiFailure(): ReiApiException =
        ReiApiException(code, "http_error", "HTTP $code")

    private companion object {
        const val RestoreWaitMs = 3_000L
        const val DetachedCheckMs = 3_000L
        const val DetachedChecks = 200
        val RootsProjection = arrayOf(
            Root.COLUMN_ROOT_ID,
            Root.COLUMN_DOCUMENT_ID,
            Root.COLUMN_TITLE,
            Root.COLUMN_SUMMARY,
            Root.COLUMN_ICON,
            Root.COLUMN_FLAGS,
            Root.COLUMN_MIME_TYPES,
            Root.COLUMN_AVAILABLE_BYTES,
        )
        val DocumentProjection = arrayOf(
            Document.COLUMN_DOCUMENT_ID,
            Document.COLUMN_DISPLAY_NAME,
            Document.COLUMN_MIME_TYPE,
            Document.COLUMN_FLAGS,
            Document.COLUMN_LAST_MODIFIED,
            Document.COLUMN_SIZE,
        )
    }
}
