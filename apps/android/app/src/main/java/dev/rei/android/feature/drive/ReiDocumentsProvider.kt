package dev.rei.android.feature.drive

import android.content.Context
import android.content.res.AssetFileDescriptor
import android.database.Cursor
import android.database.MatrixCursor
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
import dev.rei.android.data.offline.LibraryUploadPayload
import dev.rei.android.data.offline.LocalIdPrefix
import dev.rei.android.data.offline.OutboxOp
import dev.rei.android.data.offline.OutboxState
import dev.rei.android.data.offline.RenamePayload
import dev.rei.android.data.offline.SyncScheduler
import dev.rei.android.data.offline.localId
import dev.rei.android.data.offline.safeFileName
import dev.rei.android.di.AppContainer
import dev.rei.android.feature.media.MediaPreprocessor
import java.io.File
import java.io.FileNotFoundException
import java.io.FileOutputStream
import java.util.zip.CRC32
import kotlinx.coroutines.launch

/** Rei's Library inside the system Files app and every Storage Access Framework picker. */
class ReiDocumentsProvider : DocumentsProvider() {
    private val container: AppContainer get() = (requireNotNull(context).applicationContext as ReiApplication).container
    private val store: OfflineStore get() = container.offlineStore
    private val session: SessionRepository get() = container.sessionRepository
    private val catalog: OfflineCatalog get() = container.offlineCatalog
    private val paths: OfflinePaths get() = container.offlinePaths
    private val cache: DriveCache get() = DriveCache(paths.driveCache)

    override fun onCreate(): Boolean = true

    private val signedIn: Boolean get() = session.state.value.signedIn

    private sealed interface DriveDocument {
        data object Root : DriveDocument
        data class Folder(val id: String) : DriveDocument
        data class File(val id: String) : DriveDocument
    }

    private fun parse(documentId: String): DriveDocument = when {
        documentId == "root" -> DriveDocument.Root
        documentId.startsWith("folder:") -> DriveDocument.Folder(documentId.removePrefix("folder:"))
        documentId.startsWith("file:") -> DriveDocument.File(documentId.removePrefix("file:"))
        else -> throw FileNotFoundException(documentId)
    }

    override fun queryRoots(projection: Array<out String>?): Cursor {
        val columns = projection ?: RootsProjection
        val cursor = MatrixCursor(columns)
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
        addDocument(cursor, columns, parse(documentId))
        return cursor
    }

    override fun queryChildDocuments(parentDocumentId: String, projection: Array<out String>?, sortOrder: String?): Cursor {
        requireSignedIn()
        val columns = projection ?: DocumentProjection
        val parent = parse(parentDocumentId)
        val cursor = MatrixCursor(columns)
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
        val cursor = MatrixCursor(columns)
        store.recentLibraryFiles().forEach { file -> addFile(cursor, columns, file) }
        return cursor
    }

