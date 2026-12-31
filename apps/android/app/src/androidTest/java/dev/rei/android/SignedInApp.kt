package dev.rei.android

import androidx.test.platform.app.InstrumentationRegistry
import dev.rei.android.data.CredentialStore
import dev.rei.android.data.offline.OfflineCleanup
import dev.rei.android.di.AppContainer
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest

/** The app signed in to a server that lives in the test. [answer] gets every request the sign-in itself does not need. */
class SignedInApp(private val answer: (RecordedRequest) -> MockResponse? = { null }) : AutoCloseable {
    val context = InstrumentationRegistry.getInstrumentation().targetContext
    val container: AppContainer = (context.applicationContext as ReiApplication).container
    val server = MockWebServer()
    val url: String

    init {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = when (request.requestUrl?.encodedPath) {
                "/api/health" -> json("""{"ok":true,"protocolVersion":3,"minClientProtocol":3}""")
                "/api/auth/state" -> json("""{"setupRequired":false,"signedIn":true,"totpEnabled":false}""")
                else -> answer(request) ?: json("""{"error":{"code":"unavailable","message":"Not in this test"}}""", 503)
            }
        }
        server.start()
        url = server.url("/").toString().removeSuffix("/")
        OfflineCleanup.run(context, container.offlineStore)
        CredentialStore(context).save(url, "token")
        container.sessionRepository.restore()
        waitUntil { container.sessionRepository.state.value.signedIn }
    }

    /** Lets the main thread work while waiting, whether or not the test runs on it. */
    fun waitUntil(condition: () -> Boolean) {
        val end = System.currentTimeMillis() + 10_000
        while (!condition()) {
            check(System.currentTimeMillis() < end) { "Timed out" }
            InstrumentationRegistry.getInstrumentation().waitForIdleSync()
            Thread.sleep(10)
        }
    }

    override fun close() {
        container.sessionRepository.disconnect()
        waitUntil { !container.sessionRepository.state.value.signedIn }
        OfflineCleanup.run(context, container.offlineStore)
        server.shutdown()
    }

    companion object {
        fun json(body: String, status: Int = 200): MockResponse =
            MockResponse().setResponseCode(status).setHeader("Content-Type", "application/json").setBody(body)
    }
}
