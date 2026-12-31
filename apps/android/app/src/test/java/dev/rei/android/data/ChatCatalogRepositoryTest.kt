package dev.rei.android.data

import android.content.SharedPreferences
import dev.rei.android.di.AppDispatchers
import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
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
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class ChatCatalogRepositoryTest {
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

    private class InMemoryPreferences : SharedPreferences {
        val data: MutableMap<String, Any?> = Collections.synchronizedMap(linkedMapOf())
        override fun getAll(): MutableMap<String, *> = data.toMutableMap()
        override fun getString(key: String?, defValue: String?): String? = (data[key] as? String) ?: defValue
        override fun getStringSet(key: String?, defValues: MutableSet<String>?): MutableSet<String>? = defValues
        override fun getInt(key: String?, defValue: Int): Int = (data[key] as? Int) ?: defValue
        override fun getLong(key: String?, defValue: Long): Long = (data[key] as? Long) ?: defValue
        override fun getFloat(key: String?, defValue: Float): Float = (data[key] as? Float) ?: defValue
        override fun getBoolean(key: String?, defValue: Boolean): Boolean = (data[key] as? Boolean) ?: defValue
        override fun contains(key: String?): Boolean = data.containsKey(key)
        override fun edit(): SharedPreferences.Editor = object : SharedPreferences.Editor {
            private val pending = linkedMapOf<String, Any?>()
            private var cleared = false
            override fun putString(key: String?, value: String?) = apply { if (key != null) pending[key] = value }
            override fun putStringSet(key: String?, values: MutableSet<String>?) = apply { }
            override fun putInt(key: String?, value: Int) = apply { if (key != null) pending[key] = value }
            override fun putLong(key: String?, value: Long) = apply { if (key != null) pending[key] = value }
            override fun putFloat(key: String?, value: Float) = apply { if (key != null) pending[key] = value }
            override fun putBoolean(key: String?, value: Boolean) = apply { if (key != null) pending[key] = value }
            override fun remove(key: String?) = apply { if (key != null) pending[key] = null }
            override fun clear() = apply { cleared = true }
            override fun commit(): Boolean { apply(); return true }
            override fun apply() {
                synchronized(data) {
                    if (cleared) data.clear()
                    for ((k, v) in pending) if (v == null) data.remove(k) else data[k] = v
                }
            }
        }
        override fun registerOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) = Unit
        override fun unregisterOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) = Unit
    }

    private class FakeCredentials(@Volatile var saved: SavedConnection? = null) : CredentialsGateway {
        override fun load(): SavedConnection? = saved
        override fun save(serverUrl: String, token: String?) { saved = SavedConnection(serverUrl, token) }
        override fun clear() { saved = null }
    }

    private fun sessionJson(id: String, title: String, pinned: Boolean = false) =
        """{"id":"$id","agentId":"a1","origin":"user","pinned":$pinned,"title":"$title","status":"idle","preview":"","parentSessionId":null,"forkedFrom":null,"depth":0,"profile":"standard","taint":[],"pendingApprovals":0,"unread":0,"browser":null,"createdAt":1,"updatedAt":2}"""

    @Test
    fun mutationsDoNotBlockBehindInFlightCatalogLoadAndDeleteClearsDrafts() = runBlocking {
        val listStarted = CountDownLatch(1)
        val releaseList = CountDownLatch(1)
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse = when (request.requestUrl?.encodedPath) {
                    "/api/health" -> MockResponse().setBody("""{"ok":true,"protocolVersion":3,"minClientProtocol":3}""")
                    "/api/auth/state" -> MockResponse().setBody("""{"setupRequired":false,"signedIn":true,"totpEnabled":false}""")
                    "/api/sessions" -> when (request.method) {
                        "GET" -> {
                            listStarted.countDown()
                            releaseList.await(5, TimeUnit.SECONDS)
                            MockResponse().setBody("""{"sessions":[${sessionJson("s1", "First")}],"nextCursor":null}""")
                        }
                        "POST" -> MockResponse().setBody("""{"session":${sessionJson("s2", "Created")}}""")
                        else -> MockResponse().setResponseCode(404)
                    }
                    "/api/sessions/s2" -> when (request.method) {
                        "PATCH" -> MockResponse().setBody("""{"session":${sessionJson("s2", "Pinned", pinned = true)}}""")
                        "DELETE" -> MockResponse().setBody("""{"ok":true}""")
                        else -> MockResponse().setResponseCode(404)
                    }
                    else -> MockResponse().setResponseCode(404)
                }
            }
            val url = server.url("/").toString().removeSuffix("/")
            val creds = FakeCredentials(SavedConnection(url, "tok"))
            val prefs = InMemoryPreferences()
            val scope = CoroutineScope(SupervisorJob() + mainThread)
            val session = SessionRepository(scope, creds, dispatchers, autoRestore = false)
            val catalog = ChatCatalogRepository(scope, session, prefs, dispatchers)

            session.restore()
            withTimeout(5_000) { session.state.first { it.signedIn } }

            // Start a slow refreshChats() that blocks on releaseList.
            // Dispatch the UI action on main, where the catalog processes the sign-in first.
            withContext(mainThread) { catalog.refreshChats() }
            assertTrue(listStarted.await(5, TimeUnit.SECONDS))

            // newChat() must proceed without waiting for refreshChats() to finish.
            catalog.newChat()
            val createdState = withTimeout(5_000) { catalog.state.first { it.sessionId == "s2" } }
            assertTrue(createdState.sessions.any { it.id == "s2" })

            releaseList.countDown()
            withTimeout(5_000) { catalog.state.first { !it.loading } }

            // Save a draft for s2 and then delete s2; both s2 and its draft keys must disappear.
            prefs.edit().putString("draft:$url:s2", "unsent text").apply()
            catalog.pinChat("s2", true)
            withTimeout(5_000) { catalog.state.first { s -> s.sessions.any { it.id == "s2" && it.pinned } } }

            catalog.deleteChat("s2", deleteForks = false)
            val deletedState = withTimeout(5_000) { catalog.state.first { s -> s.sessions.none { it.id == "s2" } } }
            assertNull(deletedState.sessionId)
            assertNull(prefs.getString("draft:$url:s2", null))
            scope.cancel()
        }
    }

    @Test
    fun signOutEndsTheAccountAndResetsCatalog() = runBlocking {
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse = when (request.requestUrl?.encodedPath) {
                    "/api/health" -> MockResponse().setBody("""{"ok":true,"protocolVersion":3,"minClientProtocol":3}""")
                    "/api/auth/state" -> MockResponse().setBody("""{"setupRequired":false,"signedIn":true,"totpEnabled":false}""")
                    "/api/auth/logout" -> MockResponse().setBody("""{"ok":true}""")
                    else -> MockResponse().setResponseCode(404)
                }
            }
            val url = server.url("/").toString().removeSuffix("/")
            val creds = FakeCredentials(SavedConnection(url, "tok"))
            val prefs = InMemoryPreferences()
            val scope = CoroutineScope(SupervisorJob() + mainThread)
            var ended: Boolean? = null
            val session = SessionRepository(scope, creds, dispatchers, onAccountCleared = { ended = it }, autoRestore = false)
            val catalog = ChatCatalogRepository(scope, session, prefs, dispatchers)

            session.restore()
            withTimeout(5_000) { session.state.first { it.signedIn } }
            withContext(mainThread) { catalog.openChat("chat-1") }
            withTimeout(5_000) { catalog.state.first { it.sessionId == "chat-1" } }
            assertEquals("chat-1", prefs.getString("last:$url", null))

            session.disconnect()
            withTimeout(5_000) { session.state.first { !it.signedIn } }
            val resetState = withTimeout(5_000) { catalog.state.first { it.sessionId == null } }
            assertFalse(resetState.historyLoaded)
            assertEquals(true, ended)
            scope.cancel()
        }
    }

    @Test
    fun clearingHomeWaitsForTheReplacementAndIgnoresDelayedCatalogEvents() = runBlocking {
        val deleteStarted = AtomicBoolean(false)
        val releaseDelete = CountDownLatch(1)
        val replayStale = AtomicBoolean(false)
        val attempts = AtomicInteger()
        val old = sessionJson("home", "Old Home").replace("\"user\"", "\"home\"")
        val fresh = sessionJson("fresh", "Fresh Home").replace("\"user\"", "\"home\"")
        val fork = sessionJson("fork", "Branch").replace(""""forkedFrom":null""", """"forkedFrom":{"sessionId":"home","messageId":"m1"}""")
        val separate = sessionJson("separate", "Separate")
        fun agent(homeId: String) = """{"id":"a1","name":"Planner","homeSessionId":"$homeId"}"""
        fun snapshot(homeId: String, sessions: String) =
            """{"defaultAgentId":"a1","agents":[${agent(homeId)}],"sessions":[$sessions]}"""
        fun event(name: String, json: String) = "id: 1\nevent: $name\ndata: $json\n\n"

        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse = when (request.requestUrl?.encodedPath) {
                    "/api/health" -> MockResponse().setBody("""{"ok":true,"protocolVersion":3,"minClientProtocol":3}""")
                    "/api/auth/state" -> MockResponse().setBody("""{"setupRequired":false,"signedIn":true,"totpEnabled":false}""")
                    "/api/agents" -> MockResponse().setBody("""{"agents":[${agent("home")}]}""")
                    "/api/stream" -> {
                        val body = when {
                            replayStale.get() -> event("snapshot", snapshot("home", "$old,$fork,$separate,$fresh")) +
                                event("agent.upserted", """{"agent":${agent("home")}}""") +
                                event("session.upserted", """{"session":$old}""") +
                                event("session.upserted", """{"session":$fork}""") +
                                event("session.upserted", """{"session":${sessionJson("separate", "Separate", pinned = true)}}""")
                            deleteStarted.get() -> event("agent.upserted", """{"agent":${agent("fresh")}}""") +
                                event("session.upserted", """{"session":$fresh}""") +
                                event("session.removed", """{"sessionId":"home"}""")
                            else -> event("snapshot", snapshot("home", "$old,$fork,$separate"))
                        }
                        MockResponse().setHeader("Content-Type", "text/event-stream").setBody(body)
                    }
                    "/api/sessions/home" -> {
                        if (request.method != "DELETE" || request.requestUrl?.queryParameter("clearHome") != "1") {
                            MockResponse().setResponseCode(400)
                        } else if (attempts.incrementAndGet() == 1) {
                            MockResponse().setResponseCode(503).setBody("""{"error":{"code":"unavailable","message":"Retry."}}""")
                        } else if (request.requestUrl?.queryParameter("withForks") != "1") {
                            MockResponse().setResponseCode(400)
                        } else {
                            deleteStarted.set(true)
                            releaseDelete.await(8, TimeUnit.SECONDS)
                            MockResponse().setBody("""{"ok":true,"homeSessionId":"fresh"}""")
                        }
                    }
                    else -> MockResponse().setResponseCode(404)
                }
            }
            val url = server.url("/").toString().removeSuffix("/")
            val preferences = InMemoryPreferences()
            val scope = CoroutineScope(SupervisorJob() + mainThread)
            val session = SessionRepository(scope, FakeCredentials(SavedConnection(url, "tok")), dispatchers, autoRestore = false)
            val catalog = ChatCatalogRepository(scope, session, preferences, dispatchers)
            try {
                session.restore()
                withTimeout(5_000) { session.state.first { it.signedIn } }
                withContext(mainThread) { session.foreground(true) }
                val initial = withTimeout(5_000) { catalog.state.first { it.sessionId == "home" } }
                val home = initial.sessions.first { it.id == "home" }
                preferences.edit().putString("draft:$url:home", "Home draft")
                    .putString("draft:$url:fork", "Branch draft").putString("draft:$url:separate", "Separate draft").apply()
                val failure = withContext(mainThread) {
                    runCatching { catalog.clearHomeChat(home, emptySet()) }.exceptionOrNull()
                }
                assertEquals(503, (failure as? ReiApiException)?.status)
                assertEquals("home", catalog.state.value.sessionId)
                assertEquals("Home draft", preferences.getString("draft:$url:home", null))

                val clearing = async(mainThread) { catalog.clearHomeChat(home, setOf("fork")) }
                val pending = withTimeout(5_000) { catalog.state.first { "home" in it.removedSessionIds } }
                assertEquals("home", pending.sessionId)
                assertFalse(withContext(mainThread) { catalog.closeUnavailableChat("home") })
                releaseDelete.countDown()
                assertEquals("fresh", withTimeout(5_000) { clearing.await() })

                replayStale.set(true)
                val settled = withTimeout(5_000) {
                    catalog.state.first { state -> state.sessions.any { it.id == "separate" && it.pinned } }
                }
                assertEquals("fresh", settled.sessionId)
                assertEquals("fresh", settled.agents.single().homeSessionId)
                assertEquals(setOf("fresh", "separate"), settled.sessions.map(Session::id).toSet())
                assertEquals("fresh", preferences.getString("last:$url", null))
                assertNull(preferences.getString("draft:$url:home", null))
                assertNull(preferences.getString("draft:$url:fork", null))
                assertEquals("Separate draft", preferences.getString("draft:$url:separate", null))

                withContext(mainThread) {
                    catalog.openChat("separate")
                    catalog.openChat("fork")
                    assertEquals("separate", catalog.state.value.sessionId)
                    catalog.selectAgent(initial.agents.single())
                    assertEquals("fresh", catalog.state.value.sessionId)
                }
            } finally {
                releaseDelete.countDown()
                scope.cancel()
            }
        }
    }

    @Test
    fun offlineLaunchHydratesAgentsAndSessionsFromCache() = runBlocking {
        val cache = dev.rei.android.data.offline.FakeOfflineReadCache()
        val cachedAgent = ChatAgent("a1", "Rei", "home-1")
        val cachedSession = Session("home-1", "a1", "Home", "hi", "home", "idle", 0, updatedAt = 10L)
        cache.cacheChatCatalog(listOf(cachedAgent), "a1", listOf(cachedSession), replaceSessions = true)
        val creds = FakeCredentials(SavedConnection("http://127.0.0.1:1", "tok"))
        val prefs = InMemoryPreferences()
        val scope = CoroutineScope(SupervisorJob() + mainThread)
        val session = SessionRepository(scope, creds, dispatchers, isNetworkAvailable = { false }, autoRestore = false)
        val catalog = ChatCatalogRepository(scope, session, prefs, dispatchers, offlineStore = cache)

        session.restore()
        withTimeout(5_000) { session.state.first { it.signedIn && it.offline } }
        val hydrated = withTimeout(5_000) { catalog.state.first { it.historyLoaded && it.sessionId == "home-1" } }
        assertEquals(listOf(cachedAgent), hydrated.agents)
        assertEquals(listOf(cachedSession), hydrated.sessions)
        assertEquals("a1", hydrated.selectedAgentId)
        scope.cancel()
    }

    @Test
    fun draftsStayWhenTheServerEndsTheSession() = runBlocking {
        val url = "http://127.0.0.1:1"
        val prefs = InMemoryPreferences()
        prefs.edit().putString("draft:$url:home", "Half a thought").apply()
        val scope = CoroutineScope(SupervisorJob() + mainThread)
        val session = SessionRepository(
            scope, FakeCredentials(SavedConnection(url, "tok")), dispatchers, isNetworkAvailable = { false }, autoRestore = false,
        )
        val catalog = ChatCatalogRepository(scope, session, prefs, dispatchers)
        session.restore()
        withTimeout(5_000) { session.state.first { it.signedIn } }

        for (status in listOf(401, 426)) {
            session.reportFailure(ReiApiException(status, "signed_out", "Signed out"))
            withTimeout(5_000) { session.state.first { !it.signedIn } }
            withContext(mainThread) { assertNull(catalog.state.value.sessionId) }
            assertEquals("Half a thought", prefs.getString("draft:$url:home", null))
            session.restore()
        }
        scope.cancel()
    }

    @Test
    fun coldStartWithResolvingNotificationOpensNotifiedChatDirectlyAndUpsertsPrefetchMetadata() = runBlocking {
        val cache = dev.rei.android.data.offline.FakeOfflineReadCache()
        val cachedAgent = ChatAgent("a1", "Rei", "home-1")
        val home = Session("home-1", "a1", "Home", "hi", "home", "idle", 0, updatedAt = 10L)
        val notified = Session("notif-1", "a1", "Old Title", "old", "user", "idle", 1, updatedAt = 20L)
        cache.cacheChatCatalog(listOf(cachedAgent), "a1", listOf(home, notified), replaceSessions = true)
        val prefs = InMemoryPreferences()
        val gate = kotlinx.coroutines.CompletableDeferred<dev.rei.android.NotificationTarget?>()
        val scope = CoroutineScope(SupervisorJob() + mainThread)
        val field = Class.forName("sun.misc.Unsafe").getDeclaredField("theUnsafe").apply { isAccessible = true }
        val unsafe = field.get(null)
        val intent = unsafe.javaClass.getMethod("allocateInstance", Class::class.java)
            .invoke(unsafe, android.content.Intent::class.java) as android.content.Intent
        val creds = FakeCredentials()
        val session = SessionRepository(
            scope = scope,
            credentials = creds,
            dispatchers = dispatchers,
            isNetworkAvailable = { false },
            isNotificationIntent = { true },
            openNotificationIntent = { gate.await() },
            autoRestore = false,
        )
        MockWebServer().use { server ->
            val mockUrl = server.url("/").toString().removeSuffix("/")
            creds.saved = SavedConnection(mockUrl, "tok")
            prefs.edit().putString("last:$mockUrl", "home-1").apply()
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse = when (request.requestUrl?.encodedPath) {
                    "/api/sessions/notif-1" -> MockResponse().setHeader("Content-Type", "application/json").setBody(
                        """{"session":${sessionJson("notif-1", "Fresh Title")},"messages":[],"runs":[],"before":null,"live":null}""",
                    )
                    "/api/sessions/notif-1/trace" -> MockResponse().setHeader("Content-Type", "application/json").setBody("""{"runs":[],"next":null}""")
                    else -> MockResponse().setResponseCode(404)
                }
            }
            val prefetcher = NotificationPrefetcher(scope, cache, { session.currentApi }, creds, dispatchers = dispatchers)
            val catalog = ChatCatalogRepository(scope, session, prefs, dispatchers, offlineStore = cache, prefetcher = prefetcher)
            val openedIds = java.util.concurrent.CopyOnWriteArrayList<String>()
            val watcher = launch(mainThread, start = kotlinx.coroutines.CoroutineStart.UNDISPATCHED) {
                catalog.state.collect { state -> state.sessionId?.let { if (openedIds.lastOrNull() != it) openedIds += it } }
            }
            try {
                session.handleNotificationIntent(intent)
                session.restore()
                withTimeout(5_000) { session.state.first { it.signedIn && it.offline } }
                withTimeout(5_000) { catalog.state.first { it.historyLoaded } }
                // Must wait for the notification target instead of opening the saved last chat.
                assertNull(catalog.state.value.sessionId)

                gate.complete(dev.rei.android.NotificationTarget("notif-1", "m-7"))
                withTimeout(5_000) { catalog.state.first { it.sessionId == "notif-1" } }
                withTimeout(5_000) { session.messageTarget.first { it == dev.rei.android.MessageTarget("notif-1", "m-7") } }
                withTimeout(5_000) {
                    while (openedIds.lastOrNull() != "notif-1") kotlinx.coroutines.delay(10)
                }
                assertEquals(listOf("notif-1"), openedIds.toList())
                assertEquals(dev.rei.android.MessageTarget("notif-1", "m-7"), session.messageTarget.value)

                // Prefetch metadata updates upsert into the catalog.
                assertNotNull(withTimeout(5_000) { prefetcher.prefetch("notif-1", "m-7", expectedServerUrl = mockUrl) })
                val updated = withTimeout(5_000) {
                    catalog.state.first { s -> s.sessions.any { it.id == "notif-1" && it.title == "Fresh Title" } }
                }
                assertEquals("Fresh Title", updated.sessions.first { it.id == "notif-1" }.title)
            } finally {
                watcher.cancel()
                scope.cancel()
            }
        }
    }
}
