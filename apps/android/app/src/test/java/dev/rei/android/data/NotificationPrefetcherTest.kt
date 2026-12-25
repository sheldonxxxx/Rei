package dev.rei.android.data

import dev.rei.android.data.offline.FakeOfflineReadCache
import dev.rei.android.di.AppDispatchers
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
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
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class NotificationPrefetcherTest {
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

    private class FakeCredentials(@Volatile var saved: SavedConnection? = null) : CredentialsGateway {
        override fun load(): SavedConnection? = saved
        override fun save(serverUrl: String, token: String?) { saved = SavedConnection(serverUrl, token) }
        override fun clear() { saved = null }
    }

    private fun json(body: String) = MockResponse()
        .setHeader("Content-Type", "application/json")
        .setBody(body)

    private fun sessionBody(id: String, messageId: String, text: String = "Hello from Rei") = """
        {
          "session": {
            "id": "$id",
            "agentId": "a1",
            "origin": "user",
            "pinned": false,
            "title": "Chat $id",
            "status": "idle",
            "preview": "$text",
            "parentSessionId": null,
            "forkedFrom": null,
            "depth": 0,
            "profile": "standard",
            "taint": [],
            "pendingApprovals": 0,
            "unread": 1,
            "browser": null,
            "createdAt": 1,
            "updatedAt": 10
          },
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
          "before": "cur-1",
          "live": null
        }
    """.trimIndent()

    private fun traceBody(runId: String = "r1") = """
        {
          "runs": [
            {
              "run": {"id": "$runId", "status": "done"},
              "triggerMessageId": "m0",
              "steps": [],
              "totals": {"durationMs": "120", "approvalWaitMs": "0"}
            }
          ],
          "next": "trace-cur-1"
        }
    """.trimIndent()

    @Test
    fun prefetchesSessionAndTraceInParallelAndPersistsToCache() = runBlocking {
        val sessionHits = AtomicInteger()
        val traceHits = AtomicInteger()
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse = when (request.requestUrl?.encodedPath) {
                    "/api/sessions/s1" -> {
                        sessionHits.incrementAndGet()
                        json(sessionBody("s1", "m1"))
                    }
                    "/api/sessions/s1/trace" -> {
                        traceHits.incrementAndGet()
                        json(traceBody("r1"))
                    }
                    else -> MockResponse().setResponseCode(404)
                }
            }
            val url = server.url("/").toString().removeSuffix("/")
            val cache = FakeOfflineReadCache()
            val scope = CoroutineScope(SupervisorJob() + mainThread)
            val prefetcher = NotificationPrefetcher(
                scope = scope,
                offlineStore = cache,
                apiProvider = { ReiApi(url, "tok") },
                credentials = FakeCredentials(SavedConnection(url, "tok")),
                dispatchers = dispatchers,
            )
            try {
                val collected = java.util.concurrent.CopyOnWriteArrayList<PrefetchedChat>()
                val collector = launch(start = kotlinx.coroutines.CoroutineStart.UNDISPATCHED) {
                    prefetcher.updates.collect { collected += it }
                }
                val result = withTimeout(5_000) { prefetcher.prefetch("s1", "m1", expectedServerUrl = url) }
                assertNotNull(result)
                assertEquals("s1", result!!.sessionId)
                assertEquals(listOf("m1"), result.detail.messages.map { it.id })
                assertEquals(listOf("r1"), result.trace?.runs?.map { it.runId })
                assertEquals(1, sessionHits.get())
                assertEquals(1, traceHits.get())
                assertEquals("Chat s1", cache.sessions["s1"]?.title)
                assertEquals(listOf("m1"), cache.cachedChatTranscript("s1")?.messages?.map { it.id })
                assertEquals("cur-1", cache.cachedChatTranscript("s1")?.beforeCursor)
                assertEquals(result, prefetcher.peek("s1", url))
                withTimeout(2_000) {
                    while (collected.none { it.sessionId == "s1" && it.trace?.runs?.singleOrNull()?.runId == "r1" }) {
                        kotlinx.coroutines.delay(5)
                    }
                }
                assertTrue(collected.any { it.sessionId == "s1" && it.trace?.runs?.singleOrNull()?.runId == "r1" })
                collector.cancel()
            } finally {
                scope.cancel()
            }
        }
    }

    @Test
    fun emitsDetailImmediatelyWhenTraceIsSlowAndUpdatesWhenTraceFinishes() = runBlocking {
        val releaseTrace = CountDownLatch(1)
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse = when (request.requestUrl?.encodedPath) {
                    "/api/sessions/s1" -> json(sessionBody("s1", "m1"))
                    "/api/sessions/s1/trace" -> {
                        releaseTrace.await(5, TimeUnit.SECONDS)
                        json(traceBody("r-late"))
                    }
                    else -> MockResponse().setResponseCode(404)
                }
            }
            val url = server.url("/").toString().removeSuffix("/")
            val cache = FakeOfflineReadCache()
            val scope = CoroutineScope(SupervisorJob() + mainThread)
            val prefetcher = NotificationPrefetcher(
                scope = scope,
                offlineStore = cache,
                apiProvider = { ReiApi(url, "tok") },
                credentials = FakeCredentials(SavedConnection(url, "tok")),
                dispatchers = dispatchers,
                traceGraceMs = 2_000L,
            )
            try {
                val firstUpdateDeferred = async(start = kotlinx.coroutines.CoroutineStart.UNDISPATCHED) {
                    prefetcher.updates.first()
                }
                val job = async(Dispatchers.IO) { prefetcher.prefetch("s1", "m1", expectedServerUrl = url) }
                val firstUpdate = withTimeout(3_000) { firstUpdateDeferred.await() }
                assertEquals("m1", firstUpdate.detail.messages.single().id)
                assertNull(firstUpdate.trace)
                assertEquals(listOf("m1"), cache.cachedChatTranscript("s1")?.messages?.map { it.id })

                releaseTrace.countDown()
                val final = withTimeout(3_000) { job.await() }
                assertEquals("r-late", final?.trace?.runs?.single()?.runId)
                assertEquals("r-late", prefetcher.peek("s1", url)?.trace?.runs?.single()?.runId)
            } finally {
                releaseTrace.countDown()
                scope.cancel()
            }
        }
    }

    @Test
    fun failingTraceStillPersistsAndReturnsSessionDetail() = runBlocking {
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse = when (request.requestUrl?.encodedPath) {
                    "/api/sessions/s1" -> json(sessionBody("s1", "m1"))
                    "/api/sessions/s1/trace" -> MockResponse().setResponseCode(500)
                    else -> MockResponse().setResponseCode(404)
                }
            }
            val url = server.url("/").toString().removeSuffix("/")
            val cache = FakeOfflineReadCache()
            val scope = CoroutineScope(SupervisorJob() + mainThread)
            val prefetcher = NotificationPrefetcher(
                scope = scope,
                offlineStore = cache,
                apiProvider = { ReiApi(url, "tok") },
                credentials = FakeCredentials(SavedConnection(url, "tok")),
                dispatchers = dispatchers,
            )
            try {
                val result = withTimeout(5_000) { prefetcher.prefetch("s1", "m1", expectedServerUrl = url) }
                assertNotNull(result)
                assertNull(result!!.trace)
                assertEquals(listOf("m1"), cache.cachedChatTranscript("s1")?.messages?.map { it.id })
            } finally {
                scope.cancel()
            }
        }
    }

    @Test
    fun coalescesSameMessageIdAndSupersedesNewerMessageId() = runBlocking {
        val m1Started = CountDownLatch(1)
        val releaseM1 = CountDownLatch(1)
        val calls = AtomicInteger()
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse = when (request.requestUrl?.encodedPath) {
                    "/api/sessions/s1" -> {
                        val n = calls.incrementAndGet()
                        if (n == 1) {
                            m1Started.countDown()
                            releaseM1.await(5, TimeUnit.SECONDS)
                            json(sessionBody("s1", "m1", "First"))
                        } else {
                            json(sessionBody("s1", "m2", "Second"))
                        }
                    }
                    "/api/sessions/s1/trace" -> json(traceBody("r$calls"))
                    else -> MockResponse().setResponseCode(404)
                }
            }
            val url = server.url("/").toString().removeSuffix("/")
            val cache = FakeOfflineReadCache()
            val scope = CoroutineScope(SupervisorJob() + mainThread)
            val prefetcher = NotificationPrefetcher(
                scope = scope,
                offlineStore = cache,
                apiProvider = { ReiApi(url, "tok") },
                credentials = FakeCredentials(SavedConnection(url, "tok")),
                dispatchers = dispatchers,
            )
            try {
                val first = async(Dispatchers.IO) { prefetcher.prefetch("s1", "m1", expectedServerUrl = url) }
                assertTrue(m1Started.await(3, TimeUnit.SECONDS))
                val coalesced = async(start = kotlinx.coroutines.CoroutineStart.UNDISPATCHED) {
                    prefetcher.prefetch("s1", "m1", expectedServerUrl = url)
                }
                val awaited = async(start = kotlinx.coroutines.CoroutineStart.UNDISPATCHED) {
                    prefetcher.awaitInFlight("s1", url)
                }

                // A newer messageId cancels the stale fetch and starts a fresh one.
                val second = async(Dispatchers.IO) { prefetcher.prefetch("s1", "m2", expectedServerUrl = url) }
                val secondResult = withTimeout(5_000) { second.await() }
                assertEquals("m2", secondResult?.detail?.messages?.single()?.id)
                assertEquals(2, calls.get())

                releaseM1.countDown()
                // Cancelled callers return null cleanly rather than throwing.
                assertNull(withTimeout(3_000) { first.await() })
                assertNull(withTimeout(3_000) { coalesced.await() })
                assertNull(withTimeout(3_000) { awaited.await() })
                assertEquals("m2", prefetcher.peek("s1", url)?.detail?.messages?.single()?.id)
            } finally {
                releaseM1.countDown()
                scope.cancel()
            }
        }
    }

    @Test
    fun worksOnColdStartViaCredentialsAndAbortsIfAccountChangesMidFlight() = runBlocking {
        val started = CountDownLatch(1)
        val release = CountDownLatch(1)
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse = when (request.requestUrl?.encodedPath) {
                    "/api/sessions/s1" -> {
                        started.countDown()
                        release.await(5, TimeUnit.SECONDS)
                        json(sessionBody("s1", "m1"))
                    }
                    "/api/sessions/s1/trace" -> json(traceBody("r1"))
                    else -> MockResponse().setResponseCode(404)
                }
            }
            val url = server.url("/").toString().removeSuffix("/")
            val creds = FakeCredentials(SavedConnection(url, "tok"))
            val cache = FakeOfflineReadCache()
            val scope = CoroutineScope(SupervisorJob() + mainThread)
            val prefetcher = NotificationPrefetcher(
                scope = scope,
                offlineStore = cache,
                apiProvider = { null },
                credentials = creds,
                dispatchers = dispatchers,
            )
            try {
                val job = async(Dispatchers.IO) {
                    prefetcher.prefetch("s1", "m1", expectedServerUrl = url, savedConnection = creds.saved)
                }
                assertTrue(started.await(3, TimeUnit.SECONDS))
                creds.clear()
                release.countDown()
                assertNull(withTimeout(5_000) { job.await() })
                assertNull(cache.cachedChatTranscript("s1"))
                assertNull(prefetcher.peek("s1", url))
            } finally {
                release.countDown()
                scope.cancel()
            }
        }
    }

    @Test
    fun respectsInvalidateOlderThanTtlClearAndHttpErrors() = runBlocking {
        val now = AtomicLong(1_000L)
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse = when (request.requestUrl?.encodedPath) {
                    "/api/sessions/s1" -> json(sessionBody("s1", "m1"))
                    "/api/sessions/s1/trace" -> json(traceBody("r1"))
                    "/api/sessions/fail" -> MockResponse().setResponseCode(503)
                    else -> MockResponse().setResponseCode(404)
                }
            }
            val url = server.url("/").toString().removeSuffix("/")
            val cache = FakeOfflineReadCache()
            val scope = CoroutineScope(SupervisorJob() + mainThread)
            val prefetcher = NotificationPrefetcher(
                scope = scope,
                offlineStore = cache,
                apiProvider = { ReiApi(url, "tok") },
                credentials = FakeCredentials(SavedConnection(url, "tok")),
                dispatchers = dispatchers,
                clock = now::get,
                ttlMs = 10_000L,
            )
            try {
                assertNull(withTimeout(5_000) { prefetcher.prefetch("fail", "m0", expectedServerUrl = url) })

                assertNotNull(withTimeout(5_000) { prefetcher.prefetch("s1", "m1", expectedServerUrl = url) })
                assertNotNull(prefetcher.peek("s1", url))

                // Invalidating with an older timestamp preserves it; newer timestamp removes it.
                prefetcher.invalidateOlderThan("s1", 500L)
                assertNotNull(prefetcher.peek("s1", url))
                prefetcher.invalidateOlderThan("s1", 1_500L)
                assertNull(prefetcher.peek("s1", url))

                // TTL expiration removes stale entries.
                assertNotNull(withTimeout(5_000) { prefetcher.prefetch("s1", "m2", expectedServerUrl = url) })
                now.set(20_000L)
                assertNull(prefetcher.peek("s1", url))

                // clear() drops in-memory entries.
                assertNotNull(withTimeout(5_000) { prefetcher.prefetch("s1", "m3", expectedServerUrl = url) })
                prefetcher.clear()
                assertNull(prefetcher.peek("s1", url))
            } finally {
                scope.cancel()
            }
        }
    }
}
