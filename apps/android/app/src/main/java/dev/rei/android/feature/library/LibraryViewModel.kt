package dev.rei.android.feature.library

import android.content.ContentResolver
import android.net.Uri
import androidx.compose.runtime.Immutable
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.createSavedStateHandle
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import dev.rei.android.R
import dev.rei.android.data.LibraryFile
import dev.rei.android.data.LibraryVersion
import dev.rei.android.data.LibraryFolder
import dev.rei.android.data.LibraryQuery
import dev.rei.android.data.LibrarySort
import dev.rei.android.data.LibraryTab
import dev.rei.android.data.ReiApi
import dev.rei.android.data.ReiApiException
import dev.rei.android.data.SessionRepository
import dev.rei.android.data.WorkspaceRepository
import dev.rei.android.data.listLibrary
import dev.rei.android.data.moveLibraryFile
import dev.rei.android.data.purgeLibraryFile
import dev.rei.android.data.saveLibraryFolder
import dev.rei.android.data.setFileFavorite
import dev.rei.android.data.setFileTrashed
import dev.rei.android.data.uploadBody
import dev.rei.android.data.fileUploadBody
import dev.rei.android.data.offline.CachedLibraryFile
import dev.rei.android.data.offline.LargeUploadBytes
import dev.rei.android.data.offline.LibraryUploadPayload
import dev.rei.android.data.offline.LocalIdPrefix
import dev.rei.android.data.offline.OfflinePayloads
import dev.rei.android.data.offline.OfflineReadCache
import dev.rei.android.data.offline.OfflineStore
import dev.rei.android.data.offline.OutboxOp
import dev.rei.android.data.offline.localId
import dev.rei.android.data.offline.deleteQuietly
import dev.rei.android.di.AppContainer
import dev.rei.android.di.AppDispatchers
import dev.rei.android.ui.UiText
import dev.rei.android.ui.asUiText
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.FlowPreview
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.debounce
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** An upload in flight: [index] of [total], the file's [name]. */
data class UploadProgress(val index: Int, val total: Int, val name: String)

enum class LibraryAction { Move, Favorite, Unfavorite, Trash, Restore, Delete }

data class LibraryBatchResult(val succeeded: Int, val failed: Int, val firstError: UiText?)

@Immutable
data class LibraryUiState(
    /** What the field shows right now; [query] follows it after a short pause. */
    val searchText: String = "",
    val query: LibraryQuery = LibraryQuery(),
    val files: List<LibraryFile> = emptyList(),
    /** The first page of the current query has arrived (or failed). */
    val loaded: Boolean = false,
    val refreshing: Boolean = false,
    val loadingMore: Boolean = false,
    val nextCursor: String? = null,
    val loadFailed: Boolean = false,
    val error: UiText? = null,
    val upload: UploadProgress? = null,
    val uploadError: List<UiText> = emptyList(),
    val folders: List<LibraryFolder> = emptyList(),
    val listView: Boolean = false,
    val selecting: Boolean = false,
    val selected: List<LibraryFile> = emptyList(),
    val batchRunning: Boolean = false,
    val batchResult: LibraryBatchResult? = null,
    val savingFolder: Boolean = false,
    val folderError: UiText? = null,
) {
    val folder get() = folders.firstOrNull { it.id == query.folderId }
}

private const val KeyText = "library_text"
private const val KeyTab = "library_tab"
private const val KeyType = "library_type"
private const val KeyOrigin = "library_origin"
private const val KeySort = "library_sort"
private const val KeyFolder = "library_folder"
private const val KeyListView = "library_list_view"

