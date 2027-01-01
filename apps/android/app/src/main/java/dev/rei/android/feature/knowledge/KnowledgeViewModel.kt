package dev.rei.android.feature.knowledge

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
import dev.rei.android.data.KnowledgeHit
import dev.rei.android.data.KnowledgeNode
import dev.rei.android.data.ReiApi
import dev.rei.android.data.SessionRepository
import dev.rei.android.data.WorkspaceRepository
import dev.rei.android.data.knowledgePage
import dev.rei.android.data.knowledgeTags
import dev.rei.android.data.knowledgeTrash
import dev.rei.android.data.knowledgeTree
import dev.rei.android.data.restoreKnowledgePage
import dev.rei.android.data.searchKnowledge
import dev.rei.android.data.suspendRunCatching
import dev.rei.android.data.offline.OfflineStore
import dev.rei.android.di.AppContainer
import dev.rei.android.ui.UiText
import dev.rei.android.ui.asUiText
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.FlowPreview
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.debounce
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext

enum class KnowledgeTab(@StringRes val labelRes: Int) {
    All(R.string.knowledge_tab_all),
    Favorites(R.string.workspace_tab_favorites),
    Trash(R.string.workspace_tab_trash),
}

/** One visible line of the page list: a node at [depth], open or closed. */
@Immutable
data class KnowledgeRow(val node: KnowledgeNode, val depth: Int, val expanded: Boolean)

@Immutable
data class KnowledgeUiState(
    val searchText: String = "",
    val tab: KnowledgeTab = KnowledgeTab.All,
    val selectedTags: List<String> = emptyList(),
    val allTags: List<String> = emptyList(),
    val tree: List<KnowledgeNode> = emptyList(),
    val trash: List<KnowledgeNode> = emptyList(),
    val hits: List<KnowledgeHit> = emptyList(),
    val expanded: Set<String> = emptySet(),
    /** Tags by page id, filled lazily for the rows that scroll into view (the tree carries none). */
    val tags: Map<String, List<String>> = emptyMap(),
    /** Goes up with every load, so the rows on screen look at their tags again. */
    val loads: Int = 0,
    val loaded: Boolean = false,
    val refreshing: Boolean = false,
    val loadFailed: Boolean = false,
    val error: UiText? = null,
) {
    /** Words or tags are set: the list shows search results instead of the tree. */
    val searching get() = searchText.isNotBlank() || selectedTags.isNotEmpty()
    val rows: List<KnowledgeRow> by lazy(LazyThreadSafetyMode.NONE) { knowledgeRows(tab, tree, trash, expanded) }
}

/**
 * The visible page rows. All pages: roots first, children under an open parent, depth first. Favorites: pinned pages as a
 * flat list. Trash: trashed pages as a flat list. A node whose parent isn't in the list counts as a root.
 */
fun knowledgeRows(tab: KnowledgeTab, tree: List<KnowledgeNode>, trash: List<KnowledgeNode>, expanded: Set<String>): List<KnowledgeRow> = when (tab) {
    KnowledgeTab.Trash -> trash.map { KnowledgeRow(it, 0, false) }
    KnowledgeTab.Favorites -> tree.filter { it.pinned }.map { KnowledgeRow(it, 0, false) }
    KnowledgeTab.All -> {
        val ids = tree.mapTo(HashSet()) { it.id }
        val children = tree.filter { it.parentId != null && it.parentId in ids }.groupBy { it.parentId }
        buildList {
            fun walk(node: KnowledgeNode, depth: Int) {
                val open = node.id in expanded && children[node.id].orEmpty().isNotEmpty()
                add(KnowledgeRow(node, depth, open))
                if (open) children[node.id].orEmpty().forEach { walk(it, depth + 1) }
            }
            tree.filter { it.parentId == null || it.parentId !in ids }.forEach { walk(it, 0) }
        }
    }
}

private const val KeyText = "knowledge_text"
private const val KeyTab = "knowledge_tab"
private const val KeyTags = "knowledge_tags"
private const val KeyExpanded = "knowledge_expanded"

