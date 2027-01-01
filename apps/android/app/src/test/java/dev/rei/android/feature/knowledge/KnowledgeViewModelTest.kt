package dev.rei.android.feature.knowledge

import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.viewModelScope
import dev.rei.android.data.CredentialsGateway
import dev.rei.android.data.SavedConnection
import dev.rei.android.data.SessionRepository
import dev.rei.android.data.WorkspaceRepository
import dev.rei.android.di.AppDispatchers
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class KnowledgeViewModelTest {
    private val mainThread = Executors.newSingleThreadExecutor().asCoroutineDispatcher()
    private val dispatchers = AppDispatchers(io = Dispatchers.IO, default = Dispatchers.Default, main = mainThread)
    private val scope = CoroutineScope(SupervisorJob() + mainThread)
    private val models = mutableListOf<KnowledgeViewModel>()

    @Before
    fun setUp() {
        Dispatchers.setMain(mainThread)
    }

    @After
    fun tearDown() {
        models.forEach { it.viewModelScope.cancel() }
        scope.cancel()
        Dispatchers.resetMain()
        mainThread.close()
    }

    private class FakeCredentials(@Volatile var saved: SavedConnection?) : CredentialsGateway {
        override fun load() = saved
        override fun save(serverUrl: String, token: String?) { saved = SavedConnection(serverUrl, token) }
        override fun clear() { saved = null }
    }

    private fun node(updatedAt: Int) =
        """{"id":"p1","parentId":null,"title":"Plan","description":"","updatedAt":$updatedAt,"updatedBy":"you","locked":false,"pinned":false,"inbox":false,"childCount":0,"trashedAt":null}"""

    private suspend fun start(server: MockWebServer, answer: (RecordedRequest) -> MockResponse?): Pair<KnowledgeViewModel, WorkspaceRepository> {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = when (request.requestUrl?.encodedPath) {
                "/api/health" -> MockResponse().setBody("""{"ok":true,"protocolVersion":3,"minClientProtocol":3}""")
                "/api/auth/state" -> MockResponse().setBody("""{"setupRequired":false,"signedIn":true,"totpEnabled":false}""")
                else -> answer(request) ?: MockResponse().setResponseCode(404)
            }
        }
        val url = server.url("/").toString().removeSuffix("/")
        val session = SessionRepository(scope, FakeCredentials(SavedConnection(url, "tok")), dispatchers, autoRestore = false)
        val workspace = WorkspaceRepository(scope, { session.currentApi })
        session.restore()
        withTimeout(5_000) { session.state.first { it.signedIn } }
        return KnowledgeViewModel(session, workspace, SavedStateHandle()).also { models += it } to workspace
    }

    @Test
    fun aRowsTagsAreFetchedAgainOnceItsPageChanged() = runBlocking {
        MockWebServer().use { server ->
            val updatedAt = AtomicInteger(1)
            val pageReads = AtomicInteger()
            val (vm, _) = start(server) { request ->
                when (request.requestUrl?.encodedPath) {
                    "/api/knowledge/tree" -> MockResponse().setBody("""{"pages":[${node(updatedAt.get())}]}""")
                    "/api/knowledge/tags" -> MockResponse().setBody("""{"tags":[]}""")
                    "/api/knowledge/pages/p1" -> {
                        pageReads.incrementAndGet()
                        val tag = if (updatedAt.get() == 1) "before" else "after"
                        MockResponse().setBody("""{"page":{"id":"p1","title":"Plan","description":"","metadata":{"tags":["$tag"]},"revision":1,"locked":false,"pinned":false,"updatedAt":${updatedAt.get()}},"body":"","ancestors":[],"children":[]}""")
                    }
                    else -> null
                }
            }
            suspend fun ensure() = withContext(mainThread) { vm.ensureTags(vm.state.value.tree.single()) }
            withTimeout(5_000) { vm.state.first { it.tree.isNotEmpty() } }
            ensure()
            withTimeout(5_000) { vm.state.first { it.tags["p1"] == listOf("before") } }
            ensure()
            delay(100)
            assertEquals("the same version is asked for once", 1, pageReads.get())

            updatedAt.set(2)
            withContext(mainThread) { vm.refresh() }
            withTimeout(5_000) { vm.state.first { it.tree.single().updatedAt == 2L } }
            ensure()
            withTimeout(5_000) { vm.state.first { it.tags["p1"] == listOf("after") } }
            Unit
        }
    }

    @Test
    fun anOlderSearchDoesNotReplaceTheNewerOne() = runBlocking {
        MockWebServer().use { server ->
            val release = CountDownLatch(1)
            val slowAsked = CountDownLatch(1)
            val firstSearches = AtomicInteger()
            val (vm, _) = start(server) { request ->
                when (request.requestUrl?.encodedPath) {
                    "/api/knowledge/search" -> {
                        val words = request.requestUrl!!.queryParameter("q")
                        // The first search answers at once; the refresh of it is slow.
                        if (words == "old" && firstSearches.incrementAndGet() > 1) {
                            slowAsked.countDown()
                            release.await(5, TimeUnit.SECONDS)
                        }
                        MockResponse().setBody("""{"hits":[{"pageId":"$words","title":"$words","section":"","snippet":"","updatedAt":1}]}""")
                    }
                    "/api/knowledge/tree" -> MockResponse().setBody("""{"pages":[]}""")
                    "/api/knowledge/tags" -> MockResponse().setBody("""{"tags":[]}""")
                    else -> null
                }
            }
            withContext(mainThread) { vm.setText("old") }
            withTimeout(5_000) { vm.state.first { it.hits.firstOrNull()?.pageId == "old" } }
            withContext(mainThread) { vm.refresh() }
            withContext(Dispatchers.IO) { slowAsked.await(5, TimeUnit.SECONDS) }
            withContext(mainThread) { vm.setText("new") }
            withTimeout(5_000) { vm.state.first { it.hits.firstOrNull()?.pageId == "new" } }
            release.countDown()
            delay(300)
            assertEquals("new", vm.state.value.hits.single().pageId)
        }
    }
}