/** Paging, search, filters, upload and refresh for the Library list. The opened file is the viewer's business. */
@OptIn(FlowPreview::class)
class LibraryViewModel(
    private val session: SessionRepository,
    private val workspace: WorkspaceRepository,
    private val savedStateHandle: SavedStateHandle,
    private val dispatchers: AppDispatchers = AppDispatchers(),
    private val preprocessor: dev.rei.android.feature.media.MediaPreprocessor? = null,
    private val behavior: dev.rei.android.data.AppBehaviorStore? = null,
    private val offlineStore: OfflineStore? = null,
    private val enqueueSync: (requiresUnmetered: Boolean) -> Unit = {},
    private val readCache: OfflineReadCache? = offlineStore,
    /** Outlives the screen: picked files are still read and queued after the person leaves the Library. */
    private val uploadScope: CoroutineScope? = null,
) : ViewModel() {
    private val initialText = savedStateHandle.get<String>(KeyText).orEmpty()
    private val initialFacets = LibraryQuery(
        text = initialText,
        type = savedStateHandle.get<String>(KeyType).orEmpty(),
        origin = savedStateHandle.get<String>(KeyOrigin).orEmpty(),
        sort = savedStateHandle.get<String>(KeySort)?.let { name -> LibrarySort.entries.firstOrNull { it.name == name } } ?: LibrarySort.Recent,
        tab = savedStateHandle.get<String>(KeyTab)?.let { name -> LibraryTab.entries.firstOrNull { it.name == name } } ?: LibraryTab.All,
        folderId = savedStateHandle[KeyFolder],
    )

    private val mutable = MutableStateFlow(LibraryUiState(searchText = initialText, query = initialFacets,
        listView = savedStateHandle[KeyListView] ?: false))
    val state: StateFlow<LibraryUiState> = mutable.asStateFlow()
    private val text = MutableStateFlow(initialText)
    private val facets = MutableStateFlow(initialFacets)
    private var load: Job? = null
    private var more: Job? = null
    private var api: ReiApi? = null
    private var left = false

    init {
        viewModelScope.launch {
            workspace.requestedFolder.filterNotNull().collect { id ->
                openFolder(id)
                workspace.folderShown(id)
            }
        }
        viewModelScope.launch {
            combine(session.api, text.debounce(250).distinctUntilChanged(), facets) { api, text, facets ->
                api to facets.copy(text = text)
            }.collect { (api, query) ->
                load?.cancel()
                more?.cancel()
                val sourceChanged = this@LibraryViewModel.api != api
                this@LibraryViewModel.api = api
                mutable.update {
                    if (sourceChanged || query != it.query) it.copy(query = query, files = emptyList(), loaded = false,
                        nextCursor = null, loadingMore = false, selecting = false, selected = emptyList(),
                        batchResult = null, folders = if (sourceChanged) emptyList() else it.folders)
                    else it
                }
                if (api != null) load = viewModelScope.launch { reload(api, query, refreshing = false) }
            }
        }
        viewModelScope.launch { workspace.filesChanged.collect { refresh(quiet = true) } }
        viewModelScope.launch {
            session.state.map { it.offline }.distinctUntilChanged().drop(1).collect { isOffline ->
                if (!isOffline) refresh(quiet = true)
            }
        }
    }

    fun setText(value: String) {
        savedStateHandle[KeyText] = value
        mutable.update { it.copy(searchText = value) }
        text.value = value
    }

    fun openFolder(id: String?) {
        if (state.value.batchRunning) return
        savedStateHandle[KeyFolder] = id
        setText("")
        facets.update { it.copy(folderId = id) }
    }

    fun setListView(value: Boolean) {
        savedStateHandle[KeyListView] = value
        mutable.update { it.copy(listView = value) }
    }

    fun setTab(tab: LibraryTab) {
        savedStateHandle[KeyTab] = tab.name
        facets.update { it.copy(tab = tab) }
    }

    fun setType(type: String) {
        savedStateHandle[KeyType] = type
        facets.update { it.copy(type = type) }
    }

    fun setOrigin(origin: String) {
        savedStateHandle[KeyOrigin] = origin
        facets.update { it.copy(origin = origin) }
    }

    fun setSort(sort: LibrarySort) {
        savedStateHandle[KeySort] = sort.name
        facets.update { it.copy(sort = sort) }
    }

    fun clearFilters() {
        savedStateHandle[KeyType] = ""
        savedStateHandle[KeyOrigin] = ""
        savedStateHandle[KeyTab] = LibraryTab.All.name
        facets.update { it.copy(type = "", origin = "", tab = LibraryTab.All) }
        setText("")
    }

    /** Pull to refresh, or a quiet reload after a change elsewhere (the rows stay where they are). */
    fun refresh(quiet: Boolean = false) {
        val api = api ?: return
        load?.cancel()
        load = viewModelScope.launch { reload(api, mutable.value.query, refreshing = !quiet) }
    }

    fun retry() = refresh()

    private suspend fun reload(api: ReiApi, query: LibraryQuery, refreshing: Boolean) {
        more?.cancel()
        mutable.update { it.copy(refreshing = refreshing, loadingMore = false, error = null, loadFailed = false) }
        val local = if (query.tab == LibraryTab.All && !query.filtered) {
            withContext(dispatchers.io) { pendingFiles(query.folderId) }
        } else {
            emptyList()
        }
        val cached = withContext(dispatchers.io) { loadCached(query) }
        if (session.state.value.offline) {
            val files = ((local + (cached?.second.orEmpty())).distinctBy(LibraryFile::id))
            val folders = cached?.first.orEmpty()
            mutable.update {
                it.copy(
                    files = files,
                    folders = if (folders.isNotEmpty() || it.folders.isEmpty()) folders else it.folders,
                    nextCursor = null,
                    loaded = true,
                    refreshing = false,
                    loadFailed = false,
                    error = null,
                )
            }
            return
        }
        if (local.isNotEmpty() || (cached != null && (cached.second.isNotEmpty() || cached.first.isNotEmpty()))) {
            mutable.update {
                val merged = (local + (cached?.second.orEmpty()) + it.files).distinctBy(LibraryFile::id)
                it.copy(
                    files = if (it.files.isEmpty()) merged else (local + it.files).distinctBy(LibraryFile::id),
                    folders = if (it.folders.isEmpty()) cached?.first.orEmpty() else it.folders,
                )
            }
        }
        try {
            val page = api.listLibrary(query)
            if (query.tab == LibraryTab.All && !query.filtered) {
                withContext(dispatchers.io) {
                    readCache?.cacheLibrary(page.folders, page.files, query.folderId)
                }
            }
            if (query.folderId != null && page.folders.none { it.id == query.folderId }) openFolder(null)
            mutable.update {
                it.copy(
                    files = (local + page.files).distinctBy(LibraryFile::id),
                    folders = page.folders,
                    nextCursor = page.nextCursor,
                    loaded = true,
                    refreshing = false,
                )
            }
        } catch (failure: CancellationException) {
            throw failure
        } catch (failure: Exception) {
            val fallback = cached ?: withContext(dispatchers.io) { loadCached(query) }
            val fallbackFiles = (local + (fallback?.second.orEmpty())).distinctBy(LibraryFile::id)
            val fallbackFolders = fallback?.first.orEmpty()
            val hasCache = fallback != null && (fallbackFiles.isNotEmpty() || fallbackFolders.isNotEmpty() || query.tab != LibraryTab.Trash)
            mutable.update {
                val shownFiles = if (it.files.isEmpty()) fallbackFiles else it.files
                val shownFolders = if (it.folders.isEmpty()) fallbackFolders else it.folders
                it.copy(
                    files = shownFiles,
                    folders = shownFolders,
                    loaded = true,
                    refreshing = false,
                    loadFailed = shownFiles.isEmpty() && !hasCache,
                    error = if (shownFiles.isNotEmpty() || hasCache) null else failure.asUiText(UiText.Resource(R.string.library_err_load)),
                )
            }
        }
    }

    private fun loadCached(query: LibraryQuery): Pair<List<LibraryFolder>, List<LibraryFile>>? {
        val cache = readCache ?: return null
        val folders = cache.allLibraryFolders().map { LibraryFolder(it.id, it.name, it.parentId) }
        val files = cache.cachedLibraryFiles(query)
        return folders to files
    }

    fun loadMore() {
        val api = api ?: return
        val current = mutable.value
        val cursor = current.nextCursor ?: return
        if (!current.loaded || current.loadingMore || current.refreshing || more?.isActive == true || load?.isActive == true) return
        mutable.update { it.copy(loadingMore = true) }
        more = viewModelScope.launch {
            try {
                val page = api.listLibrary(current.query, cursor)
                mutable.update { state ->
                    state.copy(
                        files = (state.files + page.files).distinctBy { it.id },
                        nextCursor = page.nextCursor,
                        loadingMore = false,
                    )
                }
            } catch (failure: CancellationException) {
                throw failure
            } catch (failure: Exception) {
                mutable.update { it.copy(loadingMore = false, error = failure.asUiText(UiText.Resource(R.string.library_err_load_more))) }
            }
        }
    }

    private fun pendingFiles(folderId: String?): List<LibraryFile> =
        offlineStore?.libraryFiles(folderId)
            ?.filter { it.id.startsWith(LocalIdPrefix) }
            ?.map { it.asPendingFile() }
            .orEmpty()

    fun dismissError() = mutable.update { it.copy(error = null, uploadError = emptyList()) }

    fun startSelection(file: LibraryFile? = null) {
        mutable.update { it.copy(selecting = true, selected = file?.let(::listOf).orEmpty(), batchResult = null) }
    }

    fun toggleSelection(file: LibraryFile) {
        mutable.update {
            if (it.batchRunning) it
            else it.copy(
                selected = if (it.selected.any { selected -> selected.id == file.id })
                    it.selected.filterNot { selected -> selected.id == file.id } else it.selected + file,
                batchResult = null,
            )
        }
    }

    fun finishSelection() {
        if (!state.value.batchRunning) mutable.update {
            it.copy(selecting = false, selected = emptyList(), batchResult = null)
        }
    }

    fun dismissBatchResult() = mutable.update { it.copy(batchResult = null) }

    fun applySelection(action: LibraryAction, destination: String? = null) {
        val api = api ?: return
        val current = state.value
        if (current.batchRunning || current.selected.isEmpty()) return
        val inTrash = action == LibraryAction.Delete || action == LibraryAction.Restore
        if (current.selected.any { it.trashed != inTrash }) return
        mutable.update { it.copy(batchRunning = true, batchResult = null) }
        viewModelScope.launch {
            val failures = mutableListOf<LibraryFile>()
            var firstError: UiText? = null
            for (file in current.selected) {
                try {
                    when (action) {
                        LibraryAction.Move -> api.moveLibraryFile(file.id, destination)
                        LibraryAction.Favorite, LibraryAction.Unfavorite -> api.setFileFavorite(file.id, action == LibraryAction.Favorite)
                        LibraryAction.Trash, LibraryAction.Restore -> api.setFileTrashed(file.id, action == LibraryAction.Trash)
                        LibraryAction.Delete -> api.purgeLibraryFile(file.id)
                    }
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (failure: Exception) {
                    // A lost successful purge response may be followed by a 404 when the user retries.
                    if (action == LibraryAction.Delete && failure is ReiApiException && failure.status == 404) continue
                    failures += file
                    if (firstError == null) firstError = UiText.Resource(
                        R.string.library_batch_item_failed, file.name, failure.asUiText(UiText.Resource(R.string.library_batch_failed)),
                    )
                }
            }
            mutable.update {
                it.copy(batchRunning = false, selected = failures, selecting = failures.isNotEmpty(),
                    batchResult = LibraryBatchResult(current.selected.size - failures.size, failures.size, firstError))
            }
            workspace.notifyFilesChanged()
        }
    }

    fun clearFolderError() = mutable.update { it.copy(folderError = null) }

    fun saveFolder(name: String, rename: LibraryFolder?, onSaved: () -> Unit) {
        val api = api ?: return
        val current = state.value
        if (current.savingFolder || name.isBlank()) return
        val parent = if (rename == null) current.query.folderId else rename.parentId
        mutable.update { it.copy(savingFolder = true, folderError = null) }
        viewModelScope.launch {
            try {
                val folder = api.saveLibraryFolder(name.trim(), parent, rename?.id)
                mutable.update { it.copy(folders = it.folders.filterNot { previous -> previous.id == folder.id } + folder) }
                onSaved()
                if (rename == null) openFolder(folder.id) else refresh(quiet = true)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                mutable.update { it.copy(folderError = failure.asUiText(UiText.Resource(R.string.library_folder_failed))) }
            } finally {
                mutable.update { it.copy(savingFolder = false) }
            }
        }
    }

    /**
     * Stages picked documents into the outbox. A staged file appears immediately as a pending Library card with its
     * local thumbnail, then syncs in the background (waiting for Wi-Fi when the person asked for that).
     */
    fun upload(resolver: ContentResolver, uris: List<Uri>, defaultFilename: String, folderId: String?) {
        if (uris.isEmpty() || state.value.upload != null) return
        val folder = folderId?.let { mapOf("folder" to it) }.orEmpty()
        mutable.update { it.copy(upload = UploadProgress(1, uris.size, defaultFilename), uploadError = emptyList()) }
        (uploadScope ?: viewModelScope).launch {
            val problems = mutableListOf<UiText>()
            val owner = withContext(dispatchers.io) { offlineStore?.ownerServerUrl() }
            uris.forEachIndexed { index, uri ->
                try {
                    val staged = preprocessor?.stage(
                        uri,
                        dev.rei.android.feature.media.StageOptions(
                            preset = behavior?.state?.value?.mediaPreset ?: dev.rei.android.data.MediaPreset.Balanced,
                            stripGps = behavior?.state?.value?.stripGps ?: true,
                        ),
                    )
                    val name = staged?.displayName ?: defaultFilename
                    mutable.update { it.copy(upload = UploadProgress(index + 1, uris.size, name), uploadError = emptyList()) }
                    val store = offlineStore
                    if (staged != null && store != null) {
                        val id = localId()
                        try {
                            withContext(dispatchers.io) {
                                // Signing out or changing servers drops queued work, and the rest of these files with it.
                                if (store.ownerServerUrl() != owner) throw java.io.IOException("account_changed")
                                store.insertPlaceholderFile(
                                    id = id,
                                    folderId = folderId,
                                    name = staged.displayName,
                                    mimeType = staged.mimeType,
                                    stagedPath = staged.file.absolutePath,
                                    thumbPath = staged.thumbnailPath,
                                )
                                val large = staged.file.length() > LargeUploadBytes
                                val waitForWifi = large && behavior?.state?.value?.wifiOnlyLargeUploads == true
                                val outboxId = store.enqueue(
                                    OutboxOp.LibraryUploadNew,
                                    targetId = id,
                                    baseRevision = null,
                                    payloadJson = OfflinePayloads.upload(
                                        LibraryUploadPayload(
                                            localId = id,
                                            fileName = staged.displayName,
                                            mimeType = staged.mimeType,
                                            folderId = folderId,
                                        ),
                                    ),
                                    stagedFilePath = staged.file.absolutePath,
                                    requiresUnmetered = large,
                                )
                                try {
                                    enqueueSync(false)
                                    if (waitForWifi) enqueueSync(true)
                                } catch (failure: Exception) {
                                    store.deleteOutbox(outboxId)
                                    throw failure
                                }
                            }
                        } catch (failure: Exception) {
                            withContext(dispatchers.io) {
                                store.deleteLocalFile(id)
                            }
                            staged.file.deleteQuietly()
                            throw failure
                        }
                    } else {
                        val api = api ?: throw java.io.IOException("not_connected")
                        if (staged != null) {
                            try {
                                api.uploadFile(
                                    listOf("api", "files"),
                                    staged.displayName,
                                    fileUploadBody(staged.file, staged.mimeType),
                                    query = folder,
                                )
                            } finally {
                                staged.file.deleteQuietly()
                            }
                        } else {
                            val (fallbackName, body) = withContext(dispatchers.io) { resolver.uploadBody(uri, defaultFilename) }
                            api.uploadFile(listOf("api", "files"), fallbackName, body, query = folder)
                        }
                    }
                } catch (failure: CancellationException) {
                    throw failure
                } catch (failure: Exception) {
                    problems += failure.asUiText(UiText.Resource(R.string.library_err_upload_failed))
                }
            }
            mutable.update { it.copy(upload = null, uploadError = problems) }
            // Nobody sees this screen's own error list any more.
            if (left) problems.firstOrNull()?.let(workspace::showNotice)
            workspace.notifyFilesChanged()
        }
    }

    override fun onCleared() {
        left = true
    }

    companion object {
        fun factory(container: AppContainer): ViewModelProvider.Factory = viewModelFactory {
            initializer {
                LibraryViewModel(
                    session = container.sessionRepository,
                    workspace = container.workspaceRepository,
                    savedStateHandle = createSavedStateHandle(),
                    dispatchers = container.dispatchers,
                    preprocessor = container.mediaPreprocessor,
                    behavior = container.behaviorStore,
                    offlineStore = container.offlineStore,
                    enqueueSync = { unmetered ->
                        dev.rei.android.data.offline.SyncScheduler.enqueue(container.appContext, requiresUnmetered = unmetered)
                    },
                    uploadScope = container.appScope,
                )
            }
        }
    }
}


private fun CachedLibraryFile.asPendingFile() = LibraryFile(
    id = id,
    name = name,
    origin = "upload",
    creator = "",
    createdAt = updatedAt,
    updatedAt = updatedAt,
    favorite = false,
    trashedAt = null,
    current = LibraryVersion(
        fileId = id,
        versionId = "",
        number = 0,
        name = name,
        mediaType = mimeType,
        size = sizeBytes,
        createdAt = updatedAt,
        creator = "",
    ),
    folderId = folderId,
    localThumbPath = localThumbPath,
    pendingUpload = true,
)
