package dev.rei.android.feature.chat

import android.content.SharedPreferences
import androidx.lifecycle.viewModelScope
import dev.rei.android.NotificationTarget
import dev.rei.android.data.ChatCatalogRepository
import dev.rei.android.data.CredentialsGateway
import dev.rei.android.data.NotificationPrefetcher
import dev.rei.android.data.ReiApi
import dev.rei.android.data.SavedConnection
import dev.rei.android.data.SessionRepository
import dev.rei.android.data.offline.FakeOfflineReadCache
import dev.rei.android.di.AppDispatchers
import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.job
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
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class ChatViewModelPrefetchTest {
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

    /** What the chat still does ends before Dispatchers.Main goes away, or it fails a later test. */
    private suspend fun end(vm: ChatViewModel, scope: CoroutineScope) {
        vm.viewModelScope.coroutineContext.job.cancelAndJoin()
        scope.coroutineContext.job.cancelAndJoin()
    }

    private fun json(body: String) = MockResponse()
        .setHeader("Content-Type", "application/json")
        .setBody(body)

    private fun sessionJson(id: String, title: String = "Chat $id") =
        """{"id":"$id","agentId":"a1","origin":"user","pinned":false,"title":"$title","status":"idle","preview":"","parentSessionId":null,"forkedFrom":null,"depth":0,"profile":"standard","taint":[],"pendingApprovals":0,"unread":0,"browser":null,"createdAt":1,"updatedAt":2}"""

    private fun detailJson(id: String, messageId: String, text: String = "Reply") = """
        {
          "session": ${sessionJson(id)},
          "messages": [
            {
              "id": "$messageId",
              "sessionId": "$id",
              "role": "assistant",
              "runId": null,
              "text": "$text",
              "status": "complete",
              "requestId": null,
              "createdAt": 10,
              "attachments": [],
              "parts": [{"type": "text", "text": "$text"}],
              "forkable": false,
              "editable": false
            }
          ],
          "runs": [],
          "before": null,
          "live": null
        }
    """.trimIndent()

    private fun traceJson(runId: String) = """
        {
          "runs": [
            {
              "run": {"id": "$runId", "status": "done"},
              "triggerMessageId": "m0",
              "steps": [],
              "totals": {"durationMs": "50", "approvalWaitMs": "0"}
            }
          ],
          "next": null
        }
    """.trimIndent()

    private fun streamSnapshot(id: String, messageId: String, text: String): String {
        val compactView = kotlinx.serialization.json.Json
            .parseToJsonElement(detailJson(id, messageId, text).replace("\"messages\":", "\"items\":"))
            .toString()
        return "event: snapshot\ndata: {\"epoch\":\"e1\",\"rev\":1,\"view\":$compactView}\n\n"
    }

    @Test
    fun openingNotifiedChatShowsPrefetchedDetailAndTraceAndFocusesMessageBeforeSse() = runBlocking {
        val releaseStream = CountDownLatch(1)
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse = when (request.requestUrl?.encodedPath) {
                    "/api/health" -> json("""{"ok":true,"protocolVersion":3,"minClientProtocol":3}""")
                    "/api/auth/state" -> json("""{"setupRequired":false,"signedIn":true,"totpEnabled":false}""")
                    "/api/models" -> json("""{"default":"m","models":[],"labels":{},"thinkingLevels":{}}""")
                    "/api/sessions/s1" -> json(detailJson("s1", "m-prefetched", "Prefetched reply"))
                    "/api/sessions/s1/trace" -> json(traceJson("r-prefetched"))
                    "/api/sessions/s1/stream" -> {
                        releaseStream.await(5, TimeUnit.SECONDS)
                        MockResponse().setHeader("Content-Type", "text/event-stream")
                            .setBody(streamSnapshot("s1", "m-live", "Live reply"))
                    }
                    "/api/stream" -> MockResponse().setHeader("Content-Type", "text/event-stream").setBody(": ping\n\n")
                    else -> MockResponse().setResponseCode(404)
                }
            }
            val url = server.url("/").toString().removeSuffix("/")
            val scope = CoroutineScope(SupervisorJob() + mainThread)
            val cache = FakeOfflineReadCache()
            val creds = FakeCredentials(SavedConnection(url, "tok"))
            val prefs = InMemoryPreferences()
            val session = SessionRepository(scope, creds, dispatchers, autoRestore = false)
            val prefetcher = NotificationPrefetcher(scope, cache, { session.currentApi }, creds, dispatchers = dispatchers)
            val catalog = ChatCatalogRepository(scope, session, prefs, dispatchers, offlineStore = cache, prefetcher = prefetcher)
            val vm = ChatViewModel(session, catalog, prefs, ShowDetailsStore(InMemoryPreferences()), dispatchers, offlineStore = cache, prefetcher = prefetcher)
            try {
                session.restore()
                withTimeout(5_000) { session.state.first { it.signedIn } }
                assertNotNull(withTimeout(5_000) { prefetcher.prefetch("s1", "m-prefetched", expectedServerUrl = url) })

                withContext(mainThread) {
                    catalog.openNotification(NotificationTarget("s1", "m-prefetched"))
                    vm.setVisible(true)
                    session.foreground(true)
                }

                val state = withTimeout(3_000) { vm.state.first { it.ready && it.focus == "m-prefetched" } }
                assertTrue(state.fromCache)
                assertEquals(listOf("m-prefetched"), state.messages.map { it.id })
                assertEquals(listOf("r-prefetched"), state.runs.map { it.runId })
                assertNull(session.messageTarget.value)

                releaseStream.countDown()
                val live = withTimeout(5_000) { vm.state.first { !it.fromCache && it.messages.any { m -> m.id == "m-live" } } }
                assertEquals("Live reply", live.messages.single().text)
            } finally {
                releaseStream.countDown()
                end(vm, scope)
            }
        }
    }

    @Test
    fun warmReturnToSameChatAppliesPrefetchAndLiveSseInvalidatesStalePrefetch() = runBlocking {
        val now = AtomicLong(1_000L)
        val serveUpdated = AtomicBoolean(false)
        val streamCalls = java.util.concurrent.atomic.AtomicInteger(0)
        val releaseSecondStream = CountDownLatch(1)
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse = when (request.requestUrl?.encodedPath) {
                    "/api/health" -> json("""{"ok":true,"protocolVersion":3,"minClientProtocol":3}""")
                    "/api/auth/state" -> json("""{"setupRequired":false,"signedIn":true,"totpEnabled":false}""")
                    "/api/models" -> json("""{"default":"m","models":[],"labels":{},"thinkingLevels":{}}""")
                    "/api/sessions/s1" -> json(
                        if (serveUpdated.get()) detailJson("s1", "m-new", "New notification")
                        else detailJson("s1", "m-old", "Old"),
                    )
                    "/api/sessions/s1/trace" -> json(traceJson(if (serveUpdated.get()) "r-new" else "r-old"))
                    "/api/sessions/s1/stream" -> {
                        if (streamCalls.incrementAndGet() >= 2) {
                            releaseSecondStream.await(5, TimeUnit.SECONDS)
                        }
                        MockResponse().setHeader("Content-Type", "text/event-stream")
                            .setBody(streamSnapshot("s1", "m-old", "Old"))
                    }
                    "/api/stream" -> MockResponse().setHeader("Content-Type", "text/event-stream").setBody(": ping\n\n")
                    else -> MockResponse().setResponseCode(404)
                }
            }
            val url = server.url("/").toString().removeSuffix("/")
            val scope = CoroutineScope(SupervisorJob() + mainThread)
            val cache = FakeOfflineReadCache()
            val creds = FakeCredentials(SavedConnection(url, "tok"))
            val prefs = InMemoryPreferences()
            val session = SessionRepository(scope, creds, dispatchers, autoRestore = false)
            val prefetcher = NotificationPrefetcher(scope, cache, { session.currentApi }, creds, dispatchers = dispatchers, clock = now::get)
            val catalog = ChatCatalogRepository(scope, session, prefs, dispatchers, offlineStore = cache, prefetcher = prefetcher)
            val vm = ChatViewModel(session, catalog, prefs, ShowDetailsStore(InMemoryPreferences()), dispatchers, offlineStore = cache, prefetcher = prefetcher, clock = now::get)
            try {
                session.restore()
                withTimeout(5_000) { session.state.first { it.signedIn } }
                withContext(mainThread) {
                    catalog.openChat("s1")
                    vm.setVisible(true)
                    session.foreground(true)
                }
                withTimeout(5_000) { vm.state.first { !it.fromCache && it.messages.any { m -> m.id == "m-old" } } }

                // Leave foreground, receive a newer notification prefetch, then return to the same chat.
                withContext(mainThread) { session.foreground(false) }
                serveUpdated.set(true)
                now.set(2_000L)
                assertNotNull(withTimeout(5_000) { prefetcher.prefetch("s1", "m-new", expectedServerUrl = url) })

                withContext(mainThread) {
                    catalog.openNotification(NotificationTarget("s1", "m-new"))
                    session.foreground(true)
                }
                val updated = withTimeout(5_000) { vm.state.first { it.focus == "m-new" && it.messages.any { m -> m.id == "m-new" } } }
                assertEquals(listOf("r-new"), updated.runs.map { it.runId })

                // Releasing live SSE supersedes the prefetched state and invalidates older entries in memory.
                now.set(5_000L)
                releaseSecondStream.countDown()
                withTimeout(5_000) { vm.state.first { !it.fromCache && it.messages.any { m -> m.id == "m-old" } } }
                assertNull(prefetcher.peek("s1", url))

                // A stale prefetch started before live SSE timestamp must not overwrite live SSE.
                now.set(1_500L)
                assertNotNull(withTimeout(5_000) { prefetcher.prefetch("s1", "m-stale", expectedServerUrl = url) })
                delay(30)
                org.junit.Assert.assertFalse(vm.state.value.fromCache)
                assertEquals("m-old", vm.state.value.messages.single().id)
            } finally {
                releaseSecondStream.countDown()
                end(vm, scope)
            }
        }
    }

    @Test
    fun midFlightPrefetchUpdatesOpenChatAndMissingTargetRemainsPendingForLiveStream() = runBlocking<Unit> {
        val prefetchStarted = CountDownLatch(1)
        val releasePrefetch = CountDownLatch(1)
        val releaseStream = CountDownLatch(1)
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse = when (request.requestUrl?.encodedPath) {
                    "/api/health" -> json("""{"ok":true,"protocolVersion":3,"minClientProtocol":3}""")
                    "/api/auth/state" -> json("""{"setupRequired":false,"signedIn":true,"totpEnabled":false}""")
                    "/api/models" -> json("""{"default":"m","models":[],"labels":{},"thinkingLevels":{}}""")
                    "/api/sessions/s1" -> {
                        prefetchStarted.countDown()
                        releasePrefetch.await(5, TimeUnit.SECONDS)
                        json(detailJson("s1", "m-cached", "Cached without target"))
                    }
                    "/api/sessions/s1/trace" -> json(traceJson("r-mid"))
                    "/api/sessions/s1/stream" -> {
                        releaseStream.await(5, TimeUnit.SECONDS)
                        MockResponse().setHeader("Content-Type", "text/event-stream")
                            .setBody(streamSnapshot("s1", "m-target", "Target arrived live"))
                    }
                    "/api/stream" -> MockResponse().setHeader("Content-Type", "text/event-stream").setBody(": ping\n\n")
                    else -> MockResponse().setResponseCode(404)
                }
            }
            val url = server.url("/").toString().removeSuffix("/")
            val scope = CoroutineScope(SupervisorJob() + mainThread)
            val cache = FakeOfflineReadCache()
            val creds = FakeCredentials(SavedConnection(url, "tok"))
            val prefs = InMemoryPreferences()
            val session = SessionRepository(scope, creds, dispatchers, autoRestore = false)
            val prefetcher = NotificationPrefetcher(scope, cache, { session.currentApi }, creds, dispatchers = dispatchers)
            val catalog = ChatCatalogRepository(scope, session, prefs, dispatchers, offlineStore = cache, prefetcher = prefetcher)
            val vm = ChatViewModel(session, catalog, prefs, ShowDetailsStore(InMemoryPreferences()), dispatchers, offlineStore = cache, prefetcher = prefetcher)
            try {
                session.restore()
                withTimeout(5_000) { session.state.first { it.signedIn } }

                val pendingPrefetch = async(Dispatchers.IO) { prefetcher.prefetch("s1", "m-target", expectedServerUrl = url) }
                assertTrue(prefetchStarted.await(3, TimeUnit.SECONDS))

                withContext(mainThread) {
                    catalog.openNotification(NotificationTarget("s1", "m-target"))
                    vm.setVisible(true)
                    session.foreground(true)
                }
                releasePrefetch.countDown()
                assertNotNull(withTimeout(5_000) { pendingPrefetch.await() })

                val mid = withTimeout(5_000) {
                    vm.state.first { it.messages.any { m -> m.id == "m-cached" } && it.runs.any { r -> r.runId == "r-mid" } }
                }
                assertTrue(mid.fromCache)
                assertEquals(listOf("r-mid"), mid.runs.map { it.runId })
                // Because m-target was absent from the prefetched snapshot, messageTarget stays pending.
                assertEquals("m-target", session.messageTarget.value?.messageId)

                releaseStream.countDown()
                val live = withTimeout(5_000) { vm.state.first { it.focus == "m-target" } }
                assertEquals(listOf("m-target"), live.messages.map { it.id })
                withTimeout(5_000) { session.messageTarget.first { it == null } }
            } finally {
                releasePrefetch.countDown()
                releaseStream.countDown()
                end(vm, scope)
            }
        }
    }

    @Test
    fun slidingSseSnapshotRetainsEvictedMessagesAfterOlderPageIsLoaded() = runBlocking {
        val streamCalls = java.util.concurrent.atomic.AtomicInteger(0)
        val releaseSecondStream = CountDownLatch(1)
        fun msgJson(id: String, at: Long, text: String = id) =
            """{"id":"$id","sessionId":"s1","role":"user","runId":null,"text":"$text","status":"complete","requestId":null,"createdAt":$at,"attachments":[],"parts":[],"forkable":false,"editable":false}"""
        fun snap(items: List<String>, before: String?) =
            """event: snapshot""" + "\n" +
                """data: {"epoch":"e1","rev":1,"view":{"session":${sessionJson("s1")},"items":[${items.joinToString(",")}],"runs":[],"before":${before?.let { "\"$it\"" } ?: "null"},"live":null}}""" +
                "\n\n"
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse = when (request.requestUrl?.encodedPath) {
                    "/api/health" -> json("""{"ok":true,"protocolVersion":3,"minClientProtocol":3}""")
                    "/api/auth/state" -> json("""{"setupRequired":false,"signedIn":true,"totpEnabled":false}""")
                    "/api/models" -> json("""{"default":"m","models":[],"labels":{},"thinkingLevels":{}}""")
                    "/api/sessions/s1/trace" -> json("""{"runs":[],"next":null}""")
                    "/api/sessions/s1/transcript" -> json("""{"items":[${msgJson("m1", 1)},${msgJson("m2", 2)}],"before":null}""")
                    "/api/sessions/s1/stream" -> {
                        val call = streamCalls.incrementAndGet()
                        if (call == 1) {
                            MockResponse().setHeader("Content-Type", "text/event-stream")
                                .setBody(snap(listOf(msgJson("m3", 3), msgJson("m4", 4)), before = "m3"))
                        } else {
                            releaseSecondStream.await(5, TimeUnit.SECONDS)
                            MockResponse().setHeader("Content-Type", "text/event-stream")
                                .setBody(snap(listOf(msgJson("m4", 4), msgJson("m5", 5)), before = "m4"))
                        }
                    }
                    "/api/stream" -> MockResponse().setHeader("Content-Type", "text/event-stream").setBody(": ping\n\n")
                    else -> MockResponse().setResponseCode(404)
                }
            }
            val url = server.url("/").toString().removeSuffix("/")
            val scope = CoroutineScope(SupervisorJob() + mainThread)
            val cache = FakeOfflineReadCache()
            val creds = FakeCredentials(SavedConnection(url, "tok"))
            val prefs = InMemoryPreferences()
            val session = SessionRepository(scope, creds, dispatchers, autoRestore = false)
            val catalog = ChatCatalogRepository(scope, session, prefs, dispatchers, offlineStore = cache)
            val vm = ChatViewModel(session, catalog, prefs, ShowDetailsStore(InMemoryPreferences()), dispatchers, offlineStore = cache)
            try {
                session.restore()
                withTimeout(5_000) { session.state.first { it.signedIn } }
                withContext(mainThread) {
                    catalog.openChat("s1")
                    vm.setVisible(true)
                    session.foreground(true)
                }
                withTimeout(5_000) { vm.state.first { it.messages.map { m -> m.id } == listOf("m3", "m4") } }
                withContext(mainThread) { vm.loadOlder() }
                withTimeout(5_000) { vm.state.first { it.olderLoaded && it.messages.map { m -> m.id } == listOf("m1", "m2", "m3", "m4") } }

                releaseSecondStream.countDown()
                val afterSlide = withTimeout(5_000) { vm.state.first { it.detail?.messages?.any { m -> m.id == "m5" } == true } }
                assertEquals(listOf("m1", "m2", "m3", "m4", "m5"), afterSlide.messages.map { it.id })
            } finally {
                releaseSecondStream.countDown()
                end(vm, scope)
            }
        }
    }
}