    override fun querySearchDocuments(rootId: String, query: String, projection: Array<out String>?): Cursor {
        requireSignedIn()
        val columns = projection ?: DocumentProjection
        val cursor = MatrixCursor(columns)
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
                    DriveDocument.Root, is DriveDocument.File -> {
                        if (child is DriveDocument.File) store.libraryFile(child.id)?.folderId == parent.id else false
                    }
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
        return if (mode.contains('w')) openWritable(document.id, file, mode, signal) else openReadable(file, signal)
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

    private fun openWritable(fileId: String, file: CachedLibraryFile, mode: String, signal: CancellationSignal?): ParcelFileDescriptor {
        val existing = file.localCachePath?.let(::File)?.takeIf {
            it.isFile && (file.latestVersionId.isBlank() || file.localCacheVersionId == file.latestVersionId)
        }
        val chosen = existing ?: if ((mode.contains('r') || !mode.contains('t')) && file.latestVersionId.isNotBlank()) {
            ensureCached(file, signal)
        } else {
            File(paths.staging, "drive-${file.id}-${System.currentTimeMillis()}").also { it.parentFile?.mkdirs(); it.createNewFile() }
        }
        // A queued edit owns a private copy, so neither the read cache nor an in-flight upload can remove or
        // overwrite the bytes while an editor is using them.
        val path = File(paths.staging, "edit-${file.id}-${java.util.UUID.randomUUID()}").also {
            it.parentFile?.mkdirs()
            chosen.copyTo(it, overwrite = true)
        }
        val version = store.libraryFile(file.id)?.localCacheVersionId ?: file.localCacheVersionId
        store.setLocalPaths(file.id, path.absolutePath, version, file.localThumbPath)
        val truncate = mode.contains('t')
        // Write-only editors can rewrite the same byte length inside one mtime tick. Always enqueue those; for
        // read-write editors compare content because an edit can keep both the size and the timestamp.
        val unconditional = truncate || (mode.contains('w') && !mode.contains('r'))
        val before = if (unconditional) null else fingerprint(path)
        val access = when {
            mode.contains('r') && mode.contains('w') -> ParcelFileDescriptor.MODE_READ_WRITE
            mode.contains('w') -> ParcelFileDescriptor.MODE_WRITE_ONLY
            else -> ParcelFileDescriptor.MODE_READ_ONLY
        }
        val flags = access or if (truncate) ParcelFileDescriptor.MODE_TRUNCATE else 0
        return ParcelFileDescriptor.open(
            path,
            flags,
            Handler(Looper.getMainLooper()),
        ) { error ->
            if (error == null) {
                // The close listener runs on the main thread; hashing and SQLite work belong on the IO dispatcher.
                container.appScope.launch(container.dispatchers.io) {
                    val after = fingerprint(path)
                    if (before == null || after == null || after != before) enqueueUpload(file.id)
                }
            }
        }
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

    private fun enqueueUpload(fileId: String) {
        val file = store.libraryFile(fileId) ?: return
        val staged = file.localCachePath?.let(::File)?.takeIf { it.isFile } ?: return
        val local = file.id.startsWith(LocalIdPrefix) || file.latestVersionId.isBlank()
        val op = if (local) OutboxOp.LibraryUploadNew else OutboxOp.LibraryUploadVersion
        val payload = LibraryUploadPayload(
            localId = if (local) file.id else "",
            fileName = file.name,
            mimeType = file.mimeType,
            folderId = file.folderId,
        )
        val base = if (local) null else file.latestVersionId
        val existing = store.outboxForTarget(file.id).firstOrNull {
            it.op == op && it.state in setOf(OutboxState.Pending, OutboxState.Failed)
        }
        if (existing != null) {
            store.updateStagedFilePath(existing.id, staged.absolutePath)
            store.rewritePayload(existing.id, op, OfflinePayloads.upload(payload), base, file.id)
        } else {
            val large = staged.length() > LargeUploadBytes
            store.enqueue(
                op,
                targetId = file.id,
                baseRevision = base,
                payloadJson = OfflinePayloads.upload(payload),
                stagedFilePath = staged.absolutePath,
                requiresUnmetered = large,
            )
            if (large && container.behaviorStore.state.value.wifiOnlyLargeUploads) {
                runCatching { SyncScheduler.enqueue(container.appContext, requiresUnmetered = true) }
            }
        }
        runCatching { SyncScheduler.enqueue(container.appContext) }
        notifyChildren(file.folderId)
    }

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

    private fun addDocument(cursor: MatrixCursor, columns: Array<out String>, document: DriveDocument) {
        when (document) {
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
            is DriveDocument.Folder -> store.libraryFolder(document.id)?.let { addFolder(cursor, columns, it) }
                ?: throw FileNotFoundException(document.id)
            is DriveDocument.File -> store.libraryFile(document.id)?.let { addFile(cursor, columns, it) }
                ?: throw FileNotFoundException(document.id)
        }
    }

    private fun addFolder(cursor: MatrixCursor, columns: Array<out String>, folder: CachedLibraryFolder) {
        addRow(
            cursor,
            columns,
            mapOf(
                Document.COLUMN_DOCUMENT_ID to "folder:${folder.id}",
                Document.COLUMN_DISPLAY_NAME to folder.name,
                Document.COLUMN_MIME_TYPE to Document.MIME_TYPE_DIR,
                Document.COLUMN_FLAGS to (
                    Document.FLAG_DIR_SUPPORTS_CREATE or Document.FLAG_SUPPORTS_DELETE or Document.FLAG_SUPPORTS_RENAME
                    ),
                Document.COLUMN_LAST_MODIFIED to folder.syncedAt,
            ),
        )
    }

    private fun addFile(cursor: MatrixCursor, columns: Array<out String>, file: CachedLibraryFile) {
        var flags = Document.FLAG_SUPPORTS_WRITE or Document.FLAG_SUPPORTS_DELETE or Document.FLAG_SUPPORTS_RENAME
        if (MediaPreprocessor.isRaster(file.mimeType) && (file.localThumbPath != null || file.latestVersionId.isNotBlank())) {
            flags = flags or Document.FLAG_SUPPORTS_THUMBNAIL
        }
        addRow(
            cursor,
            columns,
            mapOf(
                Document.COLUMN_DOCUMENT_ID to "file:${file.id}",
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

    private fun maybeRefresh(folderId: String?, cursor: MatrixCursor? = null) {
        if (catalog.isStale(folderId)) {
            if (cursor != null) {
                cursor.extras = Bundle().apply { putBoolean(DocumentsContract.EXTRA_LOADING, true) }
            }
            catalog.refreshInBackground(folderId)
        }
    }

    private fun requireSignedIn() {
        if (!signedIn) throw FileNotFoundException("not_signed_in")
    }

    private fun notifyChildren(folderId: String?) {
        val parent = folderId?.let { "folder:$it" } ?: "root"
        runCatching {
            context?.contentResolver?.notifyChange(
                DocumentsContract.buildChildDocumentsUri(OfflineCleanup.Authority, parent),
                null,
            )
        }
    }

    private fun okhttp3.Response.apiFailure(): ReiApiException =
        ReiApiException(code, "http_error", "HTTP $code")

    private companion object {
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
