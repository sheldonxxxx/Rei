package dev.rei.android.feature.viewer

import android.content.ContentResolver
import android.graphics.BitmapFactory
import android.net.Uri
import android.provider.DocumentsContract
import androidx.compose.runtime.Immutable
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.createSavedStateHandle
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import dev.rei.android.R
import dev.rei.android.data.LibraryDetail
import dev.rei.android.data.LibraryVersion
import dev.rei.android.data.ReiApi
import dev.rei.android.data.SessionRepository
import dev.rei.android.data.UndoAction
import dev.rei.android.data.WorkspaceRepository
import dev.rei.android.data.downloadVersionTo
import dev.rei.android.data.libraryDetail
import dev.rei.android.data.offline.LocalIdPrefix
import dev.rei.android.data.offline.OfflineReadCache
import dev.rei.android.data.offline.deleteQuietly
import dev.rei.android.data.setFileFavorite
import dev.rei.android.data.setFileTrashed
import dev.rei.android.di.AppContainer
import dev.rei.android.di.AppDispatchers
import dev.rei.android.feature.drive.DriveCache
import dev.rei.android.ui.ReiStateException
import dev.rei.android.ui.UiText
import dev.rei.android.ui.asUiText
import java.io.File
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okio.buffer
import okio.sink

/** What the viewer body shows for the previewed version. */
sealed interface ViewerContent {
    data object Loading : ViewerContent
    class Words(val text: String, val truncated: Boolean, val markdown: Boolean) : ViewerContent
    class Picture(val bitmap: ImageBitmap) : ViewerContent
    class Audio(val bytes: ByteArray, val name: String) : ViewerContent

    /** A video downloaded to a private cache [file], deleted when another preview replaces it or the viewer closes. */
    class Video(val file: File, val sizeBytes: Long) : ViewerContent

    class Document(val bytes: ByteArray, val name: String, val mediaType: String) : ViewerContent

    /** No preview for this kind (or it failed): [message] says why; Download is still offered. */
    class Unavailable(val message: UiText, val retry: Boolean = false) : ViewerContent {
        constructor(message: String, retry: Boolean = false) : this(UiText.Literal(message), retry)
    }
}

@Immutable
data class ViewerUiState(
    val fileId: String? = null,
    val detail: LibraryDetail? = null,
    /** The version being previewed; null until the detail arrives. Defaults to the pinned one, else the current one. */
    val shown: LibraryVersion? = null,
    val content: ViewerContent = ViewerContent.Loading,
    /** How much of a large preview (a video) has arrived while [content] is loading, from 0 to 1; null when unknown. */
    val progress: Float? = null,
    val compatibility: Boolean = false,
    /** The detail call failed, so there is nothing to show. */
    val error: UiText? = null,
    val working: Boolean = false,
) {
    val file get() = detail?.file
    val isLatest get() = shown == null || shown.versionId == detail?.file?.current?.versionId
}

sealed interface ViewerEvent {
    data object Close : ViewerEvent
}

data class DownloadTarget(val fileName: String, val mimeType: String)

private const val MaxBytes = 25L * 1024 * 1024
private const val MaxTextBytes = 1L * 1024 * 1024

/** The same cap as web: videos are downloaded whole before playing, to a file rather than memory. */
private const val MaxVideoBytes = 100L * 1024 * 1024
private const val MaxCachedVideoBytes = 50L * 1024 * 1024

/** Cache files older than this are left over from a viewer the process did not close, and are removed. */
private const val StaleVideoMs = 24L * 60 * 60 * 1000
private const val KeyPendingDownloadVersionId = "viewer_pending_download_version_id"
private const val KeyShownVersionId = "viewer_shown_version_id"
private const val KeyCompatibility = "viewer_compatibility"

/**
 * The open file: its detail, the previewed version's content, favorite, Trash and download.
 * Scoped to its NavBackStackEntry with [SavedStateHandle] so rotation keeps the downloaded preview and
 * process death while the system `CreateDocument` picker is open completes the download on return.
 * Videos are previewed from a file in [videoCacheDir]; without one, a video has no preview.
 */
