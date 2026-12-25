package dev.rei.android.data

import dev.rei.android.di.AppDispatchers
import java.time.LocalDate
import java.time.LocalTime
import java.time.ZoneId
import java.time.ZonedDateTime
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
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonPrimitive
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class SpacesRepositoryTest {
    private val mainThread = Executors.newSingleThreadExecutor().asCoroutineDispatcher()
    private val dispatchers = AppDispatchers(io = Dispatchers.IO, default = Dispatchers.Default, main = mainThread)

    @Before
    fun setUp() {
        Dispatchers.setMain(mainThread)
    }

    @After
    fun tearDown() {
        Dispatchers.resetMain()
        mainThread.close()
    }

    private class FakeCredentials(initial: SavedConnection? = null) : CredentialsGateway {
        @Volatile var current: SavedConnection? = initial
        override fun load(): SavedConnection? = current
        override fun save(serverUrl: String, token: String?) {
            current = SavedConnection(serverUrl, token)
        }
        override fun clear() {
            current = null
        }
    }

    private fun json(body: String): MockResponse =
        MockResponse().setHeader("Content-Type", "application/json").setBody(body)

    private fun sse(body: String): MockResponse =
        MockResponse().setHeader("Content-Type", "text/event-stream").setBody(body)

    private fun event(type: String, data: String): String = "event: $type\ndata: $data\n\n"

    private fun summaryJson(
        id: String,
        pinned: Boolean = false,
        pinScheduleJson: String? = null,
        status: String = "active",
        trashedAt: Long? = null,
        updatedAt: Long = 1000L,
    ): String {
        val schedule = pinScheduleJson?.let { JsonPrimitive(it).toString() } ?: "null"
        val trashed = trashedAt?.toString() ?: "null"
        return """{"id":"$id","title":"$id","description":"","tags":[],"status":"$status","pinned":$pinned,"pinScheduleJson":$schedule,"viewKind":"a2ui","canvasAllowCdn":false,"canvasCdnHosts":[],"revision":1,"lastViewedRevision":1,"hasUnreadChanges":false,"taint":[],"pairedAgentId":null,"pairedSessionId":null,"createdAt":1,"updatedAt":$updatedAt,"trashedAt":$trashed}"""
    }

    private fun listJson(vararg spaces: String, trashedCount: Int = 0): String =
        """{"spaces":[${spaces.joinToString(",")}],"trashedCount":$trashedCount}"""

    private fun epoch(date: LocalDate, hour: Int, minute: Int = 0): Long =
        ZonedDateTime.of(date, LocalTime.of(hour, minute), ZoneId.of("UTC")).toInstant().toEpochMilli()

    @Test
    fun signInRefreshesActiveSpacesInPinnedThenUpdatedOrder() = runBlocking {
        MockWebServer().use { server ->
            val unpinnedNewest = summaryJson("unpinned-new", updatedAt = 4000)
            val pinnedOlder = summaryJson("pinned-old", pinned = true, updatedAt = 1000)
            val pinnedNewest = summaryJson("pinned-new", pinned = true, updatedAt = 3000)
            val listCalls = AtomicInteger()
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse = when (request.requestUrl?.encodedPath) {
                    "/api/health" -> json("""{"ok":true,"protocolVersion":3,"minClientProtocol":3}""")
                    "/api/auth/state" -> json("""{"setupRequired":false,"signedIn":true,"totpEnabled":false}""")
                    "/api/spaces" -> {
                        listCalls.incrementAndGet()
                        json(listJson(unpinnedNewest, pinnedOlder, pinnedNewest, trashedCount = 2))
                    }
                    else -> MockResponse().setResponseCode(404)
                }
            }
            val url = server.url("/").toString().removeSuffix("/")
            val scope = CoroutineScope(SupervisorJob() + mainThread)
            val session = SessionRepository(scope, FakeCredentials(SavedConnection(url, "tok")), dispatchers, autoRestore = false)
            val spaces = SpacesRepository(scope, session, dispatchers)
            try {
                session.restore()
                withTimeout(5_000) { session.state.first { it.signedIn } }
                val state = withTimeout(5_000) { spaces.state.first { it.loaded } }
                assertEquals(listOf("pinned-new", "pinned-old", "unpinned-new"), state.spaces.map(SpaceSummary::id))
                assertEquals(2, state.trashedCount)
                assertFalse(state.loading)
                assertNull(state.error)
                assertEquals(1, listCalls.get())

                val requests = List(3) { server.takeRequest(5, TimeUnit.SECONDS)!! }
                assertEquals(
                    setOf("/api/health", "/api/auth/state", "/api/spaces"),
                    requests.mapNotNull { it.requestUrl?.encodedPath }.toSet(),
                )
                val listRequest = requests.first { it.requestUrl?.encodedPath == "/api/spaces" }
                assertEquals("GET", listRequest.method)
                assertEquals("active", listRequest.requestUrl?.queryParameter("status"))
                assertNull(listRequest.requestUrl?.queryParameter("q"))
                assertNull(listRequest.requestUrl?.queryParameter("tag"))
                assertEquals("Bearer tok", listRequest.getHeader("Authorization"))
            } finally {
                scope.cancel()
            }
        }
    }

    @Test
    fun pinnedSpacesFiltersActivePinsByTheirSchedule() = runBlocking {
        MockWebServer().use { server ->
            val always = summaryJson("always", pinned = true, updatedAt = 6000)
            val monday = summaryJson(
                "monday",
                pinned = true,
                pinScheduleJson = """{"days":[1],"timeZone":"UTC"}""",
                updatedAt = 5000,
            )
            val daytime = summaryJson(
                "daytime",
                pinned = true,
                pinScheduleJson = """{"startTime":"09:00","endTime":"17:00","timeZone":"UTC"}""",
                updatedAt = 4000,
            )
            val unpinned = summaryJson("unpinned", pinned = false, updatedAt = 3000)
            val archived = summaryJson("archived", pinned = true, status = "archived", updatedAt = 2000)
            val trashed = summaryJson("trashed", pinned = true, trashedAt = 1234, updatedAt = 1000)
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse = when (request.requestUrl?.encodedPath) {
                    "/api/health" -> json("""{"ok":true,"protocolVersion":3,"minClientProtocol":3}""")
                    "/api/auth/state" -> json("""{"setupRequired":false,"signedIn":true,"totpEnabled":false}""")
                    "/api/spaces" -> json(listJson(always, monday, daytime, unpinned, archived, trashed))
                    else -> MockResponse().setResponseCode(404)
                }
            }
            val url = server.url("/").toString().removeSuffix("/")
            val scope = CoroutineScope(SupervisorJob() + mainThread)
            val session = SessionRepository(scope, FakeCredentials(SavedConnection(url, "tok")), dispatchers, autoRestore = false)
            val spaces = SpacesRepository(scope, session, dispatchers)
            try {
                session.restore()
                withTimeout(5_000) { session.state.first { it.signedIn } }
                withTimeout(5_000) { spaces.state.first { it.loaded } }
                val mondayNoon = epoch(LocalDate.of(2026, 3, 16), 12)
                assertEquals(listOf("always", "monday", "daytime"), spaces.pinnedSpaces(mondayNoon).map(SpaceSummary::id))
                val mondayEvening = epoch(LocalDate.of(2026, 3, 16), 18)
                assertEquals(listOf("always", "monday"), spaces.pinnedSpaces(mondayEvening).map(SpaceSummary::id))
                val tuesdayNoon = epoch(LocalDate.of(2026, 3, 17), 12)
                assertEquals(listOf("always", "daytime"), spaces.pinnedSpaces(tuesdayNoon).map(SpaceSummary::id))
                assertTrue(spaces.hasScheduledPins())
            } finally {
                scope.cancel()
            }
        }
    }

    @Test
    fun globalSnapshotAndSpacesChangedRefreshTheActiveList() = runBlocking {
        val releaseSnapshot = CountDownLatch(1)
        val releaseSpacesChanged = CountDownLatch(1)
        val spacesRequests = AtomicInteger()
        val streamRequests = AtomicInteger()
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse = when (request.requestUrl?.encodedPath) {
                    "/api/health" -> json("""{"ok":true,"protocolVersion":3,"minClientProtocol":3}""")
                    "/api/auth/state" -> json("""{"setupRequired":false,"signedIn":true,"totpEnabled":false}""")
                    "/api/spaces" -> {
                        val call = spacesRequests.incrementAndGet()
                        val id = when (call) {
                            1 -> "initial"
                            2 -> "after-snapshot"
                            else -> "after-spaces-changed"
                        }
                        json(listJson(summaryJson(id)))
                    }
                    "/api/stream" -> {
                        val call = streamRequests.incrementAndGet()
                        when (call) {
                            1 -> {
                                releaseSnapshot.await(10, TimeUnit.SECONDS)
                                sse(
                                    event(
                                        "snapshot",
                                        """{"defaultAgentId":"a","agents":[{"id":"a","name":"Assistant","homeSessionId":"home"}],"sessions":[]}""",
                                    ),
                                )
                            }
                            2 -> {
                                releaseSpacesChanged.await(10, TimeUnit.SECONDS)
                                sse(event("spaces.changed", """{"spaceId":"after-snapshot"}"""))
                            }
                            else -> sse(": ping\n\n")
                        }
                    }
                    else -> MockResponse().setResponseCode(404)
                }
            }
            val url = server.url("/").toString().removeSuffix("/")
            val scope = CoroutineScope(SupervisorJob() + mainThread)
            val session = SessionRepository(scope, FakeCredentials(SavedConnection(url, "tok")), dispatchers, autoRestore = false)
            val spaces = SpacesRepository(scope, session, dispatchers)
            try {
                session.foreground(true)
                session.restore()
                withTimeout(5_000) { session.state.first { it.signedIn } }
                withTimeout(5_000) {
                    spaces.state.first { state -> state.loaded && state.spaces.map(SpaceSummary::id) == listOf("initial") }
                }
                assertEquals(1, spacesRequests.get())

                releaseSnapshot.countDown()
                withTimeout(5_000) {
                    spaces.state.first { state ->
                        state.loaded && state.spaces.map(SpaceSummary::id) == listOf("after-snapshot")
                    }
                }
                assertEquals(2, spacesRequests.get())

                releaseSpacesChanged.countDown()
                val refreshed = withTimeout(5_000) {
                    spaces.state.first { state ->
                        state.loaded && state.spaces.map(SpaceSummary::id) == listOf("after-spaces-changed")
                    }
                }
                assertEquals(3, spacesRequests.get())
                assertFalse(refreshed.loading)
                assertTrue(streamRequests.get() >= 2)
            } finally {
                releaseSnapshot.countDown()
                releaseSpacesChanged.countDown()
                scope.cancel()
            }
        }
    }

    @Test
    fun disconnectResetsSpacesAndStopsScheduledPins() = runBlocking {
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse = when (request.requestUrl?.encodedPath) {
                    "/api/health" -> json("""{"ok":true,"protocolVersion":3,"minClientProtocol":3}""")
                    "/api/auth/state" -> json("""{"setupRequired":false,"signedIn":true,"totpEnabled":false}""")
                    "/api/spaces" -> json(
                        listJson(
                            summaryJson(
                                "pinned",
                                pinned = true,
                                pinScheduleJson = """{"days":[1],"timeZone":"UTC"}""",
                            ),
                            trashedCount = 3,
                        ),
                    )
                    "/api/auth/logout" -> json("""{"ok":true}""")
                    else -> MockResponse().setResponseCode(404)
                }
            }
            val url = server.url("/").toString().removeSuffix("/")
            val scope = CoroutineScope(SupervisorJob() + mainThread)
            val session = SessionRepository(scope, FakeCredentials(SavedConnection(url, "tok")), dispatchers, autoRestore = false)
            val spaces = SpacesRepository(scope, session, dispatchers)
            try {
                session.restore()
                withTimeout(5_000) { session.state.first { it.signedIn } }
                val loaded = withTimeout(5_000) { spaces.state.first { it.loaded } }
                assertEquals(listOf("pinned"), loaded.spaces.map(SpaceSummary::id))
                assertEquals(3, loaded.trashedCount)
                assertTrue(spaces.hasScheduledPins())

                val initialPaths = List(3) { server.takeRequest(5, TimeUnit.SECONDS)!! }
                    .mapNotNull { it.requestUrl?.encodedPath }.toSet()
                assertEquals(setOf("/api/health", "/api/auth/state", "/api/spaces"), initialPaths)

                session.disconnect()
                withTimeout(5_000) { session.state.first { !it.signedIn } }
                val reset = withTimeout(5_000) {
                    spaces.state.first { state -> state.spaces.isEmpty() && !state.loaded && !state.loading }
                }
                assertEquals(0, reset.trashedCount)
                assertNull(reset.error)
                assertFalse(spaces.hasScheduledPins())
                assertTrue(spaces.pinnedSpaces(epoch(LocalDate.of(2026, 3, 16), 12)).isEmpty())

                val logout = server.takeRequest(5, TimeUnit.SECONDS)
                assertEquals("POST", logout?.method)
                assertEquals("/api/auth/logout", logout?.requestUrl?.encodedPath)
            } finally {
                scope.cancel()
            }
        }
    }

    @Test
    fun offlineLaunchHydratesActiveSpacesFromCache() = runBlocking {
        val cache = dev.rei.android.data.offline.FakeOfflineReadCache()
        val space = SpaceSummary(
            id = "sp1",
            title = "Cached",
            description = "",
            tags = listOf("notes"),
            status = SpaceStatus.Active,
            pinned = true,
            pinScheduleJson = null,
            viewKind = SpaceViewKind.A2ui,
            canvasAllowCdn = false,
            canvasCdnHosts = emptyList(),
            revision = 2,
            lastViewedRevision = 2,
            hasUnreadChanges = false,
            taint = emptyList(),
            pairedAgentId = null,
            pairedSessionId = null,
            createdAt = 1L,
            updatedAt = 2L,
            trashedAt = null,
        )
        cache.cacheSpaces("active", listOf(space))
        val scope = CoroutineScope(SupervisorJob() + mainThread)
        val session = SessionRepository(
            scope,
            FakeCredentials(SavedConnection("http://127.0.0.1:1", "tok")),
            dispatchers,
            isNetworkAvailable = { false },
            autoRestore = false,
        )
        val spaces = SpacesRepository(scope, session, dispatchers, offlineStore = cache)
        try {
            session.restore()
            withTimeout(5_000) { session.state.first { it.signedIn && it.offline } }
            val hydrated = withTimeout(5_000) { spaces.state.first { it.loaded } }
            assertEquals(listOf("sp1"), hydrated.spaces.map(SpaceSummary::id))
            assertNull(hydrated.error)
        } finally {
            scope.cancel()
        }
    }
}
