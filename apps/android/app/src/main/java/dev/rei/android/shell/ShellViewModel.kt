package dev.rei.android.shell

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
import dev.rei.android.data.ChatCatalogState
import dev.rei.android.data.HistoryHit
import dev.rei.android.data.SessionRepository
import dev.rei.android.data.SessionState
import dev.rei.android.data.SpaceSummary
import dev.rei.android.data.SpacesRepository
import dev.rei.android.data.offline.OfflineReadCache
import dev.rei.android.data.pinnedSpacesAt
import dev.rei.android.data.searchHistory
import dev.rei.android.di.AppContainer
import dev.rei.android.feature.activity.ActivityFeed
import dev.rei.android.feature.activity.ActivityStore
import dev.rei.android.ui.UiText
import dev.rei.android.ui.theme.ThemePreference
import dev.rei.android.ui.theme.ThemePreferenceStore
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/** What the drawer shows. Built from the signed-in session's live catalog (the global stream). */
@Immutable
data class DrawerUiState(
    val agents: List<ChatAgent> = emptyList(),
    val selectedAgentId: String? = null,
    val openSessionId: String? = null,
    val groups: List<ChatGroup> = emptyList(),
    /** Everything in Background Activity's "Needs you" (approvals, takeovers, failures): the badge. */
    val attentionCount: Int = 0,
    /** Sessions with an approval or takeover waiting. */
    val attentionSessionIds: Set<String> = emptySet(),
    val loaded: Boolean = false,
    val hasMore: Boolean = false,
    val loading: Boolean = false,
    val showTriggers: Boolean = false,
    val serverUrl: String = "",
    /** Active pinned Spaces whose pin schedule (if any) is active now, in server order. */
    val pinnedSpaces: List<SpaceSummary> = emptyList(),
    /** The Space open in the detail view, highlighted in Pinned Spaces when it is pinned. */
    val openSpaceId: String? = null,
)

@Immutable
data class SearchUiState(
    val query: String = "",
    val hits: List<HistoryHit> = emptyList(),
    val status: UiText? = null,
)

private const val SearchQueryKey = "history_search_query"

/**
 * The shell's state: the drawer's agents, chats and attention counts, the chat filter, history search and the theme
 * choice. Reads the signed-in session and catalog from repositories directly, keeping search state in [savedStateHandle]
 * across rotation and process death.
 */
