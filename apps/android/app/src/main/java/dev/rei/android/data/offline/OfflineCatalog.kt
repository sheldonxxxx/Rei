package dev.rei.android.data.offline

import android.content.Context
import dev.rei.android.data.LibraryQuery
import dev.rei.android.data.ReiApi
import dev.rei.android.data.SessionRepository
import dev.rei.android.data.WorkspaceRepository
import dev.rei.android.data.knowledgeTree
import dev.rei.android.data.listLibrary
import dev.rei.android.di.AppDispatchers
import dev.rei.android.feature.share.DirectShareManager
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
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
) {
    private val knowledgeGate = Mutex()
    private val libraryGate = Mutex()
    private val lastFolderSync = ConcurrentHashMap<String?, Long>()
    private var started = false

    fun start() {
        if (started) return
        started = true
        scope.launch(dispatchers.main) {
            session.api.collectLatest { api ->
                if (api != null) {
                    refreshCachedShortcuts()
                    refreshKnowledge()
                    refreshLibrary(null)
                }
            }
        }
        scope.launch(dispatchers.main) {
            session.changes.collectLatest { type ->
                if (type == "knowledge.changed") refreshKnowledge()
            }
        }
        scope.launch(dispatchers.main) {
            workspace.pagesChanged.collectLatest { refreshKnowledge() }
        }
        scope.launch(dispatchers.main) {
            workspace.filesChanged.collectLatest { refreshLibrary(null) }
        }
        scope.launch(dispatchers.io) {
            store.changes.collectLatest { refreshCachedShortcuts() }
        }
    }

    fun isStale(folderId: String?): Boolean =
        clock() - (lastFolderSync[folderId ?: ""] ?: 0L) > StaleAfterMs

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
        knowledgeGate.withLock {
            try {
                val tree = withContext(dispatchers.io) { api.knowledgeTree() }
                if (session.currentApi !== api) return@withLock
                withContext(dispatchers.io) { store.cacheKnowledgeTree(tree) }
                refreshCachedShortcuts()
            } catch (failure: CancellationException) {
                throw failure
            } catch (_: Exception) {
                // Keep the cache. The next stream notice or foreground visit tries again.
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
                // Keep the cache.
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
        private const val MaxCachedLibraryFiles = 10_000
    }
}
