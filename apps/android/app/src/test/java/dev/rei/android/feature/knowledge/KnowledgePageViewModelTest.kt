package dev.rei.android.feature.knowledge

import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.viewModelScope
import dev.rei.android.data.CredentialsGateway
import dev.rei.android.data.KnowledgePageData
import dev.rei.android.data.SavedConnection
import dev.rei.android.data.SessionRepository
import dev.rei.android.data.UndoAction
import dev.rei.android.data.WorkspaceNotice
import dev.rei.android.data.WorkspaceRepository
import dev.rei.android.di.AppDispatchers
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import kotlinx.coroutines.withTimeout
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
class KnowledgePageViewModelTest {
    private val mainThread = Executors.newSingleThreadExecutor().asCoroutineDispatcher()
    private val dispatchers = AppDispatchers(io = Dispatchers.IO, default = Dispatchers.Default, main = mainThread)
    private val models = mutableListOf<KnowledgePageViewModel>()
    private val scopes = mutableListOf<CoroutineScope>()

    @Before
    fun setUp() {
        Dispatchers.setMain(mainThread)
    }

    @After
    fun tearDown() {
        models.forEach { it.viewModelScope.cancel() }
        models.clear()
        scopes.forEach { it.cancel() }
        scopes.clear()
        Dispatchers.resetMain()
        mainThread.close()
    }

    private fun model(initialTarget: String, session: SessionRepository, workspace: WorkspaceRepository, savedState: SavedStateHandle) =
        KnowledgePageViewModel(initialTarget, session, workspace, savedState).also { models += it }

    private class FakeCredentials(@Volatile var saved: SavedConnection?) : CredentialsGateway {
        override fun load() = saved
        override fun save(serverUrl: String, token: String?) { saved = SavedConnection(serverUrl, token) }
        override fun clear() { saved = null }
    }

    private fun pageJson(id: String, title: String, body: String, revision: Int = 1) =
        """{"page":{"id":"$id","title":"$title","description":"desc","metadata":{"tags":["ops"]},"revision":$revision,"locked":false,"pinned":false,"updatedAt":1},"body":"$body","ancestors":[],"children":[]}"""


