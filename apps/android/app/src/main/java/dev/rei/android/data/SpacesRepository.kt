package dev.rei.android.data

import dev.rei.android.R
import dev.rei.android.data.offline.OfflineReadCache
import dev.rei.android.di.AppDispatchers
import dev.rei.android.ui.UiText
import dev.rei.android.ui.asUiText
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** Live active Spaces shared by the drawer, index, and every detail surface. */
data class SpacesRepositoryState(
    val spaces: List<SpaceSummary> = emptyList(),
    val trashedCount: Int = 0,
    val loaded: Boolean = false,
    val loading: Boolean = false,
    val error: UiText? = null,
)

/**
 * Application-scoped active Spaces repository. Refreshes on sign-in, on reconnect snapshots, and whenever the server
 * reports `spaces.changed`, so the drawer's Pinned Spaces and every open list stay in sync with Web and macOS.
 */
class SpacesRepository(
    private val scope: CoroutineScope,
    private val session: SessionRepository,
    private val dispatchers: AppDispatchers = AppDispatchers(),
    private val offlineStore: OfflineReadCache? = null,
) {
    private val mutableState = MutableStateFlow(SpacesRepositoryState())
    val state: StateFlow<SpacesRepositoryState> = mutableState.asStateFlow()
    private val changesFlow = MutableSharedFlow<Unit>(extraBufferCapacity = 16)

    /** Emits after each successful refresh so lists on every shelf (including archived/trash) can reload. */
    val changes: SharedFlow<Unit> = changesFlow.asSharedFlow()

    private var loadJob: Job? = null
    private var hydrateJob: Job? = null
    private val current get() = mutableState.value

    init {
        scope.launch(dispatchers.main) {
            session.api.collect { api ->
                loadJob?.cancel()
                hydrateJob?.cancel()
                loadJob = null
                if (api == null) {
                    mutableState.value = SpacesRepositoryState()
                } else {
                    hydrateFromCache(api)
                    if (!session.state.value.offline) refresh()
                }
            }
        }
        scope.launch(dispatchers.main) {
            session.state.map { it.offline }.distinctUntilChanged().drop(1).collect { isOffline ->
                if (!isOffline && session.currentApi != null) refresh()
            }
        }
        scope.launch(dispatchers.main) {
            session.globalEvents.collect { event ->
                val active = session.currentApi ?: return@collect
                when (event) {
                    is GlobalEvent.Snapshot, is GlobalEvent.SpacesChanged ->
                        if (session.currentApi === active && !session.state.value.offline) refresh()
                    else -> Unit
                }
            }
        }
    }

    private fun hydrateFromCache(api: ReiApi) {
        val store = offlineStore ?: return
        hydrateJob = scope.launch(dispatchers.main) {
            val cached = withContext(dispatchers.io) { store.cachedSpaces(status = "active") }
            if (session.currentApi !== api || current.loaded) return@launch
            if (cached.isNotEmpty() || session.state.value.offline) {
                mutableState.value = SpacesRepositoryState(
                    spaces = cached,
                    loaded = true,
                    loading = false,
                    error = null,
                )
            }
        }
    }

    /** Fetch the active Spaces shelf plus the current Trash count. Errors remain visible to retry from the UI. */
    fun refresh() {
        val api = session.currentApi ?: return
        if (session.state.value.offline) return
        loadJob?.cancel()
        loadJob = scope.launch(dispatchers.main) {
            mutableState.update { it.copy(loading = true, error = null) }
            try {
                val page = api.spaces(status = "active")
                if (session.currentApi !== api) return@launch
                val sorted = sortSpaces(page.spaces)
                mutableState.value = SpacesRepositoryState(
                    spaces = sorted,
                    trashedCount = page.trashedCount,
                    loaded = true,
                    loading = false,
                    error = null,
                )
                offlineStore?.let { store ->
                    scope.launch(dispatchers.io) { runCatching { store.cacheSpaces("active", sorted) } }
                }
                changesFlow.tryEmit(Unit)
            } catch (failure: CancellationException) {
                throw failure
            } catch (failure: Exception) {
                if (failure is ReiApiException && failure.status in setOf(401, 426)) {
                    session.reportFailure(failure)
                }
                mutableState.update {
                    it.copy(
                        loaded = true,
                        loading = false,
                        error = if (it.spaces.isNotEmpty()) null else failure.asUiText(UiText.Resource(R.string.chat_err_network)),
                    )
                }
            }
        }
    }

    /** Pinned active Spaces whose schedule (if any) is active at [nowMs]. */
    fun pinnedSpaces(nowMs: Long): List<SpaceSummary> = pinnedSpacesAt(current.spaces, nowMs)

    fun hasScheduledPins(): Boolean = current.spaces.any {
        it.pinned && it.status == SpaceStatus.Active && it.trashedAt == null && !it.pinScheduleJson.isNullOrBlank()
    }

    /** Applies a Space mutation result locally before the SSE refresh lands. */
    fun applySpace(space: SpaceSummary) {
        val active = space.status == SpaceStatus.Active && space.trashedAt == null
        mutableState.update { state ->
            val without = state.spaces.filterNot { it.id == space.id }
            state.copy(
                spaces = if (active) sortSpaces(without + space) else without,
            )
        }
        offlineStore?.let { store ->
            scope.launch(dispatchers.io) {
                runCatching {
                    if (space.trashedAt != null) store.removeCachedSpace(space.id) else store.upsertCachedSpace(space)
                }
            }
        }
    }

    /** Removes a Space that was trashed or permanently deleted. */
    fun removeSpace(id: String, incrementTrash: Boolean = false) {
        mutableState.update { state ->
            state.copy(
                spaces = state.spaces.filterNot { it.id == id },
                trashedCount = if (incrementTrash) state.trashedCount + 1 else state.trashedCount,
            )
        }
        offlineStore?.let { store ->
            scope.launch(dispatchers.io) { runCatching { store.removeCachedSpace(id) } }
        }
    }

}

/** Pinned active Spaces whose schedule (if any) is active at [nowMs], preserving server order. */
fun pinnedSpacesAt(spaces: List<SpaceSummary>, nowMs: Long): List<SpaceSummary> =
    spaces.filter { space ->
        space.pinned && space.status == SpaceStatus.Active && space.trashedAt == null &&
            isPinScheduleActive(space.pinScheduleJson, nowMs)
    }

/** The drawer and list order for active Spaces: pinned first, then most recently updated. */
fun sortSpaces(spaces: List<SpaceSummary>): List<SpaceSummary> =
    spaces.sortedWith(compareByDescending<SpaceSummary> { it.pinned }.thenByDescending { it.updatedAt })
