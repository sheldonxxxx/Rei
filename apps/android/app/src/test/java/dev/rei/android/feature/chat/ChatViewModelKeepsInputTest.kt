package dev.rei.android.feature.chat

import android.content.SharedPreferences
import androidx.lifecycle.viewModelScope
import dev.rei.android.R
import dev.rei.android.chatDraftKey
import dev.rei.android.data.ChatCatalogRepository
import dev.rei.android.data.CredentialsGateway
import dev.rei.android.data.LocationFix
import dev.rei.android.data.SavedConnection
import dev.rei.android.data.SessionRepository
import dev.rei.android.data.offline.FakeOfflineReadCache
import dev.rei.android.di.AppDispatchers
import dev.rei.android.ui.UiText
import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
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
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

/** What a chat keeps, and where, when Rei refuses or loses what you sent. */
@OptIn(ExperimentalCoroutinesApi::class)
class ChatViewModelKeepsInputTest {
    private val mainThread = Executors.newSingleThreadExecutor().asCoroutineDispatcher()
    private val dispatchers = AppDispatchers(io = Dispatchers.IO, default = Dispatchers.Default, main = mainThread)
    private val prefs = InMemoryPreferences()

    @Before
    fun setUp() = Dispatchers.setMain(mainThread)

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


    private fun json(body: String, status: Int = 200) = MockResponse().setResponseCode(status)
        .setHeader("Content-Type", "application/json")
        .setBody(body)

    private val refused = json("""{"error":"no","message":"Not now."}""", 409)

    private fun view(id: String, items: String, before: String?) = """
        {"session":{"id":"$id","agentId":"a1","origin":"user","pinned":false,"title":"Chat","status":"idle","preview":"","parentSessionId":null,
        "forkedFrom":null,"depth":0,"profile":"standard","taint":[],"pendingApprovals":0,"unread":0,"browser":null,"createdAt":1,"updatedAt":2},
        "$items":[${message(id, "m1")}],"runs":[],"before":${before?.let { "\"$it\"" }},"live":null}
    """.replace("\n", "")

    private fun message(session: String, id: String) =
        """{"id":"$id","sessionId":"$session","role":"user","runId":null,"text":"Hello","status":"complete","requestId":null,"createdAt":10,
        "attachments":[],"parts":[{"type":"text","text":"Hello"}],"forkable":true,"editable":true}""".replace("\n", "")

