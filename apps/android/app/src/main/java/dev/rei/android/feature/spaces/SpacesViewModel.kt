package dev.rei.android.feature.spaces

import androidx.annotation.StringRes
import androidx.compose.runtime.Immutable
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.createSavedStateHandle
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import dev.rei.android.R
import dev.rei.android.data.ChatAgent
import dev.rei.android.data.ChatCatalogRepository
import dev.rei.android.data.CreateSpaceRequest
import dev.rei.android.data.ReiApi
import dev.rei.android.data.ReiApiException
import dev.rei.android.data.SessionRepository
import dev.rei.android.data.SpaceBlueprintSummary
import dev.rei.android.data.SpaceSummary
import dev.rei.android.data.SpaceViewKind
import dev.rei.android.data.SpacesRepository
import dev.rei.android.data.createSpace
import dev.rei.android.data.offline.OfflineReadCache
import dev.rei.android.data.parseSpaceTags
import dev.rei.android.data.purgeSpace
import dev.rei.android.data.restoreSpace
import dev.rei.android.data.spaceBlueprints
import dev.rei.android.data.spaceTags
import dev.rei.android.data.spaceTrash
import dev.rei.android.data.spaces
import dev.rei.android.data.sortSpaces
import dev.rei.android.di.AppContainer
import dev.rei.android.ui.UiText
import dev.rei.android.ui.asUiText
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.FlowPreview
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.debounce
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** The three Spaces shelves: live active Spaces, read-only archived Spaces, and the 30-day Trash. */
enum class SpaceShelf(@StringRes val labelRes: Int, val statusParam: String?) {
    Active(R.string.spaces_index_shelf_active, "active"),
    Archived(R.string.spaces_index_shelf_archived, "archived"),
    Trash(R.string.spaces_index_shelf_trash, null),
}

/** What the New Space sheet creates: a blank A2UI Space, a blank Canvas Space, or a server-provided blueprint. */
sealed interface SpaceStarter {
    data object BlankA2ui : SpaceStarter
    data object BlankCanvas : SpaceStarter
    data class Blueprint(val id: String) : SpaceStarter
}

@Immutable
data class SpacesUiState(
    val shelf: SpaceShelf = SpaceShelf.Active,
    val query: String = "",
    val selectedTag: String? = null,
    val tags: List<String> = emptyList(),
    val spaces: List<SpaceSummary> = emptyList(),
    val trash: List<SpaceSummary> = emptyList(),
    val trashedCount: Int = 0,
    val loaded: Boolean = false,
    val loading: Boolean = false,
    /** List load error. Shown as the empty error state before [loaded], otherwise as a dismissible banner. */
    val error: UiText? = null,
    /** A restore, purge, or refresh action failed; the list itself stays valid. */
    val actionError: UiText? = null,
    val restoringIds: Set<String> = emptySet(),
    val purgingIds: Set<String> = emptySet(),
) {
    /** The rows the current shelf shows: pinned first then newest first for live shelves, server order for Trash. */
    val visibleSpaces: List<SpaceSummary> by lazy(LazyThreadSafetyMode.NONE) {
        if (shelf == SpaceShelf.Trash) trash else spaces
    }

    val filtering: Boolean get() = query.isNotBlank() || selectedTag != null
}

@Immutable
data class NewSpaceUiState(
    val visible: Boolean = false,
    val title: String = "",
    val description: String = "",
    val tagsInput: String = "",
    val pairedAgentId: String? = null,
    val agents: List<ChatAgent> = emptyList(),
    val starter: SpaceStarter = SpaceStarter.BlankA2ui,
    val blueprints: List<SpaceBlueprintSummary> = emptyList(),
    val blueprintsLoading: Boolean = false,
    val blueprintsError: UiText? = null,
    val creating: Boolean = false,
    val titleError: UiText? = null,
    /** Inline create failure; the sheet stays open with the typed values intact. */
    val error: UiText? = null,
)

private const val KeyShelf = "spaces_shelf"
private const val KeyQuery = "spaces_query"
private const val KeyTag = "spaces_tag"
private const val SearchDebounceMillis = 250L
private val BlueprintCanvasSuffix = Regex("\\s*\\(Canvas\\)$", RegexOption.IGNORE_CASE)

private data class ShelfFacets(val shelf: SpaceShelf, val tag: String?)