class FileViewerViewModel(
    private val fileId: String,
    pinnedVersionId: String?,
    private val session: SessionRepository,
    private val workspace: WorkspaceRepository,
    private val savedStateHandle: SavedStateHandle,
    private val dispatchers: AppDispatchers = AppDispatchers(),
    private val videoCacheDir: File? = null,
    private val offlineStore: OfflineReadCache? = null,
    private val driveCache: DriveCache? = null,
    /** Where a download runs: it goes on when the viewer is closed. Null means the viewer's own scope. */
    private val downloadScope: CoroutineScope? = null,
) : ViewModel() {
    private val initialCompatibility = savedStateHandle.get<Boolean>(KeyCompatibility) ?: false
    private val preferredVersionId = savedStateHandle.get<String>(KeyShownVersionId) ?: pinnedVersionId

    private val mutable = MutableStateFlow(ViewerUiState(fileId = fileId, compatibility = initialCompatibility))
    val state: StateFlow<ViewerUiState> = mutable.asStateFlow()

    private val eventsFlow = MutableSharedFlow<ViewerEvent>(extraBufferCapacity = 4)
    val events: SharedFlow<ViewerEvent> = eventsFlow.asSharedFlow()

    private var load: Job? = null

    /** The cache file behind the shown [ViewerContent.Video], if any; only touched on the main thread. */
    private var videoFile: File? = null
    /** True only for temp files created inside [videoCacheDir]; shared [DriveCache] files are never deleted on close. */
    private var ownsVideoFile: Boolean = false
    private val api: ReiApi? get() = session.currentApi

    init {
        loadDetail()
    }

    fun retry() {
        mutable.update { s -> s.copy(error = null) }
        loadDetail()
    }

    private fun loadDetail() {
        val api = api ?: return
        load?.cancel()
        load = viewModelScope.launch {
            if (session.state.value.offline) {
                openKept(api, UiText.Resource(R.string.viewer_err_offline_uncached))
                return@launch
            }
            try {
                val detail = api.libraryDetail(fileId)
                val versions = detail.versions.sortedByDescending { it.number }
                val targetVersionId = savedStateHandle.get<String>(KeyShownVersionId) ?: preferredVersionId
                val chosen = versions.firstOrNull { it.versionId == targetVersionId } ?: detail.file.current
                mutable.update { it.copy(detail = detail.copy(versions = versions), shown = chosen) }
                preview(api, chosen)
            } catch (failure: CancellationException) {
                throw failure
            } catch (failure: Exception) {
                openKept(api, failure.asUiText(UiText.Resource(R.string.viewer_err_open)))
            }
        }
    }

    /**
     * Opens what this phone keeps of the file, when the server can't be asked. A version you asked for is shown only when it is
     * kept itself: another one in its place would look like it. [missing] says why there is nothing to show.
     */
    private suspend fun openKept(api: ReiApi, missing: UiText) {
        val wanted = savedStateHandle.get<String>(KeyShownVersionId) ?: preferredVersionId
        val kept = withContext(dispatchers.io) { offlineStore?.cachedLibraryFileAsDetail(fileId) }
        val latest = kept?.file?.current
        val chosen = when {
            latest == null -> null
            wanted == null || wanted == latest.versionId -> latest
            else -> latest.copy(versionId = wanted, number = 0).takeIf { findLocalFile(it) != null }
        }
        if (kept == null || chosen == null) {
            mutable.update { it.copy(error = missing) }
            return
        }
        mutable.update { it.copy(detail = kept, shown = chosen) }
        preview(api, chosen)
    }

    fun showVersion(version: LibraryVersion) {
        val api = api ?: return
        if (version.versionId == mutable.value.shown?.versionId) return
        savedStateHandle[KeyShownVersionId] = version.versionId
        savedStateHandle[KeyCompatibility] = false
        mutable.update { it.copy(shown = version, compatibility = false, content = ViewerContent.Loading, progress = null) }
        load?.cancel()
        load = viewModelScope.launch { preview(api, version) }
    }

    fun showLatest() { mutable.value.file?.current?.let(::showVersion) }

    fun toggleCompatibility() {
        val api = api ?: return
        val shown = mutable.value.shown ?: return
        val next = !mutable.value.compatibility
        savedStateHandle[KeyCompatibility] = next
        mutable.update { it.copy(compatibility = next, content = ViewerContent.Loading, progress = null) }
        load?.cancel()
        load = viewModelScope.launch { preview(api, shown) }
    }

    fun reload() {
        val api = api ?: return
        val shown = mutable.value.shown ?: return
        mutable.update { it.copy(content = ViewerContent.Loading, progress = null) }
        load?.cancel()
        load = viewModelScope.launch { preview(api, shown) }
    }

    private suspend fun preview(api: ReiApi, version: LibraryVersion) {
        discardVideo()
        val kind = previewKind(version.name, version.mediaType)
        val compat = mutable.value.compatibility && kind == PreviewKind.Office
        var ownedVideo = false
        val content = try {
            val localFile = if (!compat) findLocalFile(version) else null
            if (localFile != null) {
                if (!version.fileId.startsWith(LocalIdPrefix)) {
                    withContext(dispatchers.io) { driveCache?.touch(localFile) }
                }
                readLocalPreview(localFile, version, kind)
            } else if (session.state.value.offline) {
                ViewerContent.Unavailable(UiText.Resource(R.string.viewer_err_offline_uncached), retry = true)
            } else when (kind) {
                PreviewKind.Audio -> {
                    val (bytes, _) = fetch(api, version, MaxBytes, truncate = false, compat = false)
                    persistToDriveCache(version, bytes)
                    ViewerContent.Audio(bytes, version.name)
                }
                PreviewKind.Video -> {
                    val dir = videoCacheDir
                    if (dir == null) ViewerContent.Unavailable(UiText.Resource(R.string.viewer_err_no_preview))
                    else {
                        val downloaded = fetchVideo(api, version, dir)
                        val cached = promoteVideoToDriveCache(version, downloaded)
                        if (cached != null) {
                            ownedVideo = false
                            ViewerContent.Video(cached, cached.length())
                        } else {
                            ownedVideo = true
                            ViewerContent.Video(downloaded, version.size)
                        }
                    }
                }
                PreviewKind.Unsupported -> ViewerContent.Unavailable(UiText.Resource(R.string.viewer_err_no_preview))
                PreviewKind.Text, PreviewKind.Markdown, PreviewKind.Html, PreviewKind.Csv -> {
                    val (bytes, cut) = fetch(api, version, MaxTextBytes, truncate = true, compat = false)
                    if (!cut) persistToDriveCache(version, bytes)
                    ViewerContent.Words(bytes.decodeToString(), truncated = cut, markdown = kind == PreviewKind.Markdown)
                }
                PreviewKind.Image -> {
                    val (bytes, _) = fetch(api, version, MaxBytes, truncate = false, compat = false)
                    persistToDriveCache(version, bytes)
                    val bitmap = withContext(dispatchers.default) { decodeImage(bytes) }
                    if (bitmap != null) ViewerContent.Picture(bitmap) else ViewerContent.Unavailable(UiText.Resource(R.string.viewer_err_image_decode))
                }
                PreviewKind.Pdf, PreviewKind.Office -> {
                    val (bytes, _) = fetch(api, version, MaxBytes, truncate = false, compat = compat)
                    if (compat) ViewerContent.Document(bytes, "preview.pdf", "application/pdf")
                    else {
                        persistToDriveCache(version, bytes)
                        ViewerContent.Document(bytes, documentName(version.name, version.mediaType), version.mediaType)
                    }
                }
            }
        } catch (failure: CancellationException) {
            throw failure
        } catch (failure: Exception) {
            previewUnavailable(failure)
        }
        // A newer choice may have replaced this version while the bytes were arriving.
        val current = mutable.value
        if (current.shown?.versionId == version.versionId && current.compatibility == compat) {
            if (content is ViewerContent.Video) {
                videoFile = content.file
                ownsVideoFile = ownedVideo
            }
            mutable.value = current.copy(content = content, progress = null)
        } else if (content is ViewerContent.Video && ownedVideo) {
            content.file.delete()
        }
    }

    private suspend fun findLocalFile(version: LibraryVersion): File? = withContext(dispatchers.io) {
        if (version.fileId.startsWith(LocalIdPrefix)) {
            offlineStore?.libraryFile(version.fileId)?.localCachePath?.let(::File)?.takeIf { it.isFile }
        } else if (version.versionId.isNotBlank()) {
            driveCache?.fileFor(version.fileId, version.versionId)?.takeIf { it.isFile }
        } else {
            null
        }
    }

    private suspend fun readLocalPreview(file: File, version: LibraryVersion, kind: PreviewKind): ViewerContent = when (kind) {
        PreviewKind.Audio -> {
            if (file.length() > MaxBytes) ViewerContent.Unavailable(UiText.Resource(R.string.viewer_err_too_large))
            else ViewerContent.Audio(withContext(dispatchers.io) { file.readBytes() }, version.name)
        }
        PreviewKind.Video -> ViewerContent.Video(file, file.length())
        PreviewKind.Unsupported -> ViewerContent.Unavailable(UiText.Resource(R.string.viewer_err_no_preview))
        PreviewKind.Text, PreviewKind.Markdown, PreviewKind.Html, PreviewKind.Csv -> {
            val (bytes, cut) = withContext(dispatchers.io) {
                val over = file.length() > MaxTextBytes
                val buf = file.inputStream().use { input ->
                    val max = minOf(MaxTextBytes, file.length()).toInt()
                    val out = ByteArray(max)
                    var read = 0
                    while (read < max) {
                        val n = input.read(out, read, max - read)
                        if (n <= 0) break
                        read += n
                    }
                    if (read == max) out else out.copyOf(read)
                }
                buf to over
            }
            ViewerContent.Words(bytes.decodeToString(), truncated = cut, markdown = kind == PreviewKind.Markdown)
        }
        PreviewKind.Image -> {
            if (file.length() > MaxBytes) ViewerContent.Unavailable(UiText.Resource(R.string.viewer_err_too_large))
            else {
                val bytes = withContext(dispatchers.io) { file.readBytes() }
                val bitmap = withContext(dispatchers.default) { decodeImage(bytes) }
                if (bitmap != null) ViewerContent.Picture(bitmap) else ViewerContent.Unavailable(UiText.Resource(R.string.viewer_err_image_decode))
            }
        }
        PreviewKind.Pdf, PreviewKind.Office -> {
            if (file.length() > MaxBytes) ViewerContent.Unavailable(UiText.Resource(R.string.viewer_err_too_large))
            else ViewerContent.Document(withContext(dispatchers.io) { file.readBytes() }, documentName(version.name, version.mediaType), version.mediaType)
        }
    }

    private suspend fun persistToDriveCache(version: LibraryVersion, bytes: ByteArray) {
        val cache = driveCache ?: return
        if (version.fileId.startsWith(LocalIdPrefix) || version.versionId.isBlank()) return
        if (bytes.size > MaxBytes || !cache.fits(bytes.size.toLong())) return
        withContext(dispatchers.io) {
            runCatching {
                val target = cache.fileFor(version.fileId, version.versionId)
                val part = File(target.parentFile, "${target.name}.part")
                part.writeBytes(bytes)
                if (!part.renameTo(target)) {
                    part.copyTo(target, overwrite = true)
                    part.deleteQuietly()
                }
                cache.trim(keep = target)
                val existingThumb = offlineStore?.libraryFile(version.fileId)?.localThumbPath
                offlineStore?.setLocalPaths(version.fileId, target.absolutePath, version.versionId, existingThumb)
            }
        }
    }

    private suspend fun promoteVideoToDriveCache(version: LibraryVersion, tempFile: File): File? {
        val cache = driveCache ?: return null
        if (version.fileId.startsWith(LocalIdPrefix) || version.versionId.isBlank()) return null
        val size = tempFile.length()
        if (size > MaxCachedVideoBytes || !cache.fits(size)) return null
        return withContext(dispatchers.io) {
            runCatching {
                val target = cache.fileFor(version.fileId, version.versionId)
                val part = File(target.parentFile, "${target.name}.part")
                tempFile.copyTo(part, overwrite = true)
                if (!part.renameTo(target)) {
                    part.copyTo(target, overwrite = true)
                    part.deleteQuietly()
                }
                tempFile.deleteQuietly()
                cache.trim(keep = target)
                val existingThumb = offlineStore?.libraryFile(version.fileId)?.localThumbPath
                offlineStore?.setLocalPaths(version.fileId, target.absolutePath, version.versionId, existingThumb)
                target
            }.getOrNull()
        }
    }

    /**
     * Downloads one video version to a new file in [dir] under [MaxVideoBytes], reporting progress while it arrives.
     * The file keeps the version's extension so ExoPlayer picks the matching extractor; a failed or cancelled download
     * leaves no file behind.
     */
    private suspend fun fetchVideo(api: ReiApi, version: LibraryVersion, dir: File): File {
        if (version.size > MaxVideoBytes) throw ReiStateException(UiText.Resource(R.string.viewer_err_too_large))
        val file = withContext(dispatchers.io) {
            dir.mkdirs()
            val now = System.currentTimeMillis()
            dir.listFiles()?.forEach { if (now - it.lastModified() > StaleVideoMs) it.delete() }
            val extension = version.name.substringAfterLast('.', "").lowercase()
                .takeIf { it.isNotEmpty() && it.length <= 8 && it.all(Char::isLetterOrDigit) }
            File.createTempFile("preview-", ".${extension ?: "video"}", dir)
        }
        try {
            val request = api.fileRequest(version.fileId, version.versionId)
            with(ReiApi.Companion) {
                api.client.executeStreaming(request, dispatchers.io) { response ->
                    if (!response.isSuccessful) {
                        throw ReiStateException(UiText.Resource(R.string.viewer_err_preview_http, response.code))
                    }
                    val body = response.body
                    val expected = body.contentLength().takeIf { it > 0L } ?: version.size
                    if (expected > MaxVideoBytes) throw ReiStateException(UiText.Resource(R.string.viewer_err_too_large))
                    val source = body.source()
                    file.sink().buffer().use { sink ->
                        var received = 0L
                        var shownPercent = -1
                        while (true) {
                            val read = source.read(sink.buffer, 64L * 1024)
                            if (read == -1L) break
                            received += read
                            if (received > MaxVideoBytes) throw ReiStateException(UiText.Resource(R.string.viewer_err_too_large))
                            sink.emitCompleteSegments()
                            if (expected > 0L) {
                                val percent = (received * 100 / expected).toInt().coerceIn(0, 100)
                                if (percent != shownPercent) {
                                    shownPercent = percent
                                    mutable.update {
                                        if (it.shown?.versionId == version.versionId && it.content == ViewerContent.Loading) {
                                            it.copy(progress = percent / 100f)
                                        } else {
                                            it
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            return file
        } catch (failure: Throwable) {
            withContext(NonCancellable + dispatchers.io) { file.delete() }
            throw failure
        }
    }

    /** Deletes the shown video's temp cache file; shared [DriveCache] files are preserved. */
    private fun discardVideo() {
        if (ownsVideoFile) videoFile?.delete()
        videoFile = null
        ownsVideoFile = false
    }

    override fun onCleared() {
        discardVideo()
    }

    /** Reads one version (or its compatibility PDF) under a cap; [truncate] keeps the first [limit] bytes instead of failing. */
    private suspend fun fetch(api: ReiApi, version: LibraryVersion, limit: Long, truncate: Boolean, compat: Boolean): Pair<ByteArray, Boolean> {
        val request = if (compat) api.authenticatedRequest(listOf("api", "files", version.fileId, "versions", version.versionId, "compatibility")).build()
        else api.fileRequest(version.fileId, version.versionId)
        return with(ReiApi.Companion) {
            api.client.executeStreaming(request, dispatchers.io) { response ->
                if (!response.isSuccessful) {
                    throw ReiStateException(UiText.Resource(R.string.viewer_err_preview_http, response.code))
                }
                val body = response.body ?: throw ReiStateException(UiText.Resource(R.string.viewer_err_preview_failed))
                val stream = body.source()
                if (truncate) {
                    val over = stream.request(limit + 1)
                    val bytes = stream.buffer.readByteArray(minOf(limit, stream.buffer.size))
                    bytes to over
                } else {
                    if (!(body.contentLength() <= limit && !stream.request(limit + 1))) {
                        throw ReiStateException(UiText.Resource(R.string.viewer_err_too_large))
                    }
                    stream.readByteArray() to false
                }
            }
        }
    }

    fun toggleFavorite() {
        val api = api ?: return
        val file = mutable.value.file ?: return
        viewModelScope.launch {
            try {
                val updated = api.setFileFavorite(file.id, !file.favorite)
                mutable.update { it.copy(detail = it.detail?.copy(file = updated)) }
                workspace.notifyFilesChanged()
            } catch (failure: CancellationException) {
                throw failure
            } catch (_: Exception) {
                // The star stays as it was; the next open shows the server's truth.
            }
        }
    }

    /** Moves to (or restores from) Trash; Undo runs in [WorkspaceRepository] so it outlives closing the viewer. */
    fun setTrashed(trashed: Boolean) {
        val api = api ?: return
        val file = mutable.value.file ?: return
        viewModelScope.launch {
            try {
                val updated = api.setFileTrashed(file.id, trashed)
                mutable.update { it.copy(detail = it.detail?.copy(file = updated)) }
                workspace.notifyFilesChanged()
                if (trashed) {
                    workspace.showNotice(UiText.Resource(R.string.knowledge_page_notice_trashed, file.name), UndoAction.RestoreFile(file.id))
                    eventsFlow.tryEmit(ViewerEvent.Close)
                } else {
                    workspace.showNotice(UiText.Resource(R.string.viewer_notice_restored, file.name))
                }
            } catch (failure: CancellationException) {
                throw failure
            } catch (failure: Exception) {
                val fallback = UiText.Resource(if (trashed) R.string.viewer_err_trash else R.string.viewer_err_restore)
                workspace.showNotice(failure.asUiText(fallback))
            }
        }
    }

    /** Records the chosen version across process death before opening Android's CreateDocument picker. */
    fun prepareDownload(version: LibraryVersion): DownloadTarget {
        savedStateHandle[KeyPendingDownloadVersionId] = version.versionId
        val fileName = downloadFilename(version.name, version.mediaType)
        val mimeType = downloadMimeType(fileName, version.mediaType)
        return DownloadTarget(fileName, mimeType)
    }

    /** Completes a pending download once Android's CreateDocument picker returns [destination] (or clears if cancelled). */
    fun completeDownload(resolver: ContentResolver, destination: Uri?) {
        if (destination == null) {
            savedStateHandle.remove<String>(KeyPendingDownloadVersionId)
            return
        }
        completeDownload(
            openOutput = { resolver.openOutputStream(destination, "wt") },
            discard = { DocumentsContract.deleteDocument(resolver, destination) },
        )
    }

    /** Writes the pending version to [openOutput]. When that fails half-way, [discard] removes the incomplete file. */
    internal fun completeDownload(discard: () -> Unit = {}, openOutput: () -> java.io.OutputStream?) {
        val versionId = savedStateHandle.remove<String>(KeyPendingDownloadVersionId) ?: return
        val api = api ?: return
        mutable.update { it.copy(working = true) }
        (downloadScope ?: viewModelScope).launch {
            var complete = false
            try {
                val version = mutable.value.detail?.versions?.firstOrNull { it.versionId == versionId }
                    ?: api.libraryDetail(fileId).let { detail ->
                        detail.versions.firstOrNull { it.versionId == versionId } ?: detail.file.current
                    }
                withContext(dispatchers.io) {
                    val output = openOutput() ?: throw ReiStateException(UiText.Resource(R.string.viewer_err_write))
                    val localFile = findLocalFile(version)
                    output.use { dest ->
                        if (localFile != null) {
                            if (!version.fileId.startsWith(LocalIdPrefix)) driveCache?.touch(localFile)
                            localFile.inputStream().use { it.copyTo(dest) }
                        } else {
                            api.downloadVersionTo(version.fileId, version.versionId, dest, dispatchers.io)
                        }
                    }
                }
                complete = true
                workspace.showNotice(
                    UiText.Resource(R.string.viewer_notice_saved, downloadFilename(version.name, version.mediaType)),
                )
            } catch (failure: CancellationException) {
                throw failure
            } catch (failure: Exception) {
                workspace.showNotice(
                    UiText.Resource(
                        R.string.viewer_err_download,
                        failure.asUiText(UiText.Resource(R.string.viewer_err_download_generic)),
                    ),
                )
            } finally {
                if (!complete) withContext(NonCancellable + dispatchers.io) { runCatching(discard) }
                mutable.update { it.copy(working = false) }
            }
        }
    }

    private fun decodeImage(bytes: ByteArray): ImageBitmap? {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
        var sample = 1
        while (bounds.outWidth / sample > 4096 || bounds.outHeight / sample > 4096) sample *= 2
        return BitmapFactory.decodeByteArray(bytes, 0, bytes.size, BitmapFactory.Options().apply { inSampleSize = sample })?.asImageBitmap()
    }

    companion object {
        fun factory(fileId: String, versionId: String?, container: AppContainer): ViewModelProvider.Factory = viewModelFactory {
            initializer {
                FileViewerViewModel(
                    fileId = fileId,
                    pinnedVersionId = versionId,
                    session = container.sessionRepository,
                    workspace = container.workspaceRepository,
                    savedStateHandle = createSavedStateHandle(),
                    dispatchers = container.dispatchers,
                    videoCacheDir = File(container.appContext.cacheDir, "viewer-video"),
                    offlineStore = container.offlineStore,
                    driveCache = DriveCache(container.offlinePaths.driveCache),
                    downloadScope = container.appScope,
                )
            }
        }
    }
}

/** Maps a preview failure to the empty state; an oversized file can only be downloaded, not retried. */
internal fun previewUnavailable(failure: Exception): ViewerContent.Unavailable {
    val message = failure.asUiText(UiText.Resource(R.string.viewer_err_preview_generic))
    val tooLarge = failure is ReiStateException && failure.uiText == UiText.Resource(R.string.viewer_err_too_large)
    return ViewerContent.Unavailable(message, retry = !tooLarge)
}
