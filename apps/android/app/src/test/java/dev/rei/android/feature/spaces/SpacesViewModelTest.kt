package dev.rei.android.feature.spaces

import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.viewModelScope
import dev.rei.android.data.CredentialsGateway
import dev.rei.android.data.SavedConnection
import dev.rei.android.data.SessionRepository
import dev.rei.android.data.SpacesRepository
import dev.rei.android.di.AppDispatchers
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestCoroutineScheduler
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class SpacesViewModelTest {
    private val mainThread = Executors.newSingleThreadExecutor().asCoroutineDispatcher()
    private val dispatchers = AppDispatchers(io = Dispatchers.IO, default = Dispatchers.Default, main = mainThread)
    private val models = mutableListOf<SpacesViewModel>()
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

    private data class SeenRequest(
        val method: String,
        val path: String,
        val status: String?,
        val q: String?,
        val tag: String?,
    )

    private fun sessionFor(url: String): Pair<SessionRepository, SpacesRepository> {
        val scope = CoroutineScope(SupervisorJob() + mainThread)
        scopes += scope
        val session = SessionRepository(scope, FakeCredentials(SavedConnection(url, "tok")), dispatchers, autoRestore = false)
        val spaces = SpacesRepository(scope, session, dispatchers)
        return session to spaces
    }

    private fun model(session: SessionRepository, spaces: SpacesRepository): SpacesViewModel =
        SpacesViewModel(session, spaces, savedStateHandle = SavedStateHandle()).also { models += it }

    /**
     * Runs the work queued on a clock-driven main dispatcher until [ready] accepts the state. Replies still arrive in
     * real time, but the ViewModel's own timers only move when the test advances the clock.
     */
    private suspend fun SpacesViewModel.awaitOn(clock: TestCoroutineScheduler, ready: (SpacesUiState) -> Boolean) =
        withTimeout(5_000) {
            clock.runCurrent()
            while (!ready(state.value)) {
                delay(10)
                clock.runCurrent()
            }
        }

    private fun spaceJson(
        id: String,
        title: String,
        description: String = "",
        tags: List<String> = emptyList(),
        status: String = "active",
        pinned: Boolean = false,
        pinScheduleJson: String? = null,
        viewKind: String = "a2ui",
        hasUnreadChanges: Boolean = false,
        taint: List<String> = emptyList(),
        updatedAt: Long = 1_700_000_000_000L,
        trashedAt: Long? = null,
    ): String = buildJsonObject {
        put("id", id)
        put("title", title)
        put("description", description)
        put("tags", JsonArray(tags.map(::JsonPrimitive)))
        put("status", status)
        put("pinned", pinned)
        put("pinScheduleJson", pinScheduleJson)
        put("viewKind", viewKind)
        put("canvasAllowCdn", false)
        put("canvasCdnHosts", JsonArray(emptyList()))
        put("revision", 2)
        put("lastViewedRevision", 1)
        put("hasUnreadChanges", hasUnreadChanges)
        put("taint", JsonArray(taint.map(::JsonPrimitive)))
        put("pairedAgentId", JsonNull)
        put("pairedSessionId", JsonNull)
        put("createdAt", updatedAt)
        put("updatedAt", updatedAt)
        put("trashedAt", trashedAt)
    }.toString()

    private fun detailJson(space: String): String =
        """{"space":{"space":$space,"catalogId":"rei/catalog/1","protocolVersion":"1.0","components":[],"dataModel":{},"fallback":"","revisions":[],"feeds":[]}}"""

    private fun listJson(spaces: List<String>, trashedCount: Int = 0): String =
        """{"spaces":[${spaces.joinToString(",")}],"trashedCount":$trashedCount}"""

    private fun trashJson(spaces: List<String>): String =
        """{"spaces":[${spaces.joinToString(",")}]}"""

    private fun tagsJson(tags: List<String>): String = buildJsonObject {
        put("tags", JsonArray(tags.map(::JsonPrimitive)))
    }.toString()

    private fun health() = MockResponse().setBody("""{"ok":true,"protocolVersion":3,"minClientProtocol":3}""")

    private fun authState() = MockResponse().setBody("""{"setupRequired":false,"signedIn":true,"totpEnabled":false}""")

    private fun blueprintJson(id: String, source: String, name: String, description: String, viewKind: String = "a2ui", tags: List<String> = emptyList()): String =
        buildJsonObject {
            put("id", id)
            put("source", source)
            put("name", name)
            put("description", description)
            put("viewKind", viewKind)
            put("tags", JsonArray(tags.map(::JsonPrimitive)))
        }.toString()

    @Test
    fun shelvesSearchAndTagDriveTheQueryParameters() = runBlocking {
        val seen = CopyOnWriteArrayList<SeenRequest>()
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    val url = request.requestUrl
                    val path = url?.encodedPath.orEmpty()
                    val method = request.method.orEmpty()
                    if (method == "GET") {
                        seen += SeenRequest(
                            method, path,
                            url?.queryParameter("status"), url?.queryParameter("q"), url?.queryParameter("tag"),
                        )
                    }
                    return when (path) {
                        "/api/health" -> health()
                        "/api/auth/state" -> authState()
                        "/api/spaces/tags" -> MockResponse().setBody(tagsJson(listOf("Travel", "Books")))
                        "/api/spaces/trash" -> MockResponse().setBody(
                            trashJson(listOf(spaceJson("trash1", "Old notes", trashedAt = 1_700_000_000_000L))),
                        )
                        "/api/spaces/blueprints" -> MockResponse().setBody("""{"blueprints":[]}""")
                        "/api/spaces" -> {
                            val status = url?.queryParameter("status")
                            val q = url?.queryParameter("q")
                            val tag = url?.queryParameter("tag")
                            val body = when {
                                status == "archived" -> listJson(listOf(spaceJson("arch1", "Old plans", status = "archived")), trashedCount = 1)
                                tag == "Books" -> listJson(listOf(spaceJson("sp2", "Books canvas", viewKind = "canvas", tags = listOf("Books"))), trashedCount = 1)
                                q == "kyoto" -> listJson(listOf(spaceJson("sp1", "Kyoto trip plan", tags = listOf("Travel"))), trashedCount = 1)
                                else -> listJson(listOf(spaceJson("sp1", "Base space")), trashedCount = 1)
                            }
                            MockResponse().setBody(body)
                        }
                        else -> MockResponse().setResponseCode(404)
                    }
                }
            }
            val url = server.url("/").toString().removeSuffix("/")
            val (session, spaces) = sessionFor(url)
            session.restore()
            withTimeout(5_000) { session.state.first { it.signedIn } }
            // The ViewModel's main dispatcher runs on this clock, so a slow machine cannot let the search debounce elapse
            // between two keystrokes.
            val clock = TestCoroutineScheduler()
            Dispatchers.setMain(StandardTestDispatcher(clock))
            val vm = model(session, spaces)
            clock.advanceTimeBy(251)
            vm.awaitOn(clock) { it.loaded && it.spaces.any { s -> s.title == "Base space" } }

            // Typing settles after 250ms: only the final query is requested.
            vm.setQuery("k")
            clock.advanceTimeBy(249)
            vm.setQuery("kyoto")
            clock.advanceTimeBy(249)
            assertTrue(vm.state.value.loaded)
            clock.advanceTimeBy(2)
            assertFalse(vm.state.value.loaded)
            vm.awaitOn(clock) { it.loaded && it.spaces.any { s -> s.title == "Kyoto trip plan" } }
            assertTrue(seen.any { it.path == "/api/spaces" && it.q == "kyoto" })
            assertFalse(seen.any { it.q == "k" })

            // Selecting a tag keeps the active query and sends both parameters.
            vm.selectTag("Books")
            vm.awaitOn(clock) { it.loaded && it.spaces.any { s -> s.title == "Books canvas" } }
            assertTrue(seen.any { it.path == "/api/spaces" && it.q == "kyoto" && it.tag == "Books" })
            assertEquals(listOf("Travel", "Books"), vm.state.value.tags)

            // Archived shelf uses status=archived.
            vm.setShelf(SpaceShelf.Archived)
            vm.awaitOn(clock) { it.shelf == SpaceShelf.Archived && it.loaded && it.spaces.any { s -> s.title == "Old plans" } }
            assertTrue(seen.any { it.path == "/api/spaces" && it.status == "archived" })

            // Trash shelf reads /api/spaces/trash and exposes it as visibleSpaces.
            vm.setShelf(SpaceShelf.Trash)
            vm.awaitOn(clock) { it.shelf == SpaceShelf.Trash && it.loaded && it.trash.any { s -> s.title == "Old notes" } }
            assertTrue(seen.any { it.path == "/api/spaces/trash" })
            assertEquals(listOf("Old notes"), vm.state.value.visibleSpaces.map { it.title })
            assertEquals(1, vm.state.value.trashedCount)

            vm.clearFilters()
            assertEquals("", vm.state.value.query)
            assertNull(vm.state.value.selectedTag)
        }
    }

    @Test
    fun spacesChangedRefreshesTheCurrentShelf() = runBlocking {
        val trashCalls = AtomicInteger(0)
        val streamCalls = AtomicInteger(0)
        val first = spaceJson("t1", "Old trashed", trashedAt = 1_700_000_000_000L)
        val second = spaceJson("t1", "Updated trashed", trashedAt = 1_700_000_000_000L)
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    val path = request.requestUrl?.encodedPath.orEmpty()
                    return when (path) {
                        "/api/health" -> health()
                        "/api/auth/state" -> authState()
                        "/api/spaces/tags" -> MockResponse().setBody(tagsJson(emptyList()))
                        "/api/spaces" -> MockResponse().setBody(listJson(emptyList(), trashedCount = 1))
                        "/api/spaces/trash" -> {
                            val call = trashCalls.incrementAndGet()
                            MockResponse().setBody(trashJson(listOf(if (call == 1) first else second)))
                        }
                        "/api/stream" -> {
                            streamCalls.incrementAndGet()
                            MockResponse().setHeader("Content-Type", "text/event-stream")
                                .setBody("""event: spaces.changed
data: {"spaceId":"t1"}""" + "\n\n")
                        }
                        else -> MockResponse().setResponseCode(404)
                    }
                }
            }
            val url = server.url("/").toString().removeSuffix("/")
            val (session, spaces) = sessionFor(url)
            session.restore()
            withTimeout(5_000) { session.state.first { it.signedIn } }
            val vm = model(session, spaces)
            withTimeout(5_000) { vm.state.first { it.loaded } }
            vm.setShelf(SpaceShelf.Trash)
            withTimeout(5_000) {
                vm.state.first { it.shelf == SpaceShelf.Trash && it.loaded && it.trash.any { s -> s.title == "Old trashed" } }
            }
            withContext(mainThread) { session.foreground(true) }
            withTimeout(5_000) { vm.state.first { it.trash.any { s -> s.title == "Updated trashed" } } }
            assertTrue(trashCalls.get() >= 2)
            assertTrue(streamCalls.get() >= 1)
        }
    }

    @Test
    fun trashRestoreAndPurgeUpdateListsAndRepository() = runBlocking {
        val restored = AtomicBoolean(false)
        val purged = AtomicBoolean(false)
        val restoreCalls = AtomicInteger(0)
        val purgeBodies = CopyOnWriteArrayList<String>()
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    val path = request.requestUrl?.encodedPath.orEmpty()
                    return when {
                        path == "/api/health" -> health()
                        path == "/api/auth/state" -> authState()
                        path == "/api/spaces/tags" -> MockResponse().setBody(tagsJson(emptyList()))
                        path == "/api/spaces/trash" -> {
                            val items = buildList {
                                if (!restored.get()) add(spaceJson("t1", "Old notes", trashedAt = 1_700_000_000_000L))
                                if (!purged.get()) add(spaceJson("t2", "Scratch", trashedAt = 1_700_000_100_000L))
                            }
                            MockResponse().setBody(trashJson(items))
                        }
                        path == "/api/spaces/t1/restore" && request.method == "POST" -> {
                            restoreCalls.incrementAndGet()
                            restored.set(true)
                            MockResponse().setBody(detailJson(spaceJson("t1", "Old notes")))
                        }
                        path == "/api/spaces/t2" && request.method == "DELETE" -> {
                            purgeBodies += request.body.readUtf8()
                            purged.set(true)
                            MockResponse().setBody("""{"ok":true}""")
                        }
                        path == "/api/spaces" && request.method == "GET" -> {
                            val items = buildList { if (restored.get()) add(spaceJson("t1", "Old notes")) }
                            val remaining = (if (restored.get()) 0 else 1) + (if (purged.get()) 0 else 1)
                            MockResponse().setBody(listJson(items, trashedCount = remaining))
                        }
                        else -> MockResponse().setResponseCode(404)
                    }
                }
            }
            val url = server.url("/").toString().removeSuffix("/")
            val (session, spaces) = sessionFor(url)
            session.restore()
            withTimeout(5_000) { session.state.first { it.signedIn } }
            val vm = model(session, spaces)
            withTimeout(5_000) { vm.state.first { it.loaded } }
            vm.setShelf(SpaceShelf.Trash)
            withTimeout(5_000) { vm.state.first { it.shelf == SpaceShelf.Trash && it.loaded && it.trash.size == 2 } }

            vm.restoreFromTrash("t1")
            withTimeout(5_000) { vm.state.first { it.trash.none { s -> s.id == "t1" } && it.restoringIds.isEmpty() } }
            assertEquals(1, restoreCalls.get())
            withTimeout(5_000) { spaces.state.first { state -> state.spaces.any { it.id == "t1" } } }
            assertEquals(1, vm.state.value.trashedCount)

            vm.purgeFromTrash("t2")
            withTimeout(5_000) { vm.state.first { it.trash.none { s -> s.id == "t2" } && it.purgingIds.isEmpty() } }
            assertEquals(1, purgeBodies.size)
            val body = Json.parseToJsonElement(purgeBodies.single()).jsonObject
            assertEquals(true, body["confirm"]?.jsonPrimitive?.booleanOrNull)
            withTimeout(5_000) { vm.state.first { it.shelf == SpaceShelf.Trash && it.loaded && it.trash.isEmpty() } }
            assertEquals(0, vm.state.value.trashedCount)
        }
    }

    @Test
    fun failedLoadShowsErrorAndRetryRecovers(): Unit = runBlocking {
        val archivedCalls = AtomicInteger(0)
        val archived = spaceJson("arch1", "Old plans", status = "archived")
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    val url = request.requestUrl
                    val path = url?.encodedPath.orEmpty()
                    return when (path) {
                        "/api/health" -> health()
                        "/api/auth/state" -> authState()
                        "/api/spaces/tags" -> MockResponse().setBody(tagsJson(emptyList()))
                        "/api/spaces" -> {
                            if (url?.queryParameter("status") == "archived") {
                                if (archivedCalls.incrementAndGet() == 1) {
                                    MockResponse().setResponseCode(500)
                                        .setBody("""{"error":{"code":"unavailable","message":"Try later."}}""")
                                } else {
                                    MockResponse().setBody(listJson(listOf(archived)))
                                }
                            } else {
                                MockResponse().setBody(listJson(emptyList()))
                            }
                        }
                        else -> MockResponse().setResponseCode(404)
                    }
                }
            }
            val url = server.url("/").toString().removeSuffix("/")
            val (session, spaces) = sessionFor(url)
            session.restore()
            withTimeout(5_000) { session.state.first { it.signedIn } }
            val vm = model(session, spaces)
            withTimeout(5_000) { vm.state.first { it.loaded } }
            vm.setShelf(SpaceShelf.Archived)
            val failed = withTimeout(5_000) { vm.state.first { it.shelf == SpaceShelf.Archived && !it.loaded && it.error != null } }
            assertFalse(failed.loaded)
            assertTrue(failed.spaces.isEmpty())
            vm.retry()
            withTimeout(5_000) { vm.state.first { it.loaded && it.error == null && it.spaces.any { s -> s.title == "Old plans" } } }
        }
    }

    @Test
    fun createBlankA2uiSendsTrimmedPayloadOnceAndEmitsCreated(): Unit = runBlocking {
        val postBodies = CopyOnWriteArrayList<String>()
        val postCalls = AtomicInteger(0)
        val release = CountDownLatch(1)
        val createdSpace = spaceJson("new1", "Kyoto Trip", description = "Plan", tags = listOf("Travel", "Planning"))
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    val path = request.requestUrl?.encodedPath.orEmpty()
                    return when {
                        path == "/api/health" -> health()
                        path == "/api/auth/state" -> authState()
                        path == "/api/spaces/tags" -> MockResponse().setBody(tagsJson(emptyList()))
                        path == "/api/spaces/blueprints" -> MockResponse().setBody("""{"blueprints":[]}""")
                        path == "/api/spaces" && request.method == "POST" -> {
                            postBodies += request.body.readUtf8()
                            postCalls.incrementAndGet()
                            release.await(5, TimeUnit.SECONDS)
                            MockResponse().setBody(detailJson(createdSpace))
                        }
                        path == "/api/spaces" && request.method == "GET" -> MockResponse().setBody(listJson(emptyList()))
                        else -> MockResponse().setResponseCode(404)
                    }
                }
            }
            val url = server.url("/").toString().removeSuffix("/")
            val (session, spaces) = sessionFor(url)
            session.restore()
            withTimeout(5_000) { session.state.first { it.signedIn } }
            val vm = model(session, spaces)
            withTimeout(5_000) { vm.state.first { it.loaded } }
            vm.openNewSpace()
            withTimeout(5_000) { vm.newSpace.first { it.visible && !it.blueprintsLoading } }

            // A blank title is an inline error and never hits the network.
            vm.createSpace()
            assertNotNull(vm.newSpace.value.titleError)
            assertEquals(0, postCalls.get())

            vm.setNewTitle("  Kyoto Trip  ")
            vm.setNewDescription("  Plan  ")
            vm.setNewTagsInput("Travel, Planning, Travel, ")
            assertNull(vm.newSpace.value.titleError)
            val created = async(start = CoroutineStart.UNDISPATCHED) { withTimeout(5_000) { vm.created.first() } }
            withContext(mainThread) {
                vm.createSpace()
                vm.createSpace()
            }
            withTimeout(5_000) { while (postCalls.get() < 1) delay(10) }
            release.countDown()
            val space = created.await()
            assertEquals("new1", space.id)
            withTimeout(5_000) { vm.newSpace.first { !it.visible } }
            assertEquals(1, postCalls.get())
            val body = Json.parseToJsonElement(postBodies.single()).jsonObject
            assertEquals("Kyoto Trip", body["title"]?.jsonPrimitive?.content)
            assertEquals("Plan", body["description"]?.jsonPrimitive?.content)
            assertEquals(listOf("Travel", "Planning"), (body["tags"] as JsonArray).map { it.jsonPrimitive.content })
            assertFalse(body.containsKey("viewKind"))
            assertFalse(body.containsKey("blueprintId"))
            assertFalse(body.containsKey("pairedAgentId"))
            withTimeout(5_000) { spaces.state.first { state -> state.spaces.any { it.id == "new1" } } }
        }
    }

    @Test
    fun createBlankCanvasSendsCanvasViewKind() = runBlocking {
        val postBodies = CopyOnWriteArrayList<String>()
        val createdSpace = spaceJson("new2", "Canvas notes", viewKind = "canvas")
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    val path = request.requestUrl?.encodedPath.orEmpty()
                    return when {
                        path == "/api/health" -> health()
                        path == "/api/auth/state" -> authState()
                        path == "/api/spaces/tags" -> MockResponse().setBody(tagsJson(emptyList()))
                        path == "/api/spaces/blueprints" -> MockResponse().setBody("""{"blueprints":[]}""")
                        path == "/api/spaces" && request.method == "POST" -> {
                            postBodies += request.body.readUtf8()
                            MockResponse().setBody(detailJson(createdSpace))
                        }
                        path == "/api/spaces" && request.method == "GET" -> MockResponse().setBody(listJson(emptyList()))
                        else -> MockResponse().setResponseCode(404)
                    }
                }
            }
            val url = server.url("/").toString().removeSuffix("/")
            val (session, spaces) = sessionFor(url)
            session.restore()
            withTimeout(5_000) { session.state.first { it.signedIn } }
            val vm = model(session, spaces)
            withTimeout(5_000) { vm.state.first { it.loaded } }
            vm.openNewSpace()
            withTimeout(5_000) { vm.newSpace.first { it.visible && !it.blueprintsLoading } }
            vm.selectStarter(SpaceStarter.BlankCanvas)
            vm.setNewTitle("Canvas notes")
            val created = async(start = CoroutineStart.UNDISPATCHED) { withTimeout(5_000) { vm.created.first() } }
            vm.createSpace()
            assertEquals("new2", created.await().id)
            val body = Json.parseToJsonElement(postBodies.single()).jsonObject
            assertEquals("canvas", body["viewKind"]?.jsonPrimitive?.content)
            assertFalse(body.containsKey("blueprintId"))
            assertFalse(body.containsKey("tags"))
        }
    }

    @Test
    fun creatingFromABlueprintSendsBlueprintIdAndAppliesItsDefaults() = runBlocking {
        val postBodies = CopyOnWriteArrayList<String>()
        val createdSpace = spaceJson("new3", "Team board")
        val blueprints = listOf(
            blueprintJson("bp-trip", "builtin", "Trip planner", "Plan a trip", tags = listOf("Travel")),
            blueprintJson("bp-board", "skill", "Kanban (Canvas)", "Track cards", viewKind = "canvas", tags = listOf("Work", "Team")),
        )
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    val path = request.requestUrl?.encodedPath.orEmpty()
                    return when {
                        path == "/api/health" -> health()
                        path == "/api/auth/state" -> authState()
                        path == "/api/spaces/tags" -> MockResponse().setBody(tagsJson(emptyList()))
                        path == "/api/spaces/blueprints" -> MockResponse().setBody("""{"blueprints":[${blueprints.joinToString(",")}]}""")
                        path == "/api/spaces" && request.method == "POST" -> {
                            postBodies += request.body.readUtf8()
                            MockResponse().setBody(detailJson(createdSpace))
                        }
                        path == "/api/spaces" && request.method == "GET" -> MockResponse().setBody(listJson(emptyList()))
                        else -> MockResponse().setResponseCode(404)
                    }
                }
            }
            val url = server.url("/").toString().removeSuffix("/")
            val (session, spaces) = sessionFor(url)
            session.restore()
            withTimeout(5_000) { session.state.first { it.signedIn } }
            val vm = model(session, spaces)
            withTimeout(5_000) { vm.state.first { it.loaded } }
            vm.openNewSpace()
            withTimeout(5_000) { vm.newSpace.first { it.visible && !it.blueprintsLoading && it.blueprints.size == 2 } }
            vm.selectStarter(SpaceStarter.Blueprint("bp-board"))
            assertEquals("Kanban", vm.newSpace.value.title)
            assertEquals("Track cards", vm.newSpace.value.description)
            assertEquals("Work, Team", vm.newSpace.value.tagsInput)
            vm.setNewTitle("  Team board  ")
            val created = async(start = CoroutineStart.UNDISPATCHED) { withTimeout(5_000) { vm.created.first() } }
            vm.createSpace()
            assertEquals("new3", created.await().id)
            val body = Json.parseToJsonElement(postBodies.single()).jsonObject
            assertEquals("Team board", body["title"]?.jsonPrimitive?.content)
            assertEquals("bp-board", body["blueprintId"]?.jsonPrimitive?.content)
            assertEquals("Track cards", body["description"]?.jsonPrimitive?.content)
            assertEquals(listOf("Work", "Team"), (body["tags"] as JsonArray).map { it.jsonPrimitive.content })
            assertFalse(body.containsKey("viewKind"))
        }
    }

    @Test
    fun aFailedShelfDoesNotShowTheRowsOfTheOneBefore(): Unit = runBlocking {
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse = when (request.requestUrl?.encodedPath) {
                    "/api/health" -> health()
                    "/api/auth/state" -> authState()
                    "/api/spaces/tags" -> MockResponse().setBody(tagsJson(emptyList()))
                    "/api/spaces" ->
                        if (request.requestUrl?.queryParameter("status") == "archived") MockResponse().setResponseCode(503)
                        else MockResponse().setBody(listJson(listOf(spaceJson("s1", "Trip"))))
                    else -> MockResponse().setResponseCode(404)
                }
            }
            val (session, spaces) = sessionFor(server.url("/").toString().removeSuffix("/"))
            session.restore()
            withTimeout(5_000) { session.state.first { it.signedIn } }
            val vm = model(session, spaces)
            withTimeout(5_000) { vm.state.first { it.loaded && it.spaces.isNotEmpty() } }

            vm.setShelf(SpaceShelf.Archived)
            val failed = withTimeout(5_000) { vm.state.first { it.shelf == SpaceShelf.Archived && it.error != null } }
            assertEquals(emptyList<String>(), failed.visibleSpaces.map { it.id })
        }
    }
}
