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
import dev.rei.android.di.AppContainer
import dev.rei.android.di.AppDispatchers
import dev.rei.android.ui.UiText
import dev.rei.android.ui.asUiText
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.FlowPreview
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.debounce
import kotlinx.coroutines.flow.distinctUntilChanged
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

    init {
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
        try {
            val page = api.listLibrary(query)
            if (query.folderId != null && page.folders.none { it.id == query.folderId }) openFolder(null)
            mutable.update { it.copy(files = page.files, folders = page.folders, nextCursor = page.nextCursor, loaded = true, refreshing = false) }
        } catch (failure: CancellationException) {
            throw failure
        } catch (failure: Exception) {
            mutable.update {
                it.copy(
                    loaded = true,
                    refreshing = false,
                    loadFailed = it.files.isEmpty(),
                    error = failure.asUiText(UiText.Resource(R.string.library_err_load)),
                )
            }
        }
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

    /** Uploads the picked documents one after another; each failure is reported and the rest still go. */
    fun upload(resolver: ContentResolver, uris: List<Uri>, defaultFilename: String, folderId: String?) {
        val api = api ?: return
        if (uris.isEmpty() || state.value.upload != null) return
        val folder = folderId?.let { mapOf("folder" to it) }.orEmpty()
        mutable.update { it.copy(upload = UploadProgress(1, uris.size, defaultFilename), uploadError = emptyList()) }
        viewModelScope.launch {
            val problems = mutableListOf<UiText>()
            uris.forEachIndexed { index, uri ->
                try {
                    val (name, body) = withContext(dispatchers.io) { resolver.uploadBody(uri, defaultFilename) }
                    mutable.update { it.copy(upload = UploadProgress(index + 1, uris.size, name), uploadError = emptyList()) }
                    try {
                        api.uploadFile(listOf("api", "files"), name, body, query = folder)
                    } catch (failure: CancellationException) {
                        throw failure
                    } catch (failure: Exception) {
                        problems += UiText.Resource(
                            R.string.library_err_upload_item,
                            name,
                            failure.asUiText(UiText.Resource(R.string.library_err_upload_failed)),
                        )
                    }
                } catch (failure: CancellationException) {
                    throw failure
                } catch (failure: Exception) {
                    problems += failure.asUiText(UiText.Resource(R.string.library_err_read_file))
                }
            }
            mutable.update { it.copy(upload = null, uploadError = problems) }
            workspace.notifyFilesChanged()
        }
    }

    companion object {
        fun factory(container: AppContainer): ViewModelProvider.Factory = viewModelFactory {
            initializer {
                LibraryViewModel(
                    session = container.sessionRepository,
                    workspace = container.workspaceRepository,
                    savedStateHandle = createSavedStateHandle(),
                    dispatchers = container.dispatchers,
                )
            }
        }
    }
}