    @Test
    fun aStaleSaveOffersKeepMineAgainstTheServerRevision() = runBlocking {
        MockWebServer().use { server ->
            var puts = 0
            var gets = 0
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse = when {
                    request.path == "/api/health" -> MockResponse().setBody("""{"ok":true,"protocolVersion":3,"minClientProtocol":3}""")
                    request.path == "/api/auth/state" -> MockResponse().setBody("""{"setupRequired":false,"signedIn":true,"totpEnabled":false}""")
                    request.path == "/api/knowledge/pages/p1" && request.method == "GET" -> {
                        gets += 1
                        MockResponse().setBody(pageJson("p1", "Server Title", "Server Body", revision = if (gets == 1) 1 else 2))
                    }
                    request.path == "/api/knowledge/pages/p1" && request.method == "PUT" -> {
                        puts += 1
                        if (puts == 1) {
                            MockResponse().setResponseCode(409).setBody("""{"error":{"code":"conflict","message":"A newer revision exists"}}""")
                        } else {
                            MockResponse().setBody(pageJson("p1", "Mine", "Mine", revision = 3))
                        }
                    }
                    else -> MockResponse().setResponseCode(404)
                }
            }
            val url = server.url("/").toString().removeSuffix("/")
            val scope = CoroutineScope(SupervisorJob() + mainThread)
            scopes += scope
            val session = SessionRepository(scope, FakeCredentials(SavedConnection(url, "tok")), dispatchers, autoRestore = false)
            val workspace = WorkspaceRepository(scope, { session.currentApi })
            session.restore()
            withTimeout(5_000) { session.state.first { it.signedIn } }

            val vm = model("p1", session, workspace, SavedStateHandle())
            withTimeout(5_000) { vm.state.first { it.page != null } }
            vm.edit()
            vm.setTitle("Mine")
            vm.setBody("Mine")
            vm.save()
            val conflicted = withTimeout(5_000) { vm.state.first { it.conflict } }
            assertEquals(2, conflicted.conflictServer?.revision)

            vm.keepMineAfterConflict()
            val saved = withTimeout(5_000) { vm.state.first { !it.conflict && it.page?.revision == 3 } }
            assertEquals("Mine", saved.page?.title)
            // Give a self-triggered refresh time to arrive; the editor must not re-fetch the page it just saved.
            delay(250)
            assertEquals(2, puts)
            assertEquals(2, gets)
            scope.cancel()
        }
    }

    @Test
    fun unsavedEditsSurviveProcessDeathViaSavedStateHandleAndTrashEmitsUndoNotice() = runBlocking {
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse = when (request.path) {
                    "/api/health" -> MockResponse().setBody("""{"ok":true,"protocolVersion":3,"minClientProtocol":3}""")
                    "/api/auth/state" -> MockResponse().setBody("""{"setupRequired":false,"signedIn":true,"totpEnabled":false}""")
                    "/api/knowledge/pages/p1" -> MockResponse().setBody(pageJson("p1", "Server Title", "Server Body"))
                    "/api/knowledge/pages/p1/trash" -> MockResponse().setBody("""{"ok":true}""")
                    else -> MockResponse().setResponseCode(404)
                }
            }
            val url = server.url("/").toString().removeSuffix("/")
            val scope = CoroutineScope(SupervisorJob() + mainThread)
            scopes += scope
            val session = SessionRepository(scope, FakeCredentials(SavedConnection(url, "tok")), dispatchers, autoRestore = false)
            val workspace = WorkspaceRepository(scope, { session.currentApi })
            val savedState = SavedStateHandle()

            session.restore()
            withTimeout(5_000) { session.state.first { it.signedIn } }

            val vm = model("p1", session, workspace, savedState)
            val initial = withTimeout(5_000) { vm.state.first { it.page != null } }
            assertEquals("Server Title", initial.page?.title)

            vm.edit()
            vm.setTitle("Edited Draft Title")
            vm.setBody("Unsaved body")
            assertTrue(vm.state.value.dirty)

            // Simulate process death by recreating the ViewModel with the same SavedStateHandle.
            val recreated = model("p1", session, workspace, savedState)
            val loadedAfterDeath = withTimeout(5_000) { recreated.state.first { it.page != null } }
            assertTrue(loadedAfterDeath.editing)
            assertEquals("Edited Draft Title", loadedAfterDeath.draft.title)
            assertEquals("Unsaved body", loadedAfterDeath.draft.body)
            assertTrue(loadedAfterDeath.dirty)

            val notices = mutableListOf<WorkspaceNotice>()
            val events = mutableListOf<PageEvent>()
            val collectNotices = launch(start = kotlinx.coroutines.CoroutineStart.UNDISPATCHED) { workspace.notices.collect { notices += it } }
            val collectEvents = launch(start = kotlinx.coroutines.CoroutineStart.UNDISPATCHED) { recreated.events.collect { events += it } }

            recreated.trash()
            withTimeout(5_000) {
                while (events.isEmpty() || notices.isEmpty()) kotlinx.coroutines.delay(10)
            }
            assertEquals(listOf(PageEvent.Close), events)
            assertEquals(UndoAction.RestorePage("p1"), notices.single().undo)

            collectNotices.cancel()
            collectEvents.cancel()
            scope.cancel()
        }
    }

    @Test
    fun editingStartedWhileBackgroundRefreshIsInFlightIsPreservedWhenRefreshCompletes() = runBlocking {
        val secondGetStarted = CountDownLatch(1)
        val releaseSecondGet = CountDownLatch(1)
        val gets = java.util.concurrent.atomic.AtomicInteger(0)
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse = when (request.path) {
                    "/api/health" -> MockResponse().setBody("""{"ok":true,"protocolVersion":3,"minClientProtocol":3}""")
                    "/api/auth/state" -> MockResponse().setBody("""{"setupRequired":false,"signedIn":true,"totpEnabled":false}""")
                    "/api/knowledge/pages/p1" -> {
                        val n = gets.incrementAndGet()
                        if (n == 1) {
                            MockResponse().setBody(pageJson("p1", "Server v1", "Initial body", revision = 1))
                        } else {
                            secondGetStarted.countDown()
                            releaseSecondGet.await(5, TimeUnit.SECONDS)
                            MockResponse().setBody(pageJson("p1", "Server v2", "Refreshed body", revision = 2))
                        }
                    }
                    else -> MockResponse().setResponseCode(404)
                }
            }
            val url = server.url("/").toString().removeSuffix("/")
            val scope = CoroutineScope(SupervisorJob() + mainThread)
            scopes += scope
            val session = SessionRepository(scope, FakeCredentials(SavedConnection(url, "tok")), dispatchers, autoRestore = false)
            val workspace = WorkspaceRepository(scope, { session.currentApi })
            session.restore()
            withTimeout(5_000) { session.state.first { it.signedIn } }

            val vm = model("p1", session, workspace, SavedStateHandle())
            withTimeout(5_000) { vm.state.first { it.page?.revision == 1 } }
            vm.refreshRead()
            assertTrue(secondGetStarted.await(3, TimeUnit.SECONDS))
            vm.edit()
            vm.setTitle("Typed Early")
            vm.setBody("Draft typed before refresh finished")
            releaseSecondGet.countDown()

            val refreshed = withTimeout(5_000) { vm.state.first { it.page?.revision == 2 } }
            assertTrue(refreshed.editing)
            assertEquals("Typed Early", refreshed.draft.title)
            assertEquals("Draft typed before refresh finished", refreshed.draft.body)
            scope.cancel()
        }
    }

    @Test
    fun offlineSyncHelpersPreserveBaseRevisionAdvanceAfterOwnSyncAndKeepAdoptedDraft() {
        val server = KnowledgePageData(
            id = "p1", parentId = null, title = "Server", description = "d", tags = listOf("s"), revision = 5,
            locked = false, pinned = false, trashedAt = null, updatedAt = 10, updatedBy = "u", body = "Server body",
            ancestors = emptyList(), children = emptyList(), inbox = false,
        )
        val local = server.copy(title = "Local", body = "Local body", tags = listOf("l"), revision = 3)

        // A03-7: pending offline edit keeps its local text and base revision, not the newer server revision.
        val shown = resolveQueuedOfflinePage(server, local, queuedBaseRevision = 3)
        assertEquals("Local", shown.title)
        assertEquals("Local body", shown.body)
        assertEquals(3, shown.revision)

        // A03-6: finishing our own queued save while editing advances page revision and returns syncedRevision.
        val editingQueued = PageUiState(
            pageId = "p1", page = local, loading = false, editing = true, queuedOffline = true,
            draft = PageDraft("Newer", "d", "Newer body", listOf("l")),
        )
        val synced = server.copy(title = "Local", body = "Local body", revision = 4)
        val afterSync = reconcileSyncConflictState(editingQueued, conflict = null, queued = false, cached = synced)
        assertEquals(4, afterSync.syncedRevision)
        assertEquals(4, afterSync.state.page?.revision)
        assertTrue(afterSync.state.editing)
        assertEquals("Newer body", afterSync.state.draft.body)

        // A03-6: an unrelated edit while NOT previously queued must not silently advance base revision.
        val editingUnqueued = editingQueued.copy(queuedOffline = false)
        val unrelated = reconcileSyncConflictState(editingUnqueued, conflict = null, queued = false, cached = synced)
        assertEquals(null, unrelated.syncedRevision)
        assertEquals(3, unrelated.state.page?.revision)

        // A01-3: adopting a created page keeps the newer draft text and revision.
        val newerDraft = PageDraft("Updated", "desc", "Second body", listOf("tag"))
        val adopted = adoptedOfflineSavePage("p-new", "parent-1", created = synced.copy(id = "p-new", revision = 1), draft = newerDraft, revision = 1)
        assertEquals("p-new", adopted.id)
        assertEquals("Updated", adopted.title)
        assertEquals("Second body", adopted.body)
        assertEquals(1, adopted.revision)
    }
}
