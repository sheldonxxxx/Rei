package dev.rei.android.feature.spaces

import androidx.lifecycle.viewModelScope
import dev.rei.android.R
import dev.rei.android.data.CredentialsGateway
import dev.rei.android.data.GlobalEvent
import dev.rei.android.data.SavedConnection
import dev.rei.android.data.SessionRepository
import dev.rei.android.data.SpacesRepository
import dev.rei.android.data.SpaceStaleRevisionException
import dev.rei.android.data.offline.FakeOfflineReadCache
import dev.rei.android.di.AppDispatchers
import dev.rei.android.ui.UiText
import java.util.concurrent.Executors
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
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class SpaceDetailViewModelTest {
    private val mainThread = Executors.newSingleThreadExecutor().asCoroutineDispatcher()
    private val dispatchers = AppDispatchers(io = Dispatchers.IO, default = Dispatchers.Default, main = mainThread)
    private val models = mutableListOf<SpaceDetailViewModel>()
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

    private class FakeCredentials(@Volatile var saved: SavedConnection?) : CredentialsGateway {
        override fun load() = saved
        override fun save(serverUrl: String, token: String?) { saved = SavedConnection(serverUrl, token) }
        override fun clear() { saved = null }
    }

    private fun spaceJson(
        revision: Int = 1,
        status: String = "active",
        unread: Boolean = false,
        lastViewed: Int = revision,
        pinned: Boolean = false,
        pairedSessionId: String? = null,
    ): String {
        val paired = if (pairedSessionId == null) "null" else kotlinx.serialization.json.JsonPrimitive(pairedSessionId).toString()
        return """{"id":"sp1","title":"Trip","description":"","tags":["travel"],"status":"$status","pinned":$pinned,"pinScheduleJson":null,"viewKind":"a2ui","canvasAllowCdn":false,"canvasCdnHosts":[],"revision":$revision,"lastViewedRevision":$lastViewed,"hasUnreadChanges":$unread,"taint":[],"pairedAgentId":"a1","pairedSessionId":$paired,"createdAt":1,"updatedAt":2,"trashedAt":null}"""
    }

    private fun detailJson(
        revision: Int = 1,
        status: String = "active",
        unread: Boolean = false,
        lastViewed: Int = revision,
        pairedSessionId: String? = null,
    ): String {
        val revisions = (1..revision).joinToString(",") { rev ->
            """{"spaceId":"sp1","revision":$rev,"actor":{"kind":"user","id":"u1","name":"You"},"sessionId":null,"sessionTitle":null,"runId":null,"toolCallId":null,"hadOutsideContent":false,"summary":"Edited revision $rev","changedPaths":["/title"],"createdAt":${100 + rev}}"""
        }
        return """{"space":${spaceJson(revision, status, unread, lastViewed, pairedSessionId = pairedSessionId)},"catalogId":"rei/catalog/1","protocolVersion":"1.0","components":[],"dataModel":{"note":"hi"},"fallback":"","revisions":[$revisions],"feeds":[]}"""
    }

    private fun response(detail: String, code: Int = 200) = MockResponse().setResponseCode(code).setHeader("Content-Type", "application/json").setBody(detail)

    private fun setupSessionAndVm(
        server: MockWebServer,
        store: FakeOfflineReadCache? = null,
        dispatch: (RecordedRequest) -> MockResponse,
    ): Triple<SessionRepository, SpacesRepository, SpaceDetailViewModel> {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = when (request.path?.substringBefore('?') ?: request.path) {
                "/api/health" -> MockResponse().setBody("""{"ok":true,"protocolVersion":3,"minClientProtocol":3}""")
                "/api/auth/state" -> MockResponse().setBody("""{"setupRequired":false,"signedIn":true,"totpEnabled":false}""")
                "/api/spaces" -> MockResponse().setBody("""{"spaces":[${spaceJson(revision = 3)}],"trashedCount":1}""")
                else -> dispatch(request)
            }
        }
        val url = server.url("/").toString().removeSuffix("/")
        val scope = CoroutineScope(SupervisorJob() + mainThread)
        scopes += scope
        val session = SessionRepository(scope, FakeCredentials(SavedConnection(url, "tok")), dispatchers, autoRestore = false)
        val spaces = SpacesRepository(scope, session, dispatchers, offlineStore = store)
        session.restore()
        runBlocking { withTimeout(5_000) { session.state.first { it.signedIn } } }
        val vm = SpaceDetailViewModel(session, spaces, "sp1", offlineStore = store).also { models += it }
        return Triple(session, spaces, vm)
    }

    @Test
    fun loadsAndRefreshesOnlyForMatchingSpacesChangedEvents() = runBlocking {
        MockWebServer().use { server ->
            var gets = 0
            val (_, _, vm) = setupSessionAndVm(server) { request ->
                when {
                    request.path == "/api/spaces/sp1" && request.method == "GET" -> {
                        gets += 1
                        response("""{"space":${detailJson(revision = 1)}}""")
                    }
                    else -> MockResponse().setResponseCode(404)
                }
            }
            withTimeout(5_000) { vm.state.first { it.detail != null } }
            assertEquals(1, gets)

            vm.handleGlobalEvent(GlobalEvent.SpacesChanged("other"))
            delay(150)
            assertEquals(1, gets)

            vm.handleGlobalEvent(GlobalEvent.SpacesChanged("sp1"))
            withTimeout(5_000) { while (gets < 2) delay(10) }
            assertEquals(2, gets)

            vm.handleGlobalEvent(GlobalEvent.SpacesChanged(null))
            withTimeout(5_000) { while (gets < 3) delay(10) }
            assertEquals(3, gets)
        }
    }

    @Test
    fun explicitCatchUpMutationStaleReloadAndActionNotice() = runBlocking {
        MockWebServer().use { server ->
            var revision = 2
            var unread = true
            var mutations = 0
            var viewed = 0
            var actionBodies = mutableListOf<String>()
            val (_, _, vm) = setupSessionAndVm(server) { request ->
                when {
                    request.path == "/api/spaces/sp1" && request.method == "GET" ->
                        response("""{"space":${detailJson(revision, unread = unread, lastViewed = if (unread) 1 else revision)}}""")
                    request.path == "/api/spaces/sp1/viewed" && request.method == "POST" -> {
                        viewed += 1
                        unread = false
                        response("""{"space":${detailJson(revision, unread = false)}}""")
                    }
                    request.path == "/api/spaces/sp1/mutate" && request.method == "POST" -> {
                        mutations += 1
                        val body = Json.parseToJsonElement(request.body.readUtf8()).jsonObject
                        assertEquals("set", body["op"]!!.jsonPrimitive.content)
                        assertEquals("/title", body["path"]!!.jsonPrimitive.content)
                        assertTrue(body["requestId"]!!.jsonPrimitive.content.isNotBlank())
                        if (mutations == 1) {
                            assertEquals(2, body["baseRevision"]!!.jsonPrimitive.int)
                            revision = 4
                            unread = false
                            response("""{"error":{"code":"stale_revision","message":"A newer revision exists"}}""", 409)
                        } else {
                            assertEquals(4, body["baseRevision"]!!.jsonPrimitive.int)
                            revision = 5
                            response("""{"space":${detailJson(5, unread = false)}}""")
                        }
                    }
                    request.path == "/api/spaces/sp1/actions" && request.method == "POST" -> {
                        actionBodies += request.body.readUtf8()
                        response("""{"sessionId":"s-action","messageId":"m1","runId":"r1"}""")
                    }
                    else -> MockResponse().setResponseCode(404)
                }
            }
            val loaded = withTimeout(5_000) { vm.state.first { it.detail != null } }
            assertTrue(loaded.detail!!.space.hasUnreadChanges)

            vm.markCaughtUp()
            val caught = withTimeout(5_000) { vm.state.first { it.detail?.space?.hasUnreadChanges == false } }
            assertEquals(1, viewed)
            assertEquals(2, caught.detail!!.space.lastViewedRevision)

            val stale = runCatching { vm.mutate(dev.rei.android.data.SpaceDataOp(dev.rei.android.data.SpaceDataOpKind.Set, "/title", kotlinx.serialization.json.JsonPrimitive("New"))) }.exceptionOrNull()
            assertTrue(stale is SpaceStaleRevisionException)
            val reloaded = withTimeout(5_000) { vm.state.first { it.detail?.space?.revision == 4 } }
            assertEquals(4, reloaded.detail!!.space.revision)

            val result = vm.mutate(dev.rei.android.data.SpaceDataOp(dev.rei.android.data.SpaceDataOpKind.Set, "/title", kotlinx.serialization.json.JsonPrimitive("New")))
            assertEquals(5, result?.jsonPrimitive?.int)
            withTimeout(5_000) { vm.state.first { it.detail?.space?.revision == 5 } }

            val action = Json.parseToJsonElement("""{"version":"1.0","action":{"name":"go","surfaceId":"sp1","sourceComponentId":"c1","context":{}}}""").jsonObject
            val localModel = Json.parseToJsonElement("""{"query":"unsaved draft","count":3}""").jsonObject
            vm.dispatchAction(action, localModel)
            val notified = withTimeout(5_000) { vm.state.first { it.actionNotice != null } }
            assertEquals("s-action", notified.actionNotice!!.sessionId)
            assertEquals("s-action", notified.detail!!.space.pairedSessionId)
            assertEquals(UiText.Resource(R.string.space_detail_sent_to, "Rei"), notified.actionNotice.message)
            assertEquals(1, actionBodies.size)
            assertTrue(actionBodies.single().contains("\"action\""))
            assertTrue(actionBodies.single().contains("\"query\":\"unsaved draft\""))
            vm.consumeActionNotice()
            assertNull(vm.state.value.actionNotice)
        }
    }

    @Test
    fun pairedChatIsReusedAndCreatedArchiveAndTrashUpdateState() = runBlocking {
        MockWebServer().use { server ->
            var pairedSession: String? = null
            var status = "active"
            var pairedPosts = 0
            val (_, spaces, vm) = setupSessionAndVm(server) { request ->
                when {
                    request.path == "/api/spaces/sp1" && request.method == "GET" ->
                        response("""{"space":${detailJson(1, status = status, pairedSessionId = pairedSession)}}""")
                    request.path == "/api/spaces/sp1/paired-session" && request.method == "POST" -> {
                        pairedPosts += 1
                        pairedSession = "s-paired"
                        response("""{"sessionId":"s-paired","agentId":"a1"}""")
                    }
                    request.path == "/api/spaces/sp1" && request.method == "PATCH" -> {
                        status = "archived"
                        response("""{"space":${detailJson(2, status = status, pairedSessionId = pairedSession)}}""")
                    }
                    request.path == "/api/spaces/sp1/trash" && request.method == "POST" ->
                        response("""{"space":${detailJson(3, status = status, pairedSessionId = pairedSession)}}""")
                    else -> MockResponse().setResponseCode(404)
                }
            }
            withTimeout(5_000) { vm.state.first { it.detail != null } }
            assertEquals("s-paired", vm.openPairedChat())
            assertEquals("s-paired", vm.openPairedChat())
            assertEquals(1, pairedPosts)
            withTimeout(5_000) { spaces.state.first { state -> state.spaces.any { space -> space.id == "sp1" && !space.pinned } } }

            vm.toggleArchive()
            val archived = withTimeout(5_000) { vm.state.first { it.detail?.space?.status?.wire == "archived" } }
            assertEquals("archived", archived.detail!!.space.status.wire)
            withTimeout(5_000) { spaces.state.first { state -> state.spaces.none { it.id == "sp1" } } }

            vm.trash()
            val trashed = withTimeout(5_000) { vm.state.first { it.trashed } }
            assertTrue(trashed.trashed)
        }
    }

    private suspend fun SpaceDetailViewModel.keptCopy() = withTimeout(5_000) { state.first { it.detail != null } }.detail!!

    @Test
    fun aSpaceDeletedElsewhereIsSaidToBeGoneAndItsCopyIsRemoved() = runBlocking {
        MockWebServer().use { server ->
            val gone = java.util.concurrent.atomic.AtomicBoolean(false)
            val store = FakeOfflineReadCache()
            val (_, _, vm) = setupSessionAndVm(server, store) {
                if (gone.get()) response("""{"error":{"code":"not_found","message":"No such Space"}}""", 404)
                else response("""{"space":${detailJson(revision = 3)}}""")
            }
            vm.keptCopy()
            withTimeout(5_000) { while (store.cachedSpaceDetail("sp1") == null) delay(10) }

            gone.set(true)
            vm.handleGlobalEvent(GlobalEvent.SpacesChanged("sp1"))
            val state = withTimeout(5_000) { vm.state.first { it.detail == null } }
            assertEquals(UiText.Resource(R.string.space_detail_gone), state.error)
            withTimeout(5_000) { while (store.cachedSpaceDetail("sp1") != null) delay(10) }
        }
    }

    @Test
    fun aKeptCopyTheServerDidNotConfirmIsReadOnlyUntilItDoes() = runBlocking {
        MockWebServer().use { server ->
            val down = java.util.concurrent.atomic.AtomicBoolean(false)
            val store = FakeOfflineReadCache()
            val answer = { _: RecordedRequest -> if (down.get()) MockResponse().setResponseCode(503) else response("""{"space":${detailJson(revision = 3)}}""") }
            val (session, spaces, first) = setupSessionAndVm(server, store, answer)
            first.keptCopy()
            withTimeout(5_000) { while (store.cachedSpaceDetail("sp1") == null) delay(10) }

            down.set(true)
            // Already confirmed in this visit: it may be old, but it stays usable.
            first.refreshQuietly()
            val old = withTimeout(5_000) { first.state.first { it.staleReason != null } }
            assertEquals(false, old.savedCopyOnly)

            val again = SpaceDetailViewModel(session, spaces, "sp1", offlineStore = store).also { models += it }
            val kept = withTimeout(5_000) { again.state.first { it.staleReason != null } }
            assertEquals(3, kept.detail?.space?.revision)
            assertTrue(kept.savedCopyOnly)

            down.set(false)
            again.retry()
            val live = withTimeout(5_000) { again.state.first { it.staleReason == null && !it.fromCache && it.detail != null } }
            assertEquals(false, live.savedCopyOnly)
        }
    }

    @Test
    fun anActionsAnswerDoesNotUndoAChangeMadeMeanwhile() = runBlocking {
        MockWebServer().use { server ->
            val release = java.util.concurrent.CountDownLatch(1)
            val (_, _, vm) = setupSessionAndVm(server) { request ->
                when (request.path) {
                    "/api/spaces/sp1/actions" -> {
                        release.await(5, java.util.concurrent.TimeUnit.SECONDS)
                        response("""{"sessionId":"s-action","messageId":"m1","runId":"r1"}""")
                    }
                    "/api/spaces/sp1/mutate" -> response("""{"space":${detailJson(revision = 4)}}""")
                    else -> response("""{"space":${detailJson(revision = 3)}}""")
                }
            }
            vm.keptCopy()
            val action = Json.parseToJsonElement("""{"version":"1.0","action":{"name":"go","surfaceId":"sp1","sourceComponentId":"c1","context":{}}}""").jsonObject
            val sending = kotlinx.coroutines.CoroutineScope(mainThread).launch { vm.dispatchAction(action) }
            vm.mutate(dev.rei.android.data.SpaceDataOp(dev.rei.android.data.SpaceDataOpKind.Set, "/note", kotlinx.serialization.json.JsonPrimitive("x")))
            release.countDown()
            withTimeout(5_000) { sending.join() }
            val space = vm.state.value.detail!!.space
            assertEquals("s-action", space.pairedSessionId)
            assertEquals("the next change must build on the newest revision", 4, space.revision)
        }
    }
}