class ShellViewModel(
    private val session: SessionRepository,
    private val catalog: ChatCatalogRepository,
    private val themeStore: ThemePreferenceStore,
    private val savedStateHandle: SavedStateHandle,
    spaces: SpacesRepository? = null,
    private val offlineStore: OfflineReadCache? = null,
    private val onActivityUpdated: ((ActivityFeed, Map<String, String>) -> Unit)? = null,
) : ViewModel() {
    private val showTriggers = MutableStateFlow(false)
    private val openSpace = MutableStateFlow<String?>(null)
    private val initialQuery = savedStateHandle.get<String>(SearchQueryKey).orEmpty()
    private val searchState = MutableStateFlow(SearchUiState(query = initialQuery))
    private var searchJob: Job? = null

    val themePreference: StateFlow<ThemePreference> = themeStore.preference
    val search: StateFlow<SearchUiState> = combine(searchState, catalog.state) { search, catalog ->
        search.copy(hits = search.hits.filterNot { it.sessionId in catalog.removedSessionIds })
    }.stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), searchState.value)

    /** Background Activity's data: here so the drawer badge counts everything in "Needs you" before the page is opened. */
    val activity = ActivityStore(viewModelScope, session, catalog, onFeedUpdated = onActivityUpdated)

    /**
     * Minute ticks while any pinned Space has a pin schedule, so scheduled pins enter and leave the drawer at their
     * window boundaries without waiting for a server event. Without schedules the clock only emits once.
     */
    @OptIn(ExperimentalCoroutinesApi::class)
    private val pinClock: Flow<Long> = spaces?.state
        ?.map { state -> state.spaces.any { it.pinned && !it.pinScheduleJson.isNullOrBlank() } }
        ?.distinctUntilChanged()
        ?.flatMapLatest { scheduled ->
            if (scheduled) {
                flow {
                    while (true) {
                        emit(System.currentTimeMillis())
                        delay(60_000L)
                    }
                }
            } else {
                flowOf(System.currentTimeMillis())
            }
        }
        ?: flowOf(System.currentTimeMillis())

    private val pinnedSpaces: Flow<List<SpaceSummary>> = spaces?.let { repository ->
        combine(repository.state, pinClock) { state, nowMs -> pinnedSpacesAt(state.spaces, nowMs) }
    } ?: flowOf(emptyList())

    private val pinnedSpacesAndOpen: Flow<Pair<List<SpaceSummary>, String?>> =
        combine(pinnedSpaces, openSpace) { pinned, openId -> pinned to openId }

    val drawer: StateFlow<DrawerUiState> = combine(
        session.state,
        catalog.state,
        showTriggers,
        activity.state,
        pinnedSpacesAndOpen,
    ) { sessionState, catalogState, triggers, work, pinnedAndOpen ->
        toDrawer(sessionState, catalogState, triggers, work.feed.needsCount, pinnedAndOpen.first, pinnedAndOpen.second)
    }.stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), DrawerUiState())

    init {
        if (initialQuery.isNotBlank()) {
            setQuery(initialQuery)
        }
    }

    fun setThemePreference(value: ThemePreference) = themeStore.set(value)

    fun setShowTriggers(show: Boolean) { showTriggers.value = show }

    /** Tracks the Space currently open in the detail view so the drawer can highlight its Pinned Spaces row. */
    fun setOpenSpaceId(spaceId: String?) { openSpace.value = spaceId }

    // Chats: the drawer acts on the signed-in catalog through the catalog repository.
    fun newChat(agentId: String? = null) = catalog.newChat(agentId)
    fun openChat(id: String) = catalog.openChat(id)
    fun selectAgent(agent: ChatAgent) = catalog.selectAgent(agent)
    fun refreshChats() = catalog.refreshChats()
    fun loadMoreChats() = catalog.loadChats()
    fun renameChat(id: String, title: String) = catalog.renameChat(id, title)
    fun pinChat(id: String, pinned: Boolean) = catalog.pinChat(id, pinned)
    fun deleteChat(id: String) = catalog.deleteChat(id, deleteForks = false)

    // History search.
    fun setQuery(query: String) {
        savedStateHandle[SearchQueryKey] = query
        searchState.update { it.copy(query = query, hits = if (query.isBlank()) emptyList() else it.hits) }
        searchJob?.cancel()
        if (query.isBlank()) { searchState.update { it.copy(status = null) }; return }
        val api = session.currentApi ?: return
        val selectedAgentId = catalog.state.value.selectedAgentId
        searchJob = viewModelScope.launch {
            searchState.update { it.copy(status = UiText.Resource(R.string.drawer_searching)) }
            delay(250)
            if (session.state.value.offline) {
                val hits = withContext(Dispatchers.IO) {
                    offlineStore?.searchCachedChats(query.trim(), selectedAgentId).orEmpty()
                }
                searchState.update {
                    it.copy(
                        hits = hits,
                        status = if (hits.isEmpty()) UiText.Resource(R.string.drawer_search_no_matches) else null,
                    )
                }
                return@launch
            }
            try {
                val hits = api.searchHistory(query.trim(), selectedAgentId)
                searchState.update {
                    it.copy(
                        hits = hits,
                        status = if (hits.isEmpty()) UiText.Resource(R.string.drawer_search_no_matches) else null,
                    )
                }
            } catch (failure: CancellationException) {
                throw failure
            } catch (failure: Exception) {
                val fallback = withContext(Dispatchers.IO) {
                    offlineStore?.searchCachedChats(query.trim(), selectedAgentId).orEmpty()
                }
                if (fallback.isNotEmpty()) {
                    searchState.update { it.copy(hits = fallback, status = null) }
                } else {
                    searchState.update {
                        it.copy(
                            hits = emptyList(),
                            status = failure.localizedMessage?.let(UiText::Literal)
                                ?: UiText.Resource(R.string.drawer_search_failed),
                        )
                    }
                }
            }
        }
    }

    fun clearSearch() {
        searchJob?.cancel()
        savedStateHandle[SearchQueryKey] = ""
        searchState.value = SearchUiState()
    }

    fun openHit(hit: HistoryHit) = catalog.openHistoryHit(hit)

    private fun toDrawer(
        sessionState: SessionState,
        catalogState: ChatCatalogState,
        triggers: Boolean,
        needsCount: Int,
        pinnedSpaces: List<SpaceSummary>,
        openSpaceId: String?,
    ): DrawerUiState {
        val attention = catalogState.waitingApprovals.map { it.sessionId }.toSet() + catalogState.takeoverSessionIds
        return DrawerUiState(
            agents = catalogState.agents,
            selectedAgentId = catalogState.selectedAgentId,
            openSessionId = catalogState.sessionId,
            groups = groupChats(
                catalogState.sessions,
                catalogState.agents,
                catalogState.selectedAgentId,
                catalogState.sessionId,
                triggers,
            ),
            attentionCount = needsCount,
            attentionSessionIds = attention,
            loaded = catalogState.historyLoaded,
            hasMore = catalogState.nextCursor != null,
            loading = sessionState.working || catalogState.loading,
            showTriggers = triggers,
            serverUrl = sessionState.serverUrl,
            pinnedSpaces = pinnedSpaces,
            openSpaceId = openSpaceId,
        )
    }

    companion object {
        /** One shell view model per activity, over [container]'s repositories and SavedStateHandle. */
        fun factory(container: AppContainer): ViewModelProvider.Factory = viewModelFactory {
            initializer {
                ShellViewModel(
                    session = container.sessionRepository,
                    catalog = container.chatCatalogRepository,
                    themeStore = container.themePreferenceStore,
                    savedStateHandle = createSavedStateHandle(),
                    spaces = container.spacesRepository,
                    offlineStore = container.offlineStore,
                    onActivityUpdated = { feed, agentNames ->
                        val app = container.appContext
                        val snapshot = dev.rei.android.feature.widgets.buildActivityWidgetSnapshot(
                            feed = feed,
                            agentNames = agentNames,
                            resolveText = { it.asString(app) },
                            nowMs = System.currentTimeMillis(),
                        )
                        dev.rei.android.feature.widgets.WidgetStore.saveActivitySnapshot(app, snapshot)
                        dev.rei.android.feature.widgets.WidgetUpdater.refreshActivityAsync(app)
                    },
                )
            }
        }
    }
}
