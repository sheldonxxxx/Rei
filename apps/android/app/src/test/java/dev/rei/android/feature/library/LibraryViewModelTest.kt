package dev.rei.android.feature.library

import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.viewModelScope
import dev.rei.android.data.CredentialsGateway
import dev.rei.android.data.LibrarySort
import dev.rei.android.data.LibraryTab
import dev.rei.android.data.SavedConnection
import dev.rei.android.data.SessionRepository
import dev.rei.android.data.WorkspaceRepository
import dev.rei.android.di.AppDispatchers
import java.util.concurrent.Executors
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withContext
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class LibraryViewModelTest {
    private val mainThread = Executors.newSingleThreadExecutor().asCoroutineDispatcher()
    private val dispatchers = AppDispatchers(io = Dispatchers.IO, default = Dispatchers.Default, main = mainThread)
    private val models = mutableListOf<LibraryViewModel>()

    @Before
    fun setUp() {
        Dispatchers.setMain(mainThread)
    }

    @After
    fun tearDown() {
        models.forEach { it.viewModelScope.cancel() }
        models.clear()
        Dispatchers.resetMain()
        mainThread.close()
    }

    private fun model(session: SessionRepository, workspace: WorkspaceRepository, savedState: SavedStateHandle) =
        LibraryViewModel(session, workspace, savedState, dispatchers).also { models += it }

    private class FakeCredentials(@Volatile var saved: SavedConnection?) : CredentialsGateway {
        override fun load() = saved
        override fun save(serverUrl: String, token: String?) { saved = SavedConnection(serverUrl, token) }
        override fun clear() { saved = null }
    }

    @Test
    fun loadsFilesPersistsFiltersInSavedStateAndRefreshesOnWorkspaceSignal() = runBlocking {
        val fetchCount = AtomicInteger(0)
        val fileName = AtomicReference("notes.md")
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    val path = request.requestUrl?.encodedPath
                    return when (path) {
                        "/api/health" -> MockResponse().setBody("""{"ok":true,"protocolVersion":3,"minClientProtocol":3}""")
                        "/api/auth/state" -> MockResponse().setBody("""{"setupRequired":false,"signedIn":true,"totpEnabled":false}""")
                        "/api/files" -> {
                            fetchCount.incrementAndGet()
                            MockResponse().setBody(
                                """{"files":[{"id":"f1","name":"${fileName.get()}","origin":"upload","createdAt":1,"updatedAt":2,"favorite":false,
                                    "current":{"fileId":"f1","versionId":"v1","number":1,"name":"${fileName.get()}","mediaType":"text/markdown","size":42,"createdAt":1}}],"nextCursor":null}""",
                            )
                        }
                        else -> MockResponse().setResponseCode(404)
                    }
                }
            }
            val url = server.url("/").toString().removeSuffix("/")
            val scope = CoroutineScope(SupervisorJob() + mainThread)
            val session = SessionRepository(scope, FakeCredentials(SavedConnection(url, "tok")), dispatchers, autoRestore = false)
            val workspace = WorkspaceRepository(scope, { session.currentApi })
            val savedState = SavedStateHandle()

            session.restore()
            withTimeout(5_000) { session.state.first { it.signedIn } }

            val vm = model(session, workspace, savedState)
            val loaded = withTimeout(5_000) { vm.state.first { it.loaded } }
            assertEquals(1, loaded.files.size)
            assertEquals("notes.md", loaded.files.single().name)
            val initialFetches = fetchCount.get()

            vm.setTab(LibraryTab.Favorites)
            vm.setSort(LibrarySort.Name)
            withTimeout(5_000) { vm.state.first { it.query.tab == LibraryTab.Favorites && it.query.sort == LibrarySort.Name && !it.refreshing } }
            withTimeout(5_000) {
                while (fetchCount.get() <= initialFetches) kotlinx.coroutines.delay(10)
            }

            // Recreating the ViewModel with the same SavedStateHandle preserves tab and sort.
            val restoredVm = model(session, workspace, savedState)
            assertEquals(LibraryTab.Favorites, restoredVm.state.value.query.tab)
            assertEquals(LibrarySort.Name, restoredVm.state.value.query.sort)

            // Let its own first load land, so only the signal can bring in what changes next.
            val restored = withTimeout(5_000) { restoredVm.state.first { it.loaded } }
            assertEquals("notes.md", restored.files.single().name)

            fileName.set("renamed.md")
            val beforeSignal = fetchCount.get()
            workspace.notifyFilesChanged()
            withTimeout(5_000) { restoredVm.state.first { it.files.singleOrNull()?.name == "renamed.md" } }
            assertTrue(fetchCount.get() > beforeSignal)
            scope.cancel()
        }
    }

    @Test
    fun aPartialMoveKeepsOnlyFailedFilesSelectedForRetry() = runBlocking {
        val moves = ConcurrentLinkedQueue<Pair<String, String>>()
        val attempts = AtomicInteger()
        fun file(id: String) = """{"id":"$id","name":"$id.txt","origin":"upload","createdAt":1,"updatedAt":2,
            "current":{"fileId":"$id","versionId":"v$id","number":1,"name":"$id.txt","mediaType":"text/plain","size":4,"createdAt":1}}"""
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse = when (val path = request.requestUrl?.encodedPath) {
                    "/api/health" -> MockResponse().setBody("""{"ok":true,"protocolVersion":3,"minClientProtocol":3}""")
                    "/api/auth/state" -> MockResponse().setBody("""{"setupRequired":false,"signedIn":true,"totpEnabled":false}""")
                    "/api/files" -> MockResponse().setBody(
                        """{"files":[${file("one")},${file("two")}],"nextCursor":null,
                            "folders":[{"id":"root","name":"Trips","parentId":null},{"id":"camp","name":"Camp","parentId":"root"}]}""",
                    )
                    "/api/files/one", "/api/files/two" -> {
                        moves += path to request.body.readUtf8()
                        if (path.endsWith("/two") && attempts.incrementAndGet() == 1) MockResponse().setResponseCode(409)
                            .setBody("""{"error":{"code":"fixture_conflict","message":"Try the second file again"}}""")
                        else MockResponse().setBody("""{"file":{}}""")
                    }
                    else -> MockResponse().setResponseCode(404)
                }
            }
            val url = server.url("/").toString().removeSuffix("/")
            val scope = CoroutineScope(SupervisorJob() + mainThread)
            try {
                val session = SessionRepository(scope, FakeCredentials(SavedConnection(url, "tok")), dispatchers, autoRestore = false)
                val workspace = WorkspaceRepository(scope, { session.currentApi })
                session.restore()
                withTimeout(5_000) { session.state.first { it.signedIn } }

                val savedState = SavedStateHandle()
                val vm = model(session, workspace, savedState)
                withTimeout(5_000) { vm.state.first { it.loaded } }
                withContext(mainThread) { vm.openFolder("root"); vm.setListView(true) }
                val inFolder = withTimeout(5_000) { vm.state.first { it.loaded && it.query.folderId == "root" } }
                assertEquals(listOf("Trips", "Camp"), inFolder.folders.associateBy { it.id }.folderPath("camp").map { it.name })
                assertTrue(inFolder.listView)
                assertTrue(vm.state.value.query.toParameters()["folder"] == "root")
                withContext(mainThread) {
                    vm.startSelection(inFolder.files.first())
                    vm.toggleSelection(inFolder.files.last())
                    vm.applySelection(LibraryAction.Move, "camp")
                }
                val partial = withTimeout(5_000) { vm.state.first { it.batchResult?.failed == 1 } }
                assertEquals(1, partial.batchResult?.succeeded)
                assertEquals(listOf("two"), partial.selected.map { it.id })

                withContext(mainThread) { vm.applySelection(LibraryAction.Move, "camp") }
                val complete = withTimeout(5_000) { vm.state.first { it.batchResult?.failed == 0 } }
                assertTrue(complete.selected.isEmpty())
                assertEquals(listOf("/api/files/one", "/api/files/two", "/api/files/two"), moves.map { it.first })
                assertEquals(setOf("""{"folderId":"camp"}"""), moves.map { it.second }.toSet())
            } finally {
                scope.cancel()
            }
        }
    }

    @Test
    fun offlineServesCachedFilesAndFoldersWithoutNetwork() = runBlocking {
        val cache = dev.rei.android.data.offline.FakeOfflineReadCache()
        val folder = dev.rei.android.data.LibraryFolder("fld1", "Docs", null)
        val file = dev.rei.android.data.LibraryFile(
            id = "f1",
            name = "guide.pdf",
            origin = "upload",
            creator = "",
            createdAt = 1L,
            updatedAt = 2L,
            favorite = false,
            trashedAt = null,
            current = dev.rei.android.data.LibraryVersion("f1", "v1", 1, "guide.pdf", "application/pdf", 128L, 2L, ""),
            folderId = null,
        )
        cache.cacheLibrary(listOf(folder), listOf(file), folderId = null)
        val scope = CoroutineScope(SupervisorJob() + mainThread)
        try {
            val session = SessionRepository(
                scope,
                FakeCredentials(SavedConnection("http://127.0.0.1:1", "tok")),
                dispatchers,
                isNetworkAvailable = { false },
                autoRestore = false,
            )
            val workspace = WorkspaceRepository(scope, { session.currentApi })
            session.restore()
            withTimeout(5_000) { session.state.first { it.signedIn && it.offline } }
            val vm = LibraryViewModel(session, workspace, SavedStateHandle(), dispatchers, readCache = cache).also { models += it }
            val state = withTimeout(5_000) { vm.state.first { it.loaded } }
            assertEquals(listOf("guide.pdf"), state.files.map { it.name })
            assertEquals(listOf("Docs"), state.folders.map { it.name })
            assertTrue(state.error == null)
        } finally {
            scope.cancel()
        }
    }
}