    /** Opens chat s1 on a server that answers [post] for what the chat sends. */
    private fun chat(
        older: () -> MockResponse = { MockResponse().setResponseCode(404) },
        before: String? = null,
        post: (RecordedRequest) -> MockResponse,
        test: suspend (ChatViewModel, ChatCatalogRepository, String) -> Unit,
    ) = runBlocking {
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    val path = request.requestUrl?.encodedPath.orEmpty()
                    val id = path.split("/").getOrNull(3).orEmpty()
                    return when {
                        path == "/api/health" -> json("""{"ok":true,"protocolVersion":3,"minClientProtocol":3}""")
                        path == "/api/auth/state" -> json("""{"setupRequired":false,"signedIn":true,"totpEnabled":false}""")
                        path == "/api/models" -> json("""{"default":"m","models":[],"labels":{},"thinkingLevels":{}}""")
                        path == "/api/stream" -> MockResponse().setHeader("Content-Type", "text/event-stream").setBody(": ping\n\n")
                        path.endsWith("/stream") -> MockResponse().setHeader("Content-Type", "text/event-stream")
                            .setBody("event: snapshot\ndata: {\"epoch\":\"e1\",\"rev\":1,\"view\":${view(id, "items", before)}}\n\n")
                            .setSocketPolicy(okhttp3.mockwebserver.SocketPolicy.KEEP_OPEN)
                        path.endsWith("/transcript") -> older()
                        request.method == "POST" -> post(request)
                        path == "/api/sessions/$id" && id.isNotEmpty() -> json(view(id, "messages", before))
                        else -> MockResponse().setResponseCode(404)
                    }
                }
            }
            val url = server.url("/").toString().removeSuffix("/")
            val scope = CoroutineScope(SupervisorJob() + mainThread)
            val session = SessionRepository(scope, FakeCredentials(SavedConnection(url, "tok")), dispatchers, autoRestore = false)
            val catalog = ChatCatalogRepository(scope, session, prefs, dispatchers, offlineStore = FakeOfflineReadCache())
            val vm = ChatViewModel(session, catalog, prefs, ShowDetailsStore(InMemoryPreferences()), dispatchers)
            try {
                session.restore()
                withTimeout(5_000) { session.state.first { it.signedIn } }
                withContext(mainThread) {
                    catalog.openChat("s1")
                    vm.setVisible(true)
                    session.foreground(true)
                }
                withTimeout(5_000) { vm.state.first { it.sessionId == "s1" && it.messages.isNotEmpty() } }
                test(vm, catalog, url)
            } finally {
                // What the chat still does ends before Dispatchers.Main goes away, or it fails a later test.
                vm.viewModelScope.coroutineContext.job.cancelAndJoin()
                scope.coroutineContext.job.cancelAndJoin()
            }
        }
    }

    private suspend fun ChatViewModel.until(what: (ChatUiState) -> Boolean) = withTimeout(5_000) { state.first(what) }

    @Test
    fun anEditReiRefusesStaysInTheSheetWithTheReason() = chat(post = { refused }) { vm, _, _ ->
        val message = vm.state.value.messages.single()
        var accepted = false
        withContext(mainThread) { vm.edit(message, "Better words", onAccepted = { accepted = true }) }
        val failed = vm.until { it.editSend?.sending == false }
        assertEquals("m1", failed.editSend?.messageId)
        assertNotNull(failed.editSend?.error)
        assertFalse(accepted)
        assertEquals("the sheet still holds it", "", failed.draft)
    }

    @Test
    fun anEditRefusedAfterItsSheetClosedComesBackToTheComposer() {
        val answer = CountDownLatch(1)
        chat(post = { answer.await(5, TimeUnit.SECONDS); refused }) { vm, _, _ ->
            withContext(mainThread) {
                vm.edit(vm.state.value.messages.single(), "Better words")
                vm.closeEdit()
            }
            answer.countDown()
            assertEquals("Better words", vm.until { it.draft.isNotEmpty() }.draft)
        }
    }

    @Test
    fun aCompactReiRefusesLeavesAnotherChatsDraftAlone() {
        val answer = CountDownLatch(1)
        chat(post = { answer.await(5, TimeUnit.SECONDS); refused }) { vm, catalog, url ->
            withContext(mainThread) {
                vm.editDraft("/compact keep the dates")
                vm.compact("keep the dates")
            }
            assertEquals("", vm.until { it.draft.isEmpty() }.draft)
            withContext(mainThread) { catalog.openChat("s2") }
            vm.until { it.sessionId == "s2" }
            withContext(mainThread) { vm.editDraft("Typed in the other chat") }
            answer.countDown()
            withTimeout(5_000) { while (prefs.getString(chatDraftKey(url, "s1"), "") != "/compact keep the dates") delay(10) }
            assertFalse(prefs.getString(chatDraftKey(url, "s2"), "").orEmpty().contains("/compact"))
            withContext(mainThread) { catalog.openChat("s1") }
            assertEquals("/compact keep the dates", vm.until { it.sessionId == "s1" && it.draft.isNotEmpty() }.draft)
        }
    }

    @Test
    fun aRetriedMessageStillCarriesItsLocation() {
        val bodies = Collections.synchronizedList(mutableListOf<String>())
        chat(post = { bodies += it.body.readUtf8(); MockResponse().setResponseCode(503) }) { vm, catalog, _ ->
            withContext(mainThread) {
                vm.attachLocation { LocationFix(35.0, 139.0, 10.0, 5, "fine") }
            }
            vm.until { it.attachedLocation != null && !it.locating }
            withContext(mainThread) {
                vm.editDraft("Where am I?")
                vm.send()
            }
            vm.until { it.pending?.failed == true }
            assertTrue("$bodies", bodies.any { "Where am I?" in it && "\"longitude\":139" in it })

            // Another chat and back: the send is read from the phone again.
            withContext(mainThread) { catalog.openChat("s2") }
            vm.until { it.sessionId == "s2" }
            withContext(mainThread) { catalog.openChat("s1") }
            assertEquals(139.0, vm.until { it.sessionId == "s1" && it.pending != null }.pending?.location?.longitude)
        }
    }

    @Test
    fun aLocationThatCannotBeFoundIsSaidAndCanBeTriedAgain() = chat(post = { refused }) { vm, _, _ ->
        withContext(mainThread) { vm.attachLocation { throw IllegalStateException("off") } }
        val state = vm.until { it.notice != null }
        assertFalse(state.locating)
        assertNull(state.attachedLocation)
        assertEquals(UiText.Resource(R.string.location_err_unavailable), state.notice)
    }

    @Test
    fun sharedTextKeepsTheReferencesOfTheDraft() = chat(post = { refused }) { vm, _, _ ->
        withContext(mainThread) {
            vm.addContext(ContextChoice(ContextKind.Knowledge, "p1", "Notes"), "Ask @No", 4, 7)
            vm.acceptShareHandoff("Shared words", emptyList())
        }
        val state = vm.until { it.draft.endsWith("Shared words") }
        val mention = state.mentions.single()
        assertEquals("p1", mention.id)
        assertEquals("@Notes", state.draft.substring(mention.start, mention.end))
    }

    @Test
    fun earlierMessagesLoadAboveTheChat() = chat(
        before = "m0",
        older = { json("""{"items":[${message("s1", "m0")}],"before":null}""") },
        post = { refused },
    ) { vm, _, _ ->
        withContext(mainThread) { vm.loadOlder() }
        val state = vm.until { it.olderLoaded && !it.loadingOlder }
        assertEquals(listOf("m0", "m1"), state.messages.map { it.id })
        assertNull(state.olderPageCursor)
    }
}