private data class LoadKey(
    val api: ReiApi?,
    val query: String,
    val shelf: SpaceShelf,
    val tag: String?,
)

/**
 * State and actions for the Spaces index: the Active/Archived/Trash shelves, 250ms-debounced search, tag filter,
 * Trash restore/purge, and the New Space sheet (blank A2UI/Canvas or a server blueprint).
 *
 * Refreshes quietly whenever the shared [SpacesRepository] completes a refresh (including on global
 * `spaces.changed`), so the current shelf follows edits made in a detail view, Web, or macOS without double fetches.
 */
@OptIn(FlowPreview::class)
class SpacesViewModel(
    private val session: SessionRepository,
    private val spaces: SpacesRepository,
    private val catalog: ChatCatalogRepository? = null,
    private val savedStateHandle: SavedStateHandle,
    private val offlineStore: OfflineReadCache? = null,
) : ViewModel() {
    private val initialShelf = savedStateHandle.get<String>(KeyShelf)
        ?.let { name -> SpaceShelf.entries.firstOrNull { it.name == name } } ?: SpaceShelf.Active
    private val initialQuery = savedStateHandle.get<String>(KeyQuery).orEmpty()
    private val initialTag = savedStateHandle.get<String>(KeyTag)?.takeIf { it.isNotBlank() }

    private val mutable = MutableStateFlow(
        SpacesUiState(
            shelf = initialShelf,
            query = initialQuery,
            selectedTag = initialTag,
        ),
    )
    val state: StateFlow<SpacesUiState> = mutable.asStateFlow()

    private val newSpaceMutable = MutableStateFlow(NewSpaceUiState())
    val newSpace: StateFlow<NewSpaceUiState> = newSpaceMutable.asStateFlow()

    private val createdFlow = MutableSharedFlow<SpaceSummary>(extraBufferCapacity = 2)
    /** Emits each newly created Space so the screen can open it immediately. */
    val created: SharedFlow<SpaceSummary> = createdFlow.asSharedFlow()

    private val queryFlow = MutableStateFlow(initialQuery)
    private val facets = MutableStateFlow(ShelfFacets(initialShelf, initialTag))
    private var activeCriteria: LoadKey? = null
    /** The shelf, search and tag that the rows in [SpacesUiState.spaces] belong to. */
    private var shownCriteria: LoadKey? = null
    private var loadJob: Job? = null
    private var blueprintJob: Job? = null

    init {
        viewModelScope.launch {
            combine(
                session.api,
                queryFlow.debounce(SearchDebounceMillis).distinctUntilChanged(),
                facets,
            ) { api, query, shelf -> LoadKey(api, query.trim(), shelf.shelf, shelf.tag) }
                .collect { key ->
                    activeCriteria = key
                    if (key.api != null) requestReload(key, quiet = false)
                }
        }
        viewModelScope.launch {
            spaces.changes.collect { activeCriteria?.let { key -> requestReload(key, quiet = true) } }
        }
        viewModelScope.launch {
            session.state.map { it.offline }.distinctUntilChanged().drop(1).collect { isOffline ->
                if (!isOffline) activeCriteria?.let { key -> requestReload(key, quiet = true) }
            }
        }
        catalog?.let { repository ->
            viewModelScope.launch {
                repository.state.collect { catalogState ->
                    newSpaceMutable.update { current ->
                        val agents = catalogState.agents
                        val defaultAgentId = catalogState.selectedAgentId
                            ?.takeIf { id -> agents.any { it.id == id } } ?: agents.firstOrNull()?.id
                        val paired = current.pairedAgentId?.takeIf { id -> agents.any { it.id == id } } ?: defaultAgentId
                        current.copy(agents = agents, pairedAgentId = if (agents.isEmpty()) current.pairedAgentId else paired)
                    }
                }
            }
        }
    }

    // ---- Shelves, search, and tag filter ---------------------------------------------------------------

    fun setShelf(shelf: SpaceShelf) {
        if (shelf == facets.value.shelf) return
        savedStateHandle[KeyShelf] = shelf.name
        facets.update { it.copy(shelf = shelf) }
        mutable.update { it.copy(shelf = shelf, error = null, actionError = null) }
    }

    fun setQuery(value: String) {
        savedStateHandle[KeyQuery] = value
        queryFlow.value = value
        mutable.update { it.copy(query = value, error = null) }
    }

    fun selectTag(tag: String?) {
        val next = tag?.takeIf { it.isNotBlank() }
        savedStateHandle[KeyTag] = next
        facets.update { it.copy(tag = next) }
        mutable.update { it.copy(selectedTag = next, error = null) }
    }

    /** Clears the search text and tag filter while keeping the current shelf. */
    fun clearFilters() {
        savedStateHandle[KeyQuery] = ""
        savedStateHandle[KeyTag] = null
        queryFlow.value = ""
        facets.update { it.copy(tag = null) }
        mutable.update { it.copy(query = "", selectedTag = null, error = null) }
    }

    /** Pull-to-refresh and retry: keeps the current rows visible while fetching. */
    fun refresh() {
        activeCriteria?.let { key -> requestReload(key, quiet = true) }
    }

    /** Retry after a failed load: replaces the error state with the loading spinner. */
    fun retry() {
        activeCriteria?.let { key -> requestReload(key, quiet = false) }
    }

    fun dismissActionError() {
        mutable.update { it.copy(actionError = null) }
    }

    private fun requestReload(key: LoadKey?, quiet: Boolean) {
        val effective = key ?: return
        val api = effective.api ?: return
        loadJob?.cancel()
        loadJob = viewModelScope.launch { reload(api, effective, quiet) }
    }

    private suspend fun reload(api: ReiApi, key: LoadKey, quiet: Boolean) {
        mutable.update {
            if (quiet) it.copy(loading = true, error = null)
            else it.copy(loading = true, loaded = false, error = null)
        }
        if (session.state.value.offline) {
            if (key.shelf == SpaceShelf.Trash) {
                mutable.update {
                    it.copy(
                        trash = emptyList(),
                        loaded = true,
                        loading = false,
                        error = UiText.Resource(R.string.offline_unavailable_trash),
                    )
                }
            } else {
                val (cached, cachedTags) = withContext(Dispatchers.IO) {
                    val items = offlineStore?.cachedSpaces(key.shelf.statusParam, key.query.ifBlank { null }, key.tag).orEmpty()
                    val tags = offlineStore?.cachedSpaceTags().orEmpty()
                    items to tags
                }
                shownCriteria = key
                mutable.update {
                    it.copy(
                        spaces = cached,
                        tags = if (cachedTags.isNotEmpty() || it.tags.isEmpty()) cachedTags else it.tags,
                        loaded = true,
                        loading = false,
                        error = null,
                    )
                }
            }
            return
        }
        try {
            if (key.shelf == SpaceShelf.Trash) {
                val trash = api.spaceTrash()
                if (session.currentApi !== api || activeCriteria != key) return
                mutable.update {
                    it.copy(
                        trash = trash,
                        trashedCount = trash.size,
                        loaded = true,
                        loading = false,
                        error = null,
                    )
                }
            } else {
                val page = api.spaces(status = key.shelf.statusParam, query = key.query.ifBlank { null }, tag = key.tag)
                val tags = loadTagsQuietly(api)
                if (session.currentApi !== api || activeCriteria != key) return
                val sorted = sortSpaces(page.spaces)
                if (key.query.isBlank() && key.tag == null) {
                    val statusParam = key.shelf.statusParam
                    if (statusParam != null) {
                        withContext(Dispatchers.IO) {
                            offlineStore?.cacheSpaces(statusParam, sorted)
                        }
                    }
                }
                shownCriteria = key
                mutable.update {
                    it.copy(
                        spaces = sorted,
                        trashedCount = page.trashedCount,
                        tags = tags ?: it.tags,
                        loaded = true,
                        loading = false,
                        error = null,
                    )
                }
            }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failure: Exception) {
            if (session.currentApi !== api) return
            if (failure is ReiApiException && failure.status in setOf(401, 426)) session.reportFailure(failure)
            if (key.shelf != SpaceShelf.Trash) {
                val (cached, cachedTags) = withContext(Dispatchers.IO) {
                    val items = offlineStore?.cachedSpaces(key.shelf.statusParam, key.query.ifBlank { null }, key.tag).orEmpty()
                    val tags = offlineStore?.cachedSpaceTags().orEmpty()
                    items to tags
                }
                if (activeCriteria != key) return
                // Rows of another shelf or search are no answer to this one.
                if (shownCriteria?.copy(api = null) != key.copy(api = null)) mutable.update { it.copy(spaces = emptyList()) }
                if (cached.isNotEmpty() || mutable.value.spaces.isNotEmpty()) {
                    shownCriteria = key
                    mutable.update {
                        it.copy(
                            spaces = if (cached.isNotEmpty()) cached else it.spaces,
                            tags = if (cachedTags.isNotEmpty() && it.tags.isEmpty()) cachedTags else it.tags,
                            loaded = true,
                            loading = false,
                            error = null,
                        )
                    }
                    return
                }
            }
            mutable.update {
                it.copy(
                    loading = false,
                    error = failure.asUiText(UiText.Resource(R.string.spaces_index_load_failed)),
                )
            }
        }
    }

    private suspend fun loadTagsQuietly(api: ReiApi): List<String>? = try {
        api.spaceTags()
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (_: Exception) {
        null
    }

    // ---- Trash restore and permanent delete ------------------------------------------------------------

    fun restoreFromTrash(spaceId: String) {
        if (spaceId in mutable.value.restoringIds) return
        val api = session.currentApi ?: return
        mutable.update { it.copy(restoringIds = it.restoringIds + spaceId, actionError = null) }
        viewModelScope.launch {
            try {
                val restored = api.restoreSpace(spaceId)
                if (session.currentApi !== api) return@launch
                spaces.applySpace(restored.space)
                mutable.update { state ->
                    state.copy(
                        trash = state.trash.filterNot { it.id == spaceId },
                        trashedCount = (state.trashedCount - 1).coerceAtLeast(0),
                        restoringIds = state.restoringIds - spaceId,
                    )
                }
                // The server count also covers archived Spaces that the active list does not hold.
                spaces.refresh()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                if (session.currentApi !== api) return@launch
                if (failure is ReiApiException && failure.status in setOf(401, 426)) session.reportFailure(failure)
                mutable.update {
                    it.copy(
                        restoringIds = it.restoringIds - spaceId,
                        actionError = failure.asUiText(UiText.Resource(R.string.spaces_index_restore_failed)),
                    )
                }
            }
        }
    }

    fun purgeFromTrash(spaceId: String) {
        if (spaceId in mutable.value.purgingIds) return
        val api = session.currentApi ?: return
        mutable.update { it.copy(purgingIds = it.purgingIds + spaceId, actionError = null) }
        viewModelScope.launch {
            try {
                api.purgeSpace(spaceId)
                if (session.currentApi !== api) return@launch
                mutable.update { state ->
                    state.copy(
                        trash = state.trash.filterNot { it.id == spaceId },
                        trashedCount = (state.trashedCount - 1).coerceAtLeast(0),
                        purgingIds = state.purgingIds - spaceId,
                    )
                }
                spaces.refresh()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                if (session.currentApi !== api) return@launch
                if (failure is ReiApiException && failure.status in setOf(401, 426)) session.reportFailure(failure)
                mutable.update {
                    it.copy(
                        purgingIds = it.purgingIds - spaceId,
                        actionError = failure.asUiText(UiText.Resource(R.string.spaces_index_purge_failed)),
                    )
                }
            }
        }
    }

    // ---- New Space sheet -------------------------------------------------------------------------------

    fun openNewSpace() {
        val catalogState = catalog?.state?.value
        val agents = catalogState?.agents ?: newSpaceMutable.value.agents
        val defaultAgentId = catalogState?.selectedAgentId
            ?.takeIf { id -> agents.any { it.id == id } } ?: agents.firstOrNull()?.id
        blueprintJob?.cancel()
        newSpaceMutable.value = NewSpaceUiState(
            visible = true,
            agents = agents,
            pairedAgentId = defaultAgentId,
            starter = SpaceStarter.BlankA2ui,
        )
        loadBlueprints()
    }

    fun closeNewSpace() {
        if (newSpaceMutable.value.creating) return
        blueprintJob?.cancel()
        newSpaceMutable.update { it.copy(visible = false, creating = false) }
    }

    fun retryBlueprints() {
        if (newSpaceMutable.value.visible) loadBlueprints()
    }

    fun setNewTitle(value: String) {
        newSpaceMutable.update { it.copy(title = value.take(200), titleError = null, error = null) }
    }

    fun setNewDescription(value: String) {
        newSpaceMutable.update { it.copy(description = value.take(500), error = null) }
    }

    fun setNewTagsInput(value: String) {
        newSpaceMutable.update { it.copy(tagsInput = value, error = null) }
    }

    fun selectPairedAgent(agentId: String?) {
        newSpaceMutable.update { it.copy(pairedAgentId = agentId?.takeIf { id -> id.isNotBlank() }, error = null) }
    }

    fun selectStarter(starter: SpaceStarter) {
        newSpaceMutable.update { state ->
            val blueprint = (starter as? SpaceStarter.Blueprint)?.let { chosen -> state.blueprints.firstOrNull { it.id == chosen.id } }
            state.copy(
                starter = starter,
                title = if (state.title.isBlank() && blueprint != null) {
                    blueprint.name.replace(BlueprintCanvasSuffix, "")
                } else {
                    state.title
                },
                description = if (state.description.isBlank() && blueprint != null) blueprint.description else state.description,
                tagsInput = if (state.tagsInput.isBlank() && blueprint != null) blueprint.tags.joinToString(", ") else state.tagsInput,
                titleError = null,
                error = null,
            )
        }
    }

    fun createSpace() {
        val current = newSpaceMutable.value
        if (current.creating) return
        val title = current.title.trim()
        if (title.isEmpty()) {
            newSpaceMutable.update { it.copy(titleError = UiText.Resource(R.string.spaces_create_title_required), error = null) }
            return
        }
        val api = session.currentApi ?: run {
            newSpaceMutable.update { it.copy(error = UiText.Resource(R.string.spaces_create_failed)) }
            return
        }
        val blueprintId = (current.starter as? SpaceStarter.Blueprint)?.id
        val request = CreateSpaceRequest(
            title = title,
            description = current.description.trim().takeIf { it.isNotEmpty() },
            tags = parseSpaceTags(current.tagsInput),
            pairedAgentId = current.pairedAgentId?.takeIf { it.isNotBlank() },
            viewKind = if (current.starter == SpaceStarter.BlankCanvas) SpaceViewKind.Canvas else null,
            blueprintId = blueprintId,
        )
        newSpaceMutable.update { it.copy(creating = true, titleError = null, error = null) }
        viewModelScope.launch {
            try {
                val detail = api.createSpace(request)
                if (session.currentApi !== api) {
                    newSpaceMutable.update { it.copy(creating = false) }
                    return@launch
                }
                spaces.applySpace(detail.space)
                newSpaceMutable.value = NewSpaceUiState(visible = false, agents = newSpaceMutable.value.agents)
                createdFlow.tryEmit(detail.space)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                if (session.currentApi !== api) {
                    newSpaceMutable.update { it.copy(creating = false) }
                    return@launch
                }
                if (failure is ReiApiException && failure.status in setOf(401, 426)) session.reportFailure(failure)
                newSpaceMutable.update {
                    it.copy(
                        creating = false,
                        error = failure.asUiText(UiText.Resource(R.string.spaces_create_failed)),
                    )
                }
            }
        }
    }

    private fun loadBlueprints() {
        val api = session.currentApi
        if (api == null) {
            newSpaceMutable.update { it.copy(blueprintsLoading = false) }
            return
        }
        blueprintJob?.cancel()
        newSpaceMutable.update { it.copy(blueprintsLoading = true, blueprintsError = null) }
        blueprintJob = viewModelScope.launch {
            try {
                val blueprints = api.spaceBlueprints()
                if (session.currentApi !== api) return@launch
                newSpaceMutable.update { it.copy(blueprints = blueprints, blueprintsLoading = false, blueprintsError = null) }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                if (session.currentApi !== api) return@launch
                if (failure is ReiApiException && failure.status in setOf(401, 426)) session.reportFailure(failure)
                newSpaceMutable.update {
                    it.copy(
                        blueprintsLoading = false,
                        blueprintsError = failure.asUiText(UiText.Resource(R.string.spaces_create_blueprints_failed)),
                    )
                }
            }
        }
    }

    companion object {
        fun factory(container: AppContainer): ViewModelProvider.Factory = viewModelFactory {
            initializer {
                SpacesViewModel(
                    session = container.sessionRepository,
                    spaces = container.spacesRepository,
                    catalog = container.chatCatalogRepository,
                    savedStateHandle = createSavedStateHandle(),
                    offlineStore = container.offlineStore,
                )
            }
        }
    }
}
