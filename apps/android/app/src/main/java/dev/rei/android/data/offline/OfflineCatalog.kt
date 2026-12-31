package dev.rei.android.data.offline

import android.content.Context
import dev.rei.android.data.ChatCatalogRepository
import dev.rei.android.data.GlobalEvent
import dev.rei.android.data.LibraryQuery
import dev.rei.android.data.ReiApi
import dev.rei.android.data.SessionRepository
import dev.rei.android.data.SpaceViewKind
import dev.rei.android.data.SpacesRepository
import dev.rei.android.data.WorkspaceRepository
import dev.rei.android.data.knowledgePage
import dev.rei.android.data.knowledgeTree
import dev.rei.android.data.listLibrary
import dev.rei.android.data.space
import dev.rei.android.data.spaceCanvasFrame
import dev.rei.android.di.AppDispatchers
import dev.rei.android.feature.share.DirectShareManager
import dev.rei.android.feature.spaces.canvasContentKey
import dev.rei.android.feature.spaces.newCanvasNonce
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext

/**
 * Fills the local cache from the server and republishes Direct Share shortcuts. Network refreshes are coalesced per
 * collection, and every read path falls back to the cache, so a stale cache still opens.
 */
class OfflineCatalog(
    private val context: Context,
    private val scope: CoroutineScope,
    private val store: OfflineStore,
    private val session: SessionRepository,
    private val workspace: WorkspaceRepository,
    private val dispatchers: AppDispatchers = AppDispatchers(),
    private val onLibraryRefreshed: (String?) -> Unit = {},
    private val clock: () -> Long = System::currentTimeMillis,
    private val chatCatalog: ChatCatalogRepository? = null,
    private val spaces: SpacesRepository? = null,
) {
    private val knowledgeGate = Mutex()
    private val libraryGate = Mutex()
    private val chatPrefetchGate = Mutex()
    private val spacePrefetchGate = Mutex()
    private val lastFolderSync = ConcurrentHashMap<String?, Long>()
    private val lastFolderFailure = ConcurrentHashMap<String, Long>()
    private var started = false

    fun start() {
        if (started) return
        started = true
        scope.launch(dispatchers.main) {
            session.api.collectLatest { api ->
                if (api != null) {
                    refreshCachedShortcuts()
                    if (!session.state.value.offline) {
                        refreshKnowledge()
                        refreshLibrary(null)
                    }
                }
            }
        }
        scope.launch(dispatchers.main) {
            session.changes.collectLatest { type ->
                if (type == "knowledge.changed" && !session.state.value.offline) refreshKnowledge()
            }
        }
        scope.launch(dispatchers.main) {
            session.globalEvents.collect { event ->
                if (event is GlobalEvent.Snapshot && !session.state.value.offline) {
                    scope.launch(dispatchers.io) { prefetchPriorityChats() }
                }
            }
        }
        spaces?.let { repo ->
            scope.launch(dispatchers.main) {
                repo.changes.collectLatest {
                    if (!session.state.value.offline) prefetchPinnedSpaces()
                }
            }
        }
        scope.launch(dispatchers.main) {
            workspace.pagesChanged.collectLatest {
                if (!session.state.value.offline) refreshKnowledge()
            }
        }
        scope.launch(dispatchers.main) {
            workspace.filesChanged.collectLatest {
                if (!session.state.value.offline) refreshLibrary(null)
            }
        }
        scope.launch(dispatchers.io) {
            store.changes.collectLatest { refreshCachedShortcuts() }
        }
    }

    /** Triggers background refreshes once connectivity to the server returns. */
    fun onReconnected() {
        scope.launch(dispatchers.io) {
            refreshKnowledge()
            refreshLibrary(null)
            prefetchPriorityChats()
            prefetchPinnedSpaces()
        }
    }

    fun isStale(folderId: String?): Boolean =
        clock() - (lastFolderSync[folderId ?: ""] ?: 0L) > StaleAfterMs

    /**
     * Starts a refresh of a folder not listed lately, and says whether one is on its way. A folder that just failed
     * waits a little: its watchers ask again as soon as they hear the refresh ended.
     */
    fun refreshIfStale(folderId: String?): Boolean {
        if (!isStale(folderId) || clock() - (lastFolderFailure[folderId ?: ""] ?: 0L) < RetryAfterMs) return false
        if (session.currentApi == null) return false
        refreshInBackground(folderId)
        return true
    }

    fun refreshInBackground(folderId: String? = null) {
        val api = session.currentApi ?: return
        scope.launch(dispatchers.io) { refreshLibrary(folderId, api) }
    }

    fun refreshKnowledgeInBackground() {
        scope.launch(dispatchers.io) { refreshKnowledge() }
    }

    suspend fun ensureKnowledge() {
        if (store.knowledgeTree().isEmpty()) refreshKnowledge()
    }

    suspend fun refreshKnowledge() {
        val api = session.currentApi ?: return
        if (session.state.value.offline) return
        knowledgeGate.withLock {
            try {
                val tree = withContext(dispatchers.io) { api.knowledgeTree() }
                if (session.currentApi !== api) return@withLock
                withContext(dispatchers.io) { store.cacheKnowledgeTree(tree) }
                refreshCachedShortcuts()
                prefetchKnowledgeBodies(api)
            } catch (failure: CancellationException) {
                throw failure
            } catch (_: Exception) {
                // Keep the cache. The next stream notice or foreground visit tries again.
            }
        }
    }

    private suspend fun prefetchKnowledgeBodies(api: ReiApi) {
        val ids = withContext(dispatchers.io) { store.knowledgePageIdsNeedingBody(limit = MaxPrefetchedPages) }
        if (ids.isEmpty()) return
        val gate = Semaphore(2)
        val failed = AtomicBoolean(false)
        coroutineScope {
            for (id in ids) {
                launch(dispatchers.io) {
                    gate.withPermit {
                        if (failed.get() || session.currentApi !== api || session.state.value.offline) return@withPermit
                        try {
                            val page = api.knowledgePage(id)
                            if (session.currentApi !== api) return@withPermit
                            store.cacheKnowledgePage(page)
                        } catch (failure: CancellationException) {
                            throw failure
                        } catch (_: Exception) {
                            failed.set(true)
                        }
                    }
                }
            }
        }
    }

    suspend fun prefetchPriorityChats() {
        val api = session.currentApi ?: return
        val catalog = chatCatalog ?: return
        if (session.state.value.offline) return
        chatPrefetchGate.withLock {
            val state = catalog.state.value
            val byId = state.sessions.associateBy { it.id }
            val priorityIds = LinkedHashSet<String>()
            state.agents.forEach { agent ->
                if (agent.homeSessionId.isNotBlank() && priorityIds.size < MaxPrefetchedChats) {
                    priorityIds += agent.homeSessionId
                }
            }
            state.sessions.filter { it.pinned }.sortedByDescending { it.updatedAt }.forEach { session ->
                if (priorityIds.size < MaxPrefetchedChats) priorityIds += session.id
            }
            state.sessions.sortedByDescending { it.updatedAt }.take(3).forEach { session ->
                if (priorityIds.size < MaxPrefetchedChats) priorityIds += session.id
            }
            for (id in priorityIds) {
                if (session.currentApi !== api || session.state.value.offline) return@withLock
                val updatedAt = byId[id]?.updatedAt ?: 0L
                val cachedAt = withContext(dispatchers.io) { store.cachedChatTranscriptTimestamp(id) }
                if (cachedAt != null && (updatedAt == 0L || cachedAt >= updatedAt)) continue
                try {
                    val detail = withContext(dispatchers.io) { api.session(id) }
                    if (session.currentApi !== api) return@withLock
                    withContext(dispatchers.io) { store.cacheChatTranscript(id, detail.before, detail.messages) }
                } catch (failure: CancellationException) {
                    throw failure
                } catch (_: Exception) {
                    return@withLock
                }
            }
        }
    }

    suspend fun prefetchPinnedSpaces() {
        val api = session.currentApi ?: return
        val repo = spaces ?: return
        if (session.state.value.offline) return
        spacePrefetchGate.withLock {
            val pinned = repo.state.value.spaces
                .filter { it.pinned && it.trashedAt == null }
                .take(MaxPrefetchedSpaces)
            for (summary in pinned) {
                if (session.currentApi !== api || session.state.value.offline) return@withLock
                val cached = withContext(dispatchers.io) { store.cachedSpaceDetail(summary.id) }
                val detail = if (cached != null && cached.space.revision >= summary.revision) {
                    cached
                } else {
                    try {
                        val fetched = withContext(dispatchers.io) { api.space(summary.id) }
                        if (session.currentApi !== api) return@withLock
                        withContext(dispatchers.io) { store.cacheSpaceDetail(fetched) }
                        fetched
                    } catch (failure: CancellationException) {
                        throw failure
                    } catch (_: Exception) {
                        return@withLock
                    }
                }
                if (detail.space.viewKind == SpaceViewKind.Canvas) {
                    val contentKey = canvasContentKey(detail.canvasHtml, detail.space.canvasAllowCdn, detail.space.status)
                    val cachedFrame = withContext(dispatchers.io) {
                        store.cachedSpaceCanvasFrame(detail.space.id, contentKey)
                    }
                    if (cachedFrame == null) {
                        try {
                            val nonce = newCanvasNonce()
                            val frame = withContext(dispatchers.io) {
                                api.spaceCanvasFrame(detail.space.id, nonce, contentKey, "light")
                            }
                            if (session.currentApi !== api) return@withLock
                            withContext(dispatchers.io) {
                                store.cacheSpaceCanvasFrame(detail.space.id, contentKey, nonce, frame.html, frame.csp)
                            }
                        } catch (failure: CancellationException) {
                            throw failure
                        } catch (_: Exception) {
                            // Keep cached Space detail; frame will be fetched when opened online.
                        }
                    }
                }
            }
        }
    }

    suspend fun refreshLibrary(folderId: String?) {
        val api = session.currentApi ?: return
        refreshLibrary(folderId, api)
    }

    private suspend fun refreshLibrary(folderId: String?, api: ReiApi) {
        libraryGate.withLock {
            try {
                val query = LibraryQuery(folderId = folderId)
                var folders: List<dev.rei.android.data.LibraryFolder> = emptyList()
                val files = mutableListOf<dev.rei.android.data.LibraryFile>()
                var cursor: String? = null
                var first = true
                do {
                    val page = withContext(dispatchers.io) { api.listLibrary(query, cursor) }
                    if (session.currentApi !== api) return@withLock
                    if (first) {
                        folders = page.folders
                        first = false
                    }
                    files += page.files
                    cursor = page.nextCursor
                } while (cursor != null && files.size < MaxCachedLibraryFiles)
                withContext(dispatchers.io) { store.cacheLibrary(folders, files, folderId) }
                lastFolderSync[folderId ?: ""] = clock()
                refreshCachedShortcuts()
                onLibraryRefreshed(folderId)
            } catch (failure: CancellationException) {
                throw failure
            } catch (_: Exception) {
                // Keep the cache, and let whoever shows this folder as loading know that it ended.
                lastFolderFailure[folderId ?: ""] = clock()
                onLibraryRefreshed(folderId)
            }
        }
    }

    fun refreshCachedShortcuts() {
        if (session.currentApi == null) {
            scope.launch(dispatchers.io) { DirectShareManager.clear(context) }
            return
        }
        scope.launch(dispatchers.io) {
            if (session.currentApi != null) runCatching { DirectShareManager.refresh(context, store) }
        }
    }

    companion object {
        const val StaleAfterMs = 60_000L
        const val RetryAfterMs = 15_000L
        private const val MaxCachedLibraryFiles = 10_000
        private const val MaxPrefetchedPages = 100
        private const val MaxPrefetchedChats = 8
        private const val MaxPrefetchedSpaces = 10
    }
}