/** The page list: tree, favorites, trash, search and tag filter, with quiet refresh after a change elsewhere. */
@OptIn(FlowPreview::class)
class KnowledgeViewModel(
    private val session: SessionRepository,
    private val workspace: WorkspaceRepository,
    private val savedStateHandle: SavedStateHandle,
    private val offlineStore: OfflineStore? = null,
) : ViewModel() {
    private val initialText = savedStateHandle.get<String>(KeyText).orEmpty()
    private val initialTab = savedStateHandle.get<String>(KeyTab)?.let { name -> KnowledgeTab.entries.firstOrNull { it.name == name } } ?: KnowledgeTab.All
    private val initialTags = savedStateHandle.get<ArrayList<String>>(KeyTags)?.toList().orEmpty()
    private val initialExpanded = savedStateHandle.get<ArrayList<String>>(KeyExpanded)?.toSet().orEmpty()

    private val mutable = MutableStateFlow(
        KnowledgeUiState(
            searchText = initialText,
            tab = initialTab,
            selectedTags = initialTags,
            expanded = initialExpanded,
        ),
    )
    val state: StateFlow<KnowledgeUiState> = mutable.asStateFlow()
    private val text = MutableStateFlow(initialText)
    private val facets = MutableStateFlow(Pair(initialTab, initialTags))
    private var load: Job? = null
    private var api: ReiApi? = null
    /** Counts reloads. Only the newest one may change what is shown: an older answer can arrive later. */
    private var turn = 0
    private val pending = HashSet<String>()
    /** The page's change time its shown tags belong to, by page id. */
    private val tagStamps = HashMap<String, Long>()
    private val gate = Semaphore(3)

    init {
        viewModelScope.launch {
            combine(session.api, text.debounce(250).distinctUntilChanged(), facets) { api, text, facets ->
                Triple(api, text, facets)
            }.collectLatest { (api, text, facets) ->
                this@KnowledgeViewModel.api = api
                load?.cancel()
                if (api != null) reload(api, text, facets.first, facets.second, refreshing = false)
            }
        }
        viewModelScope.launch { workspace.pagesChanged.collect { refresh(quiet = true) } }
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

    fun setTab(tab: KnowledgeTab) {
        savedStateHandle[KeyTab] = tab.name
        mutable.update { it.copy(tab = tab) }
        facets.update { it.copy(first = tab) }
    }

    fun toggleTag(tag: String) {
        val next = mutable.value.selectedTags.let { if (tag in it) it - tag else it + tag }
        savedStateHandle[KeyTags] = ArrayList(next)
        mutable.update { it.copy(selectedTags = next) }
        facets.update { it.copy(second = next) }
    }

    fun clearFilters() {
        savedStateHandle[KeyTab] = KnowledgeTab.All.name
        savedStateHandle[KeyTags] = arrayListOf<String>()
        mutable.update { it.copy(tab = KnowledgeTab.All, selectedTags = emptyList()) }
        facets.value = KnowledgeTab.All to emptyList()
        setText("")
    }

    fun toggleExpanded(id: String) {
        val next = mutable.value.expanded.let { if (id in it) it - id else it + id }
        savedStateHandle[KeyExpanded] = ArrayList(next)
        mutable.update { it.copy(expanded = next) }
    }

    fun refresh(quiet: Boolean = false) {
        val api = api ?: return
        val (tab, tags) = facets.value
        load?.cancel()
        load = viewModelScope.launch { reload(api, text.value, tab, tags, refreshing = !quiet) }
    }

    fun retry() = refresh()

    private suspend fun reload(api: ReiApi, text: String, tab: KnowledgeTab, tags: List<String>, refreshing: Boolean) {
        val mine = ++turn
        fun show(change: (KnowledgeUiState) -> KnowledgeUiState) {
            if (mine == turn) mutable.update(change)
        }
        show { it.copy(refreshing = refreshing, error = null, loadFailed = false) }
        val searching = text.isNotBlank() || tags.isNotEmpty()
        if (session.state.value.offline) {
            when {
                searching -> {
                    val hits = withContext(Dispatchers.IO) {
                        offlineStore?.searchCachedKnowledge(text.trim(), tags).orEmpty()
                    }
                    show {
                        it.copy(hits = hits, loaded = true, refreshing = false, loadFailed = false, error = null)
                    }
                }
                tab == KnowledgeTab.Trash -> {
                    show {
                        it.copy(
                            trash = emptyList(),
                            loaded = true,
                            refreshing = false,
                            loadFailed = true,
                            error = UiText.Resource(R.string.offline_unavailable_trash),
                        )
                    }
                }
                else -> {
                    val cached = loadCachedTreeAndTags()
                    show { old ->
                        val tree = cached?.first ?: old.tree
                        old.copy(
                            tree = tree,
                            loads = old.loads + 1,
                            allTags = cached?.second ?: old.allTags,
                            loaded = true,
                            refreshing = false,
                            loadFailed = false,
                            error = null,
                        )
                    }
                }
            }
            return
        }
        try {
            when {
                searching -> {
                    val hits = api.searchKnowledge(text.trim(), tags)
                    show { it.copy(hits = hits, loaded = true, refreshing = false) }
                }
                tab == KnowledgeTab.Trash -> {
                    val trash = api.knowledgeTrash()
                    show { it.copy(trash = trash, loaded = true, refreshing = false) }
                }
                else -> {
                    val tree = api.knowledgeTree()
                    withContext(Dispatchers.IO) { offlineStore?.cacheKnowledgeTree(tree) }
                    show { it.copy(tree = tree, loaded = true, refreshing = false, loads = it.loads + 1) }
                }
            }
            if (mutable.value.allTags.isEmpty() || refreshing) {
                suspendRunCatching { api.knowledgeTags() }.onSuccess { all -> show { it.copy(allTags = all) } }
            }
        } catch (failure: CancellationException) {
            throw failure
        } catch (failure: Exception) {
            if (searching) {
                val hits = withContext(Dispatchers.IO) {
                    offlineStore?.searchCachedKnowledge(text.trim(), tags).orEmpty()
                }
                if (hits.isNotEmpty()) {
                    show { it.copy(hits = hits, loaded = true, refreshing = false, loadFailed = false, error = null) }
                    return
                }
            }
            val cached = loadCachedTreeAndTags()
            show { old ->
                val tree = if (old.tree.isEmpty()) cached?.first.orEmpty() else old.tree
                old.copy(
                    tree = tree,
                    allTags = if (old.allTags.isEmpty()) cached?.second.orEmpty() else old.allTags,
                    loaded = true,
                    refreshing = false,
                    loadFailed = tree.isEmpty() && old.trash.isEmpty() && old.hits.isEmpty(),
                    error = if (tree.isNotEmpty()) null else failure.asUiText(UiText.Resource(R.string.knowledge_err_load)),
                )
            }
        }
    }

    private suspend fun loadCachedTreeAndTags(): Pair<List<KnowledgeNode>, List<String>>? =
        withContext(Dispatchers.IO) {
            offlineStore?.let { store ->
                val nodes = store.knowledgeTree()
                val counts = nodes.groupingBy { it.parentId }.eachCount()
                nodes.map { node ->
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
                } to store.knowledgeTags()
            }
        }

    /**
     * Brings a shown row's tags up to date: from the page kept on the phone when that is the version in the list or holds your
     * unsent edit, otherwise from the server, once for each version. Offline, the kept page is all there is.
     */
    fun ensureTags(node: KnowledgeNode) {
        val id = node.id
        if (!pending.add(id)) return
        fun show(tags: List<String>) {
            tagStamps[id] = node.updatedAt
            mutable.update { if (it.tags[id] == tags) it else it.copy(tags = it.tags + (id to tags)) }
        }
        viewModelScope.launch {
            try {
                val offline = session.state.value.offline
                val kept = withContext(Dispatchers.IO) { offlineStore?.knowledgeBody(id) }
                if (kept != null && (kept.localDirty || offline || kept.nodeUpdatedAt >= node.updatedAt)) {
                    show(kept.tags)
                    return@launch
                }
                if (offline || tagStamps[id] == node.updatedAt) return@launch
                val activeApi = api ?: return@launch
                show(gate.withPermit { activeApi.knowledgePage(id).tags })
            } catch (failure: CancellationException) {
                throw failure
            } catch (_: Exception) {
                // No tags shown for this row; scrolling back retries.
            } finally {
                pending.remove(id)
            }
        }
    }

    fun restore(node: KnowledgeNode) {
        val api = api ?: return
        viewModelScope.launch {
            try {
                api.restoreKnowledgePage(node.id)
                mutable.update { it.copy(trash = it.trash.filterNot { page -> page.id == node.id }) }
                workspace.notifyPagesChanged()
                workspace.showNotice(UiText.Resource(R.string.knowledge_notice_restored, node.title))
            } catch (failure: CancellationException) {
                throw failure
            } catch (failure: Exception) {
                workspace.showNotice(failure.asUiText(UiText.Resource(R.string.knowledge_err_restore)))
            }
        }
    }

    fun dismissError() = mutable.update { it.copy(error = null) }

    companion object {
        fun factory(container: AppContainer): ViewModelProvider.Factory = viewModelFactory {
            initializer {
                KnowledgeViewModel(
                    session = container.sessionRepository,
                    workspace = container.workspaceRepository,
                    savedStateHandle = createSavedStateHandle(),
                    offlineStore = container.offlineStore,
                )
            }
        }
    }
}
