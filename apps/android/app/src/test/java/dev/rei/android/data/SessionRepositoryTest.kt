package dev.rei.android.data

import android.content.Intent
import dev.rei.android.NotificationTarget
import dev.rei.android.R
import dev.rei.android.di.AppDispatchers
import dev.rei.android.ui.UiText
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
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
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class SessionRepositoryTest {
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

    private fun stubIntent(): Intent {
        val field = Class.forName("sun.misc.Unsafe").getDeclaredField("theUnsafe").apply { isAccessible = true }
        val unsafe = field.get(null)
        return unsafe.javaClass.getMethod("allocateInstance", Class::class.java)
            .invoke(unsafe, Intent::class.java) as Intent
    }

    private fun json(body: String) = MockResponse()
        .setHeader("Content-Type", "application/json")
        .setBody(body)

    private fun pathDispatcher(handler: (RecordedRequest, String) -> MockResponse): Dispatcher = object : Dispatcher() {
        override fun dispatch(request: RecordedRequest): MockResponse =
            handler(request, request.requestUrl?.encodedPath.orEmpty())
    }

    @Test
    fun restoreWithSavedTokenEntersSignedInState() = runBlocking {
        val healthCalls = AtomicInteger()
        val authCalls = AtomicInteger()
        MockWebServer().use { server ->
            server.dispatcher = pathDispatcher { _, path ->
                when (path) {
                    "/api/health" -> {
                        healthCalls.incrementAndGet()
                        json("""{"ok":true,"protocolVersion":3,"minClientProtocol":3}""")
                    }
                    "/api/auth/state" -> {
                        authCalls.incrementAndGet()
                        json("""{"setupRequired":false,"signedIn":true,"totpEnabled":false}""")
                    }
                    else -> MockResponse().setResponseCode(404)
                }
            }
            val url = server.url("/").toString().removeSuffix("/")
            val creds = FakeCredentials(SavedConnection(url, "saved-token"))
            val scopeJob = SupervisorJob()
            val scope = CoroutineScope(scopeJob + mainThread)
            val repo = SessionRepository(scope, creds, dispatchers, autoRestore = false)

            repo.restore()
            val state = withTimeout(5_000) { repo.state.first { !it.restoring } }
            assertTrue(state.signedIn)
            assertNotNull(repo.currentApi)
            assertEquals(url, state.serverUrl)
            withTimeout(5_000) {
                while (healthCalls.get() == 0 || authCalls.get() == 0) delay(10)
            }
            withTimeout(5_000) {
                while (scopeJob.children.any { it.isActive }) delay(10)
            }
            assertFalse(repo.state.value.offline)
            scope.cancel()
        }
    }

    @Test
    fun askingWhoIsSignedInWaitsForTheSavedSignInToBeRead() = runBlocking {
        val gate = java.util.concurrent.CountDownLatch(1)
        val slow = object : CredentialsGateway {
            override fun load(): SavedConnection? = SavedConnection("http://127.0.0.1:1", "tok").also { gate.await() }
            override fun save(serverUrl: String, token: String?) = Unit
            override fun clear() = Unit
        }
        val scope = CoroutineScope(SupervisorJob() + mainThread)
        val repo = SessionRepository(scope, slow, dispatchers, isNetworkAvailable = { false }, autoRestore = false)
        repo.restore()
        assertFalse(repo.awaitSignedIn(50))
        val answer = async { repo.awaitSignedIn(5_000) }
        gate.countDown()
        assertTrue(answer.await())
        scope.cancel()

        val nobody = CoroutineScope(SupervisorJob() + mainThread)
        val signedOut = SessionRepository(nobody, FakeCredentials(null), dispatchers, autoRestore = false)
        signedOut.restore()
        assertFalse(withTimeout(2_000) { signedOut.awaitSignedIn(60_000) })
        nobody.cancel()
    }

    @Test
    fun optimisticRestoreEntersImmediatelyWhileBackgroundVerifyChecksServer() = runBlocking {
        val probeStarted = CountDownLatch(2)
        val releaseProbe = CountDownLatch(1)
        val signedInReply = AtomicBoolean(true)
        MockWebServer().use { server ->
            server.dispatcher = pathDispatcher { _, path ->
                when (path) {
                    "/api/health" -> {
                        probeStarted.countDown()
                        releaseProbe.await(5, TimeUnit.SECONDS)
                        json("""{"ok":true,"protocolVersion":3,"minClientProtocol":3}""")
                    }
                    "/api/auth/state" -> {
                        probeStarted.countDown()
                        releaseProbe.await(5, TimeUnit.SECONDS)
                        json("""{"setupRequired":false,"signedIn":${signedInReply.get()},"totpEnabled":false}""")
                    }
                    else -> MockResponse().setResponseCode(404)
                }
            }
            val url = server.url("/").toString().removeSuffix("/")
            val creds = FakeCredentials(SavedConnection(url, "saved-token"))
            val scopeJob = SupervisorJob()
            val scope = CoroutineScope(scopeJob + mainThread)
            val repo = SessionRepository(scope, creds, dispatchers, autoRestore = false)

            repo.restore()
            val immediate = withTimeout(5_000) { repo.state.first { !it.restoring } }
            assertTrue(immediate.signedIn)
            assertFalse(immediate.offline)
            assertTrue(probeStarted.await(5, TimeUnit.SECONDS))
            releaseProbe.countDown()
            withTimeout(5_000) {
                while (scopeJob.children.any { it.isActive }) delay(10)
            }
            assertTrue(repo.state.value.signedIn)
            assertFalse(repo.state.value.offline)
            scope.cancel()
        }

        // Revoked token during background verify signs out while preserving queued local work (wipeLocal = false).
        signedInReply.set(false)
        MockWebServer().use { server ->
            var wiped: Boolean? = null
            server.dispatcher = pathDispatcher { _, path ->
                when (path) {
                    "/api/health" -> json("""{"ok":true,"protocolVersion":3,"minClientProtocol":3}""")
                    "/api/auth/state" -> json("""{"setupRequired":false,"signedIn":false,"totpEnabled":false}""")
                    else -> MockResponse().setResponseCode(404)
                }
            }
            val url = server.url("/").toString().removeSuffix("/")
            val creds = FakeCredentials(SavedConnection(url, "revoked"))
            val scope = CoroutineScope(SupervisorJob() + mainThread)
            val repo = SessionRepository(
                scope = scope,
                credentials = creds,
                dispatchers = dispatchers,
                onAccountCleared = { wiped = it },
                autoRestore = false,
            )

            repo.restore()
            val signedOut = withTimeout(5_000) { repo.state.first { !it.restoring && !it.signedIn } }
            assertEquals(false, wiped)
            assertEquals(UiText.Resource(R.string.session_err_signed_out), signedOut.error)
            assertNull(creds.current)
            scope.cancel()
        }
    }

    @Test
    fun aSavedTokenStaysSignedInWhenTheServerIsUnreachable() = runBlocking {
        val creds = FakeCredentials(SavedConnection("http://127.0.0.1:1", "saved-token"))
        val scope = CoroutineScope(SupervisorJob() + mainThread)
        val repo = SessionRepository(scope, creds, dispatchers, autoRestore = false)

        repo.restore()
        val state = withTimeout(5_000) { repo.state.first { !it.restoring && it.offline } }

        assertTrue(state.signedIn)
        assertTrue(state.offline)
        assertNotNull(repo.currentApi)
        scope.cancel()
    }

    @Test
    fun proxyErrorsEnterOfflineWhileOutdatedResponsesAreStillRejected() = runBlocking {
        for (status in listOf(302, 403, 404, 503)) {
            MockWebServer().use { server ->
                server.dispatcher = pathDispatcher { _, _ ->
                    MockResponse().setResponseCode(status).setBody("proxy")
                }
                val url = server.url("/").toString().removeSuffix("/")
                val creds = FakeCredentials(SavedConnection(url, "saved-token"))
                val scope = CoroutineScope(SupervisorJob() + mainThread)
                val repo = SessionRepository(scope, creds, dispatchers, autoRestore = false)
                repo.restore()
                val state = withTimeout(5_000) { repo.state.first { !it.restoring && it.offline } }
                assertTrue("status=$status should stay signed in", state.signedIn)
                assertTrue("status=$status should enter offline", state.offline)
                scope.cancel()
            }
        }
        MockWebServer().use { server ->
            server.dispatcher = pathDispatcher { _, path ->
                when (path) {
                    "/api/health" -> json("""{"ok":true,"protocolVersion":3,"minClientProtocol":999}""")
                    "/api/auth/state" -> json("""{"setupRequired":false,"signedIn":true,"totpEnabled":false}""")
                    else -> MockResponse().setResponseCode(404)
                }
            }
            val url = server.url("/").toString().removeSuffix("/")
            val creds = FakeCredentials(SavedConnection(url, "saved-token"))
            val scope = CoroutineScope(SupervisorJob() + mainThread)
            val repo = SessionRepository(scope, creds, dispatchers, autoRestore = false)
            repo.restore()
            val state = withTimeout(5_000) { repo.state.first { !it.restoring && !it.signedIn } }
            assertFalse(state.signedIn)
            assertTrue(state.upgradeRequired)
            assertNull(creds.current)
            scope.cancel()
        }
        MockWebServer().use { server ->
            server.dispatcher = pathDispatcher { _, path ->
                when (path) {
                    "/api/health" -> json("""{"ok":true,"protocolVersion":1,"minClientProtocol":1}""")
                    "/api/auth/state" -> json("""{"setupRequired":false,"signedIn":true,"totpEnabled":false}""")
                    else -> MockResponse().setResponseCode(404)
                }
            }
            val url = server.url("/").toString().removeSuffix("/")
            val creds = FakeCredentials(SavedConnection(url, "saved-token"))
            val scope = CoroutineScope(SupervisorJob() + mainThread)
            val repo = SessionRepository(scope, creds, dispatchers, autoRestore = false)
            repo.restore()
            val state = withTimeout(5_000) { repo.state.first { !it.restoring && !it.signedIn } }
            assertFalse(state.signedIn)
            assertEquals("server_outdated", state.errorCode)
            // Keep saved credentials when the server itself is outdated so a server upgrade recovers cleanly.
            assertNotNull(creds.current)
            scope.cancel()
        }
    }

    @Test
    fun offlineWithoutNetworkEntersImmediatelyAndReconnectRecoversOrSignsOut() = runBlocking {
        val reconnectedCalls = AtomicInteger(0)
        val healthy = AtomicBoolean(false)
        MockWebServer().use { server ->
            server.dispatcher = pathDispatcher { _, path ->
                if (!healthy.get()) {
                    MockResponse().setResponseCode(503)
                } else when (path) {
                    "/api/health" -> json("""{"ok":true,"protocolVersion":3,"minClientProtocol":3}""")
                    "/api/auth/state" -> json("""{"setupRequired":false,"signedIn":true,"totpEnabled":false}""")
                    "/api/stream" -> MockResponse().setHeader("Content-Type", "text/event-stream").setBody(": ping\n\n")
                    else -> MockResponse().setResponseCode(404)
                }
            }
            val url = server.url("/").toString().removeSuffix("/")
            val creds = FakeCredentials(SavedConnection(url, "saved-token"))
            val scopeJob = SupervisorJob()
            val scope = CoroutineScope(scopeJob + mainThread)
            val repo = SessionRepository(
                scope = scope,
                credentials = creds,
                dispatchers = dispatchers,
                isNetworkAvailable = { false },
                onReconnected = { reconnectedCalls.incrementAndGet() },
                autoRestore = false,
            )

            repo.restore()
            val initial = withTimeout(5_000) { repo.state.first { !it.restoring } }
            assertTrue(initial.signedIn)
            assertTrue(initial.offline)
            withTimeout(5_000) {
                while (scopeJob.children.any { it.isActive }) delay(10)
            }
            assertEquals(0, server.requestCount)

            // Reconnect while still failing stays offline.
            repo.reconnect(manual = true)
            withTimeout(5_000) {
                while (scopeJob.children.any { it.isActive }) delay(10)
            }
            val stillOffline = repo.state.value
            assertTrue(stillOffline.offline)
            assertFalse(stillOffline.reconnecting)
            assertTrue("expected at least one probe request", server.requestCount >= 1)
            assertEquals(0, reconnectedCalls.get())

            // Reconnect succeeds and stays ready for global SSE when foregrounded.
            healthy.set(true)
            repo.reconnect(manual = true)
            val online = withTimeout(5_000) { repo.state.first { !it.offline && !it.reconnecting } }
            withTimeout(5_000) {
                while (scopeJob.children.any { it.isActive }) delay(10)
            }
            assertTrue(online.signedIn)
            assertEquals(1, reconnectedCalls.get())
            scope.cancel()
        }

        // Reconnect with revoked token signs out with wipeLocal = false.
        MockWebServer().use { server ->
            var wiped: Boolean? = null
            server.dispatcher = pathDispatcher { _, path ->
                when (path) {
                    "/api/health" -> json("""{"ok":true,"protocolVersion":3,"minClientProtocol":3}""")
                    "/api/auth/state" -> json("""{"setupRequired":false,"signedIn":false,"totpEnabled":false}""")
                    else -> MockResponse().setResponseCode(404)
                }
            }
            val url = server.url("/").toString().removeSuffix("/")
            val creds = FakeCredentials(SavedConnection(url, "revoked"))
            val scope = CoroutineScope(SupervisorJob() + mainThread)
            val repo = SessionRepository(
                scope = scope,
                credentials = creds,
                dispatchers = dispatchers,
                isNetworkAvailable = { false },
                onAccountCleared = { wiped = it },
                autoRestore = false,
            )
            repo.restore()
            withTimeout(5_000) { repo.state.first { it.offline } }

            repo.reconnect(manual = true)
            val signedOut = withTimeout(5_000) { repo.state.first { !it.signedIn } }
            assertFalse(signedOut.offline)
            assertEquals(false, wiped)
            scope.cancel()
        }
    }

    @Test
    fun connectAndSignInPersistsTokenAndReports401Reset() = runBlocking {
        MockWebServer().use { server ->
            server.dispatcher = pathDispatcher { _, path ->
                when (path) {
                    "/api/health" -> json("""{"ok":true,"protocolVersion":3,"minClientProtocol":3}""")
                    "/api/auth/state" -> json("""{"setupRequired":false,"signedIn":false,"totpEnabled":false}""")
                    "/api/auth/login" -> json("""{"ok":true,"token":"fresh-token","deviceId":"d1"}""")
                    else -> MockResponse().setResponseCode(404)
                }
            }
            val url = server.url("/").toString().removeSuffix("/")
            val creds = FakeCredentials()
            var signedOutCalls = 0
            val scope = CoroutineScope(SupervisorJob() + mainThread)
            val repo = SessionRepository(
                scope = scope,
                credentials = creds,
                dispatchers = dispatchers,
                onSignedOut = { signedOutCalls++ },
                autoRestore = false,
            )

            repo.connect(url)
            val connected = withTimeout(5_000) { repo.state.first { it.auth != null && !it.working } }
            assertFalse(connected.signedIn)

            repo.signIn("secret-password", "", "Pixel")
            val signedIn = withTimeout(5_000) { repo.state.first { it.signedIn } }
            assertTrue(signedIn.signedIn)
            assertEquals("fresh-token", creds.current?.token)

            repo.reportFailure(ReiApiException(401, "unauthorized", "Session expired"))
            val signedOut = withTimeout(5_000) { repo.state.first { !it.signedIn && it.error != null } }
            assertNull(repo.currentApi)
            assertNull(creds.current)
            assertEquals(1, signedOutCalls)
            assertEquals(UiText.Resource(R.string.session_err_signed_out), signedOut.error)
            scope.cancel()
        }
    }

    @Test
    fun outdated426TriggersCallbackAndUpgradeRequired() = runBlocking {
        MockWebServer().use { server ->
            server.dispatcher = pathDispatcher { _, path ->
                when (path) {
                    "/api/health" -> json("""{"ok":true,"protocolVersion":3,"minClientProtocol":3}""")
                    "/api/auth/state" -> json("""{"setupRequired":false,"signedIn":true,"totpEnabled":false}""")
                    else -> MockResponse().setResponseCode(404)
                }
            }
            val url = server.url("/").toString().removeSuffix("/")
            val creds = FakeCredentials(SavedConnection(url, "tok"))
            var outdatedCalls = 0
            val scope = CoroutineScope(SupervisorJob() + mainThread)
            val repo = SessionRepository(
                scope = scope,
                credentials = creds,
                dispatchers = dispatchers,
                onOutdated = { outdatedCalls++ },
                autoRestore = false,
            )

            repo.restore()
            withTimeout(5_000) { repo.state.first { it.signedIn } }

            repo.reportFailure(ReiApiException(426, "client_outdated", "Upgrade required"))
            val upgraded = withTimeout(5_000) { repo.state.first { it.upgradeRequired } }
            assertEquals(1, outdatedCalls)
            assertFalse(upgraded.signedIn)
            scope.cancel()
        }
    }

    @Test
    fun backgroundCancelsGlobalSseJobAndForegroundRestartsIt() = runBlocking {
        MockWebServer().use { server ->
            server.dispatcher = pathDispatcher { _, path ->
                when (path) {
                    "/api/health" -> json("""{"ok":true,"protocolVersion":3,"minClientProtocol":3}""")
                    "/api/auth/state" -> json("""{"setupRequired":false,"signedIn":true,"totpEnabled":false}""")
                    "/api/stream" -> MockResponse().setHeader("Content-Type", "text/event-stream").setBody(": ping\n\n")
                    else -> MockResponse().setResponseCode(404)
                }
            }
            val url = server.url("/").toString().removeSuffix("/")
            val creds = FakeCredentials(SavedConnection(url, "tok"))
            val scopeJob = SupervisorJob()
            val scope = CoroutineScope(scopeJob + mainThread)
            val repo = SessionRepository(scope, creds, dispatchers, autoRestore = false)

            repo.restore()
            withTimeout(5_000) { repo.state.first { it.signedIn } }
            withTimeout(5_000) {
                while (scopeJob.children.any { it.isActive }) delay(10)
            }
            assertEquals(0, scopeJob.children.count { it.isActive })

            repo.foreground(true)
            withTimeout(5_000) {
                while (scopeJob.children.none { it.isActive }) delay(10)
            }
            assertTrue(repo.inForeground.value)

            repo.foreground(false)
            withTimeout(5_000) {
                while (scopeJob.children.any { it.isActive }) delay(10)
            }
            assertFalse(repo.inForeground.value)
            scope.cancel()
        }
    }

    @Test
    fun handleNotificationIntentTracksResolvingSynchronouslyAndSetsPendingTarget() = runBlocking {
        val gate = CompletableDeferred<NotificationTarget?>()
        val creds = FakeCredentials()
        val scope = CoroutineScope(SupervisorJob() + mainThread)
        val repo = SessionRepository(
            scope = scope,
            credentials = creds,
            dispatchers = dispatchers,
            isNotificationIntent = { true },
            openNotificationIntent = { gate.await() },
            autoRestore = false,
        )
        try {
            repo.handleNotificationIntent(stubIntent())
            assertTrue(repo.resolvingNotification.value)
            assertNull(repo.pendingNotification.value)

            gate.complete(NotificationTarget("s-notif", "m-9"))
            val resolved = withTimeout(5_000) { repo.pendingNotification.first { it != null } }
            assertEquals(NotificationTarget("s-notif", "m-9"), resolved)
            withTimeout(5_000) { repo.resolvingNotification.first { !it } }
            assertFalse(repo.resolvingNotification.value)
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun switchingServersAfterForcedSignOutWipesPreviousServerDataEvenAcrossRestartAndFailedProbe() = runBlocking {
        val cleared = mutableListOf<Boolean>()
        var owner: String? = "https://server-a.example"
        MockWebServer().use { serverB ->
            val failOnce = AtomicBoolean(true)
            serverB.dispatcher = pathDispatcher { _, path ->
                if (failOnce.get()) MockResponse().setResponseCode(503)
                else when (path) {
                    "/api/health" -> json("""{"ok":true,"protocolVersion":3,"minClientProtocol":3}""")
                    "/api/auth/state" -> json("""{"setupRequired":false,"signedIn":false,"totpEnabled":false}""")
                    else -> MockResponse().setResponseCode(404)
                }
            }
            val urlB = serverB.url("/").toString().removeSuffix("/")
            // Simulated restart after forced sign-out: credentials are empty, but owner stays Server A.
            val creds = FakeCredentials(null)
            val scope = CoroutineScope(SupervisorJob() + mainThread)
            val repo = SessionRepository(
                scope = scope,
                credentials = creds,
                dispatchers = dispatchers,
                onAccountCleared = { cleared += it },
                localOwnerServerUrl = { owner },
                onBindLocalOwner = { owner = it },
                autoRestore = false,
            )
            try {
                // First connect attempt to Server B fails transiently; previous owner stays A.
                repo.connect(urlB)
                withTimeout(5_000) { repo.state.first { !it.working && it.error != null } }
                assertTrue(cleared.isEmpty())

                // Retry connect to Server B now succeeds and MUST wipe Server A's local data.
                failOnce.set(false)
                repo.connect(urlB)
                withTimeout(5_000) { repo.state.first { !it.working && it.auth != null } }
                assertEquals(listOf(true), cleared)
            } finally {
                scope.cancel()
            }
        }
    }

    @Test
    fun reconnectingToSameServerAfterForcedSignOutPreservesQueuedWork() = runBlocking {
        val cleared = mutableListOf<Boolean>()
        var owner: String? = null
        MockWebServer().use { serverA ->
            serverA.dispatcher = pathDispatcher { _, path ->
                when (path) {
                    "/api/health" -> json("""{"ok":true,"protocolVersion":3,"minClientProtocol":3}""")
                    "/api/auth/state" -> json("""{"setupRequired":false,"signedIn":false,"totpEnabled":false}""")
                    else -> MockResponse().setResponseCode(404)
                }
            }
            val urlA = serverA.url("/").toString().removeSuffix("/")
            owner = urlA
            val creds = FakeCredentials(null)
            val scope = CoroutineScope(SupervisorJob() + mainThread)
            val repo = SessionRepository(
                scope = scope,
                credentials = creds,
                dispatchers = dispatchers,
                onAccountCleared = { cleared += it },
                localOwnerServerUrl = { owner },
                onBindLocalOwner = { owner = it },
                autoRestore = false,
            )
            try {
                repo.connect(urlA)
                withTimeout(5_000) { repo.state.first { !it.working && it.auth != null } }
                assertTrue(cleared.isEmpty())
            } finally {
                scope.cancel()
            }
        }
    }

    /** A server to sign in to, and a phone with queued work whose server an older version did not record. */
    private class UnownedPhone(
        val url: String,
        val repo: SessionRepository,
        val credentials: FakeCredentials,
        val cleared: MutableList<Boolean>,
        val asked: AtomicInteger,
        val owner: () -> String?,
    )

    private fun withUnownedWork(mayKeep: suspend () -> Boolean, block: suspend (UnownedPhone) -> Unit) = runBlocking {
        MockWebServer().use { server ->
            server.dispatcher = pathDispatcher { _, path ->
                when (path) {
                    "/api/health" -> json("""{"ok":true,"protocolVersion":3,"minClientProtocol":3}""")
                    "/api/auth/state" -> json("""{"setupRequired":false,"signedIn":false,"totpEnabled":false}""")
                    "/api/auth/login" -> json("""{"ok":true,"token":"fresh-token","deviceId":"d1"}""")
                    else -> MockResponse().setResponseCode(404)
                }
            }
            val cleared = mutableListOf<Boolean>()
            val asked = AtomicInteger()
            val creds = FakeCredentials(null)
            var owner: String? = null
            val scope = CoroutineScope(SupervisorJob() + mainThread)
            lateinit var repo: SessionRepository
            repo = SessionRepository(
                scope = scope,
                credentials = creds,
                dispatchers = dispatchers,
                onAccountCleared = {
                    // Nothing can show or send the old data once a session is up.
                    if (it) assertNull(repo.currentApi)
                    cleared += it
                },
                localOwnerServerUrl = { owner },
                hasUnownedLocalData = { true },
                mayKeepUnownedData = {
                    asked.incrementAndGet()
                    assertNull(repo.currentApi)
                    mayKeep()
                },
                onBindLocalOwner = { owner = it },
                autoRestore = false,
            )
            try {
                block(UnownedPhone(server.url("/").toString().removeSuffix("/"), repo, creds, cleared, asked) { owner })
            } finally {
                scope.cancel()
            }
        }
    }

    private suspend fun UnownedPhone.connect(address: String = url) {
        repo.connect(address)
        withTimeout(5_000) { repo.state.first { !it.working && (it.auth != null || it.error != null) } }
    }

    @Test
    fun workWithoutARecordedServerStaysWhenTheServerKnowsIt() = withUnownedWork({ true }) { phone ->
        phone.connect()
        assertTrue(phone.cleared.isEmpty())
        assertEquals(UnknownOwner, phone.owner())
        assertEquals(0, phone.asked.get())

        phone.repo.signIn("secret-password", "", "Pixel")
        withTimeout(5_000) { phone.repo.state.first { it.signedIn } }
        assertEquals(1, phone.asked.get())
        assertTrue(phone.cleared.isEmpty())
        assertEquals(phone.url, phone.owner())
    }

    @Test
    fun workWithoutARecordedServerGoesWhenItIsAnotherServers() = withUnownedWork({ false }) { phone ->
        phone.connect()
        assertTrue(phone.cleared.isEmpty())
        phone.repo.signIn("secret-password", "", "Pixel")
        withTimeout(5_000) { phone.repo.state.first { it.signedIn } }
        assertEquals(listOf(true), phone.cleared)
        assertEquals(phone.url, phone.owner())
    }

    @Test
    fun workWithoutARecordedServerWaitsWhileAddressesAreTriedAndSurvivesGoingBack() = withUnownedWork({ true }) { phone ->
        phone.connect("http://127.0.0.1:1")
        phone.connect()
        phone.connect(phone.url.replace("127.0.0.1", "localhost").takeIf { it != phone.url } ?: phone.url.replace("localhost", "127.0.0.1"))
        phone.repo.disconnect()
        withTimeout(5_000) { phone.repo.state.first { !it.working && it.serverUrl.isEmpty() } }
        assertFalse(phone.cleared.contains(true))
        assertEquals(UnknownOwner, phone.owner())
    }

    @Test
    fun signInWaitsWhenTheServerCannotSayWhoseWorkItIs() = withUnownedWork({ throw java.io.IOException("offline") }) { phone ->
        phone.connect()
        phone.repo.signIn("secret-password", "", "Pixel")
        withTimeout(5_000) { phone.repo.state.first { !it.working && it.error != null } }
        assertNull(phone.repo.currentApi)
        assertNull(phone.credentials.current?.token)
        assertTrue(phone.cleared.isEmpty())
        assertEquals(UnknownOwner, phone.owner())
    }
}
