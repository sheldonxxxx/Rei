package dev.rei.android.data.offline

import dev.rei.android.data.ReiApi
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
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

class SyncEngineTest {
    private lateinit var server: MockWebServer
    private lateinit var store: FakeSyncStore
    private var authFailures = 0

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        store = FakeSyncStore()
        authFailures = 0
    }

    @After
    fun tearDown() {
        server.shutdown()
    }

    private fun engine(unmetered: Boolean = true, wifiOnly: Boolean = false): SyncEngine {
        val api = ReiApi(server.url("/").toString())
        return SyncEngine(
            store = store,
            apiProvider = { api },
            onAuthFailure = { authFailures += 1 },
            isUnmetered = { unmetered },
            wifiOnlyForLargeUploads = { wifiOnly },
        )
    }

    @Test
    fun knowledgeAppendFetchesTheLatestRevisionThenSaves() = runBlocking {
        store.knowledgeNodes["p1"] = node("p1", "Inbox", inbox = true)
        store.knowledgeBodies["p1"] = CachedKnowledgeBody("p1", "Old", emptyList(), 3, true, null, null, 0)
        server.enqueue(json(page("p1", "Old", revision = 3)))
        server.enqueue(json(page("p1", "Old\n\n> Clipped", revision = 4)))
        store.enqueue(
            OutboxOp.KnowledgeAppend,
            targetId = "p1",
            baseRevision = "3",
            payloadJson = OfflinePayloads.knowledge(KnowledgeWritePayload(appendText = "> Clipped")),
        )

        val outcome = engine().drain()

        assertFalse(outcome.retry)
        assertEquals(OutboxState.Done, store.outbox.values.single().state)
        assertEquals("Old\n\n> Clipped", store.knowledgeBodies["p1"]?.body)
        assertEquals("/api/knowledge/pages/p1", server.takeRequest().path)
        val save = server.takeRequest()
        assertEquals("PUT", save.method)
        assertEquals("/api/knowledge/pages/p1", save.path)
        val saved = save.body.readUtf8()
        assertTrue(saved.contains("\"baseRevision\":3"))
        assertTrue(saved.contains("Old\\n\\n> Clipped"))
    }

    @Test
    fun transientServerErrorsStayPendingPastFiveAttemptsAndPermanentErrorsFail() = runBlocking {
        store.enqueue(OutboxOp.KnowledgeCreate, null, null, OfflinePayloads.knowledge(KnowledgeWritePayload(title = "Note")))
        val id = store.outbox.keys.single()
        repeat(6) { attempt ->
            server.enqueue(json("""{"error":{"code":"unavailable","message":"Try later"}}""", responseCode = 503))
            val outcome = engine().drain()
            assertTrue(outcome.retry)
            assertEquals(OutboxState.Pending, store.outbox.getValue(id).state)
            assertEquals(attempt + 1, store.outbox.getValue(id).attemptCount)
        }
        server.enqueue(json("""{"error":{"code":"bad_request","message":"Invalid"}}""", responseCode = 400))
        val permanent = engine().drain()
        assertFalse(permanent.retry)
        assertEquals(OutboxState.Failed, store.outbox.getValue(id).state)
    }

    @Test
    fun oneItemTheServerCannotTakeLetsTheRestThroughAndFailsAfterFiveTries() = runBlocking {
        answerPages { title -> if (title == "Stuck") 500 else 200 }
        val stuck = enqueueNote("Stuck")
        repeat(4) { attempt ->
            val other = enqueueNote("Other $attempt")
            val outcome = engine().drain()
            assertTrue(outcome.retry)
            assertEquals(1, outcome.processed)
            assertEquals(OutboxState.Done, store.outbox.getValue(other).state)
            assertEquals(OutboxState.Pending, store.outbox.getValue(stuck).state)
            assertEquals(attempt + 1, store.outbox.getValue(stuck).attemptCount)
        }
        // Alone, it says nothing about whether the server takes work, so it waits.
        assertTrue(engine().drain().retry)
        assertEquals(OutboxState.Pending, store.outbox.getValue(stuck).state)

        enqueueNote("Last")
        assertFalse(engine().drain().retry)
        assertEquals(OutboxState.Failed, store.outbox.getValue(stuck).state)
        assertEquals("Try later", store.outbox.getValue(stuck).lastError)
    }

    @Test
    fun aServerThatIsDownFailsNothingAndIsNotSentTheWholeQueue() = runBlocking {
        var status = 503
        answerPages { status }
        val ids = List(7) { enqueueNote("Note $it") }
        repeat(20) {
            val before = server.requestCount
            assertTrue(engine().drain().retry)
            assertEquals(3, server.requestCount - before)
        }
        assertTrue(ids.all { store.outbox.getValue(it).state == OutboxState.Pending })
        // Every item had its turn, not only the oldest three.
        assertTrue(ids.all { store.outbox.getValue(it).attemptCount > 5 })

        status = 200
        val outcome = engine().drain()
        assertFalse(outcome.retry)
        assertEquals(7, outcome.processed)
        assertTrue(ids.all { store.outbox.getValue(it).state == OutboxState.Done })
    }

    @Test
    fun aLostConnectionStopsTheDrainAndCountsAgainstNothing() = runBlocking {
        val first = enqueueNote("First")
        val second = enqueueNote("Second")
        val url = server.url("/").toString()
        server.shutdown()
        val api = ReiApi(url)
        val offline = SyncEngine(store = store, apiProvider = { api })
        repeat(6) { assertTrue(offline.drain().retry) }
        for (id in listOf(first, second)) {
            assertEquals(OutboxState.Pending, store.outbox.getValue(id).state)
            assertEquals(0, store.outbox.getValue(id).attemptCount)
        }
    }

    @Test
    fun changesToOneThingKeepTheirOrderWhenTheFirstHasToWait() = runBlocking {
        val names = java.util.Collections.synchronizedList(mutableListOf<String>())
        var status = 500
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                names += Regex("name\":\"([^\"]*)").find(request.body.readUtf8())?.groupValues?.get(1).orEmpty()
                return if (status == 200) json("""{"file":${fileJson("f1", "x", "text/plain")}}""") else unavailable(status)
            }
        }
        for (name in listOf("one", "two")) {
            store.enqueue(OutboxOp.LibraryRenameFile, "f1", null, OfflinePayloads.rename(RenamePayload(name)))
        }
        assertTrue(engine().drain().retry)
        assertEquals(listOf("one"), names)
        status = 200
        assertFalse(engine().drain().retry)
        assertEquals(listOf("one", "one", "two"), names)
    }

    @Test
    fun anUploadWaitsForItsFolderAndFollowsItInTheSameDrain() = runBlocking {
        var folderStatus = 500
        val paths = java.util.Collections.synchronizedList(mutableListOf<String>())
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                paths += request.path.orEmpty()
                return when {
                    request.path == "/api/library/folders" ->
                        if (folderStatus == 200) {
                            json("""{"folder":{"id":"d1","parentId":null,"name":"Trip","createdAt":1,"updatedAt":1}}""")
                        } else {
                            unavailable(folderStatus)
                        }
                    request.path.orEmpty().startsWith("/api/files") ->
                        json("""{"file":${fileJson("f1", "a.txt", "text/plain")}}""")
                    else -> json(page("p1", "Body", revision = 1))
                }
            }
        }
        val folder = store.enqueue(OutboxOp.LibraryCreateFolder, "local-d", null, OfflinePayloads.folder(FolderPayload("Trip")))
        val upload = enqueueUpload("local-d")
        val note = enqueueNote("Note")

        assertTrue(engine().drain().retry)
        assertEquals(OutboxState.Done, store.outbox.getValue(note).state)
        assertEquals(OutboxState.Pending, store.outbox.getValue(upload).state)
        assertEquals(0, store.outbox.getValue(upload).attemptCount)
        assertFalse(paths.any { it.startsWith("/api/files") })

        // The folder failed last time, so the upload comes first now, waits, and goes once the folder is there.
        folderStatus = 200
        val outcome = engine().drain()
        assertFalse(outcome.retry)
        assertEquals(2, outcome.processed)
        assertEquals(OutboxState.Done, store.outbox.getValue(folder).state)
        assertEquals(OutboxState.Done, store.outbox.getValue(upload).state)
        assertEquals("/api/files?folder=d1", paths.last())
    }

    @Test
    fun workThatCanNeverGoFailsVisiblyAndLetsTheRestThrough() = runBlocking {
        answerPages { 200 }
        // Its folder failed: the folder's row asks the person, and the upload stays with it.
        val folder = store.enqueue(OutboxOp.LibraryCreateFolder, "local-d", null, OfflinePayloads.folder(FolderPayload("Trip")))
        store.markFailed(folder, "invalid")
        val waiting = enqueueUpload("local-d")
        val orphan = enqueueUpload("local-gone")
        val fileGone = enqueueUpload(null, staged = File("/nonexistent/staged"))
        val note = enqueueNote("Note")

        val outcome = engine().drain()

        assertFalse(outcome.retry)
        assertEquals(OutboxState.Pending, store.outbox.getValue(waiting).state)
        assertEquals(OutboxState.Failed, store.outbox.getValue(orphan).state)
        assertEquals(SyncErrors.FolderMissing, store.outbox.getValue(orphan).lastError)
        assertEquals(OutboxState.Failed, store.outbox.getValue(fileGone).state)
        assertEquals(SyncErrors.FileMissing, store.outbox.getValue(fileGone).lastError)
        assertEquals(OutboxState.Done, store.outbox.getValue(note).state)
        assertEquals(1, server.requestCount)
    }

    @Test
    fun concurrentRewriteDuringKnowledgeSaveKeepsNewerDraftAndAdvancesBaseRevision() = runBlocking {
        store.knowledgeNodes["p1"] = node("p1", "Note", inbox = false)
        store.knowledgeBodies["p1"] = CachedKnowledgeBody("p1", "v1", emptyList(), 3, true, null, null, 0)
        val id = store.enqueue(
            OutboxOp.KnowledgeSave,
            targetId = "p1",
            baseRevision = "3",
            payloadJson = OfflinePayloads.knowledge(KnowledgeWritePayload(title = "Note", body = "v1")),
        )
        val putStarted = CountDownLatch(1)
        val releasePut = CountDownLatch(1)
        val bodies = java.util.Collections.synchronizedList(mutableListOf<String>())
        var puts = 0
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val raw = request.body.readUtf8()
                bodies += raw
                puts += 1
                return if (puts == 1) {
                    putStarted.countDown()
                    releasePut.await(5, TimeUnit.SECONDS)
                    json(page("p1", "v1", revision = 4))
                } else {
                    json(page("p1", "v2", revision = 5))
                }
            }
        }
        val drainJob = async(Dispatchers.IO) { engine().drain() }
        assertTrue(putStarted.await(3, TimeUnit.SECONDS))
        // Simulate a newer edit arriving while the first PUT is in flight.
        store.knowledgeBodies["p1"] = CachedKnowledgeBody("p1", "v2", emptyList(), 3, true, null, null, 0)
        store.rewritePayload(
            id,
            OutboxOp.KnowledgeSave,
            OfflinePayloads.knowledge(KnowledgeWritePayload(title = "Note", body = "v2")),
            "3",
            "p1",
        )
        releasePut.countDown()

        val outcome = drainJob.await()
        assertFalse(outcome.retry)
        assertEquals(OutboxState.Done, store.outbox.getValue(id).state)
        assertEquals(2, puts)
        assertTrue(bodies[0].contains("\"baseRevision\":3"))
        assertTrue(bodies[0].contains("\"body\":\"v1\""))
        assertTrue(bodies[1].contains("\"baseRevision\":4"))
        assertTrue(bodies[1].contains("\"body\":\"v2\""))
        assertEquals("v2", store.knowledgeBodies["p1"]?.body)
        assertEquals(5, store.knowledgeBodies["p1"]?.baseRevision)
    }

    @Test
    fun concurrentRewriteDuringKnowledgeCreateConvertsToSaveOnCreatedPage() = runBlocking {
        val id = store.enqueue(
            OutboxOp.KnowledgeCreate,
            targetId = null,
            baseRevision = null,
            payloadJson = OfflinePayloads.knowledge(KnowledgeWritePayload(title = "Draft", body = "first")),
        )
        val postStarted = CountDownLatch(1)
        val releasePost = CountDownLatch(1)
        val requests = java.util.Collections.synchronizedList(mutableListOf<Pair<String, String>>())
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                requests += "${request.method} ${request.path}" to request.body.readUtf8()
                return if (request.method == "POST") {
                    postStarted.countDown()
                    releasePost.await(5, TimeUnit.SECONDS)
                    json(page("p-new", "first", revision = 1))
                } else {
                    json(page("p-new", "second", revision = 2))
                }
            }
        }
        val drainJob = async(Dispatchers.IO) { engine().drain() }
        assertTrue(postStarted.await(3, TimeUnit.SECONDS))
        store.rewritePayload(
            id,
            OutboxOp.KnowledgeCreate,
            OfflinePayloads.knowledge(KnowledgeWritePayload(title = "Draft", body = "second")),
            null,
        )
        releasePost.countDown()

        val outcome = drainJob.await()
        assertFalse(outcome.retry)
        assertEquals(OutboxState.Done, store.outbox.getValue(id).state)
        assertEquals("p-new", store.outbox.getValue(id).targetId)
        assertEquals(2, requests.size)
        assertEquals("POST /api/knowledge/pages", requests[0].first)
        assertEquals("PUT /api/knowledge/pages/p-new", requests[1].first)
        assertTrue(requests[1].second.contains("\"baseRevision\":1"))
        assertTrue(requests[1].second.contains("\"body\":\"second\""))
        assertEquals("second", store.knowledgeBodies["p-new"]?.body)
    }

    @Test
    fun saveAsCopyUsesQueuedPayloadInsteadOfOverwrittenServerBodyAndClearsConflict() = runBlocking {
        store.knowledgeNodes["p1"] = node("p1", "Trip", inbox = false)
        // Cached body already reflects server words instead of the local queued edit.
        store.knowledgeBodies["p1"] = CachedKnowledgeBody("p1", "Server words", emptyList(), 4, true, "Server words", 4, 0)
        val saveId = store.enqueue(
            OutboxOp.KnowledgeSave,
            targetId = "p1",
            baseRevision = "3",
            payloadJson = OfflinePayloads.knowledge(KnowledgeWritePayload(title = "My Trip", body = "Queued edit")),
        )
        store.markConflict(saveId, "conflict")

        engine().saveAsCopy(saveId)

        assertNull(store.outbox[saveId])
        val saveCopy = OfflinePayloads.decodeKnowledge(store.outbox.values.single().payloadJson)
        assertEquals("My Trip (Conflict copy)", saveCopy.title)
        assertEquals("Queued edit", saveCopy.body)
        assertFalse(store.knowledgeBodies.getValue("p1").localDirty)
        assertNull(store.knowledgeBodies.getValue("p1").conflictServerBody)

        // Append conflict copy takes appendText rather than the server body.
        store.knowledgeBodies["p2"] = CachedKnowledgeBody("p2", "Server inbox", emptyList(), 2, true, "Server inbox", 2, 0)
        val appendId = store.enqueue(
            OutboxOp.KnowledgeAppend,
            targetId = "p2",
            baseRevision = "1",
            payloadJson = OfflinePayloads.knowledge(KnowledgeWritePayload(title = "Inbox", appendText = "Queued clip")),
        )
        store.markConflict(appendId, "conflict")

        engine().saveAsCopy(appendId)

        val appendCopy = store.outbox.values.first { it.id != store.outbox.keys.first() }
        assertEquals("Queued clip", OfflinePayloads.decodeKnowledge(appendCopy.payloadJson).body)
        assertFalse(store.knowledgeBodies.getValue("p2").localDirty)
    }

    @Test
    fun discardingKnowledgeEditClearsDirtyDraftOrRestoresConflictSnapshot() = runBlocking {
        // Without a conflict snapshot, the dirty cached body is removed so the next fetch reloads clean server text.
        store.knowledgeNodes["p1"] = node("p1", "Draft", inbox = false)
        store.knowledgeBodies["p1"] = CachedKnowledgeBody("p1", "Bad edit", emptyList(), 2, true, null, null, 0)
        val saveId = store.enqueue(
            OutboxOp.KnowledgeSave,
            targetId = "p1",
            baseRevision = "2",
            payloadJson = OfflinePayloads.knowledge(KnowledgeWritePayload(title = "Draft", body = "Bad edit")),
        )
        store.markFailed(saveId, "invalid")

        engine().discard(saveId)

        assertNull(store.outbox[saveId])
        assertNull(store.knowledgeBodies["p1"])

        // With a conflict snapshot, discarding restores the server copy cleanly.
        store.knowledgeNodes["p2"] = node("p2", "Conflicted", inbox = false)
        store.knowledgeBodies["p2"] = CachedKnowledgeBody("p2", "Bad edit", emptyList(), 2, true, "Server text", 3, 0)
        val conflictId = store.enqueue(
            OutboxOp.KnowledgeSave,
            targetId = "p2",
            baseRevision = "2",
            payloadJson = OfflinePayloads.knowledge(KnowledgeWritePayload(title = "Conflicted", body = "Bad edit")),
        )
        store.markConflict(conflictId, "conflict")

        engine().discard(conflictId)

        assertNull(store.outbox[conflictId])
        assertEquals("Server text", store.knowledgeBodies["p2"]?.body)
        assertEquals(3, store.knowledgeBodies["p2"]?.baseRevision)
        assertFalse(store.knowledgeBodies.getValue("p2").localDirty)
    }

    @Test
    fun staleBaseMarksAConflictAndBothResolutionsKeepTheirData() = runBlocking {
        store.knowledgeNodes["p1"] = node("p1", "Inbox", inbox = true)
        store.knowledgeBodies["p1"] = CachedKnowledgeBody("p1", "Local", emptyList(), 3, true, null, null, 0)
        server.enqueue(json(page("p1", "Old", revision = 3)))
        server.enqueue(json("""{"error":{"code":"conflict","message":"A newer revision exists"}}""", responseCode = 409))
        server.enqueue(json(page("p1", "Server body", revision = 4)))
        val id = store.enqueue(
            OutboxOp.KnowledgeAppend,
            targetId = "p1",
            baseRevision = "3",
            payloadJson = OfflinePayloads.knowledge(KnowledgeWritePayload(appendText = "Local")),
        )

        engine().drain()

        assertEquals(OutboxState.Conflict, store.outbox.getValue(id).state)
        assertEquals("Server body", store.knowledgeBodies["p1"]?.conflictServerBody)
        assertEquals(4, store.knowledgeBodies["p1"]?.conflictServerRevision)

        engine().keepMine(id)
        assertEquals(OutboxState.Pending, store.outbox.getValue(id).state)
        assertEquals("4", store.outbox.getValue(id).baseRevision)
        assertEquals(4, store.knowledgeBodies["p1"]?.baseRevision)

        engine().keepServer(id)
        assertNull(store.outbox[id])
        assertEquals("Server body", store.knowledgeBodies["p1"]?.body)
        assertFalse(store.knowledgeBodies.getValue("p1").localDirty)
    }

    @Test
    fun conflictCanBecomeANewCopy() = runBlocking {
        store.knowledgeNodes["p1"] = node("p1", "Trip", inbox = false)
        store.knowledgeBodies["p1"] = CachedKnowledgeBody("p1", "My local words", emptyList(), 3, true, "Server words", 4, 0)
        val id = store.enqueue(
            OutboxOp.KnowledgeSave,
            targetId = "p1",
            baseRevision = "3",
            payloadJson = OfflinePayloads.knowledge(KnowledgeWritePayload(title = "Trip", body = "My local words")),
        )
        store.markConflict(id, "conflict")

        engine().saveAsCopy(id)

        assertNull(store.outbox[id])
        val copy = store.outbox.values.single()
        assertEquals(OutboxOp.KnowledgeCreate, copy.op)
        val payload = OfflinePayloads.decodeKnowledge(copy.payloadJson)
        assertEquals("Trip (Conflict copy)", payload.title)
        assertEquals("My local words", payload.body)
    }

    @Test
    fun knowledgeCreateKeepsTheCreatedTargetWhenDone() = runBlocking {
        server.enqueue(json(page("p1", "Body", revision = 1)))
        val id = store.enqueue(
            OutboxOp.KnowledgeCreate,
            null,
            null,
            OfflinePayloads.knowledge(KnowledgeWritePayload(title = "Note", body = "Body")),
        )

        engine().drain()

        val item = store.outbox.getValue(id)
        assertEquals(OutboxState.Done, item.state)
        assertEquals("p1", item.targetId)
    }

    @Test
    fun knowledgeCreateWithARecordedTargetDoesNotCreateAgain() = runBlocking {
        val id = store.enqueue(
            OutboxOp.KnowledgeCreate,
            targetId = "p1",
            baseRevision = null,
            payloadJson = OfflinePayloads.knowledge(KnowledgeWritePayload(title = "Note", body = "Body")),
        )

        engine().drain()

        assertEquals(0, server.requestCount)
        assertEquals(OutboxState.Done, store.outbox.getValue(id).state)
    }

    @Test
    fun uploadAsNewFileClearsTheOldTargetAndBaseVersion() = runBlocking {
        val id = store.enqueue(
            OutboxOp.LibraryUploadVersion,
            targetId = "f1",
            baseRevision = "v1",
            payloadJson = OfflinePayloads.upload(
                LibraryUploadPayload(localId = "f1", fileName = "doc.txt", mimeType = "text/plain", folderId = "folder-1"),
            ),
            stagedFilePath = "/tmp/staged",
        )
        store.libraryFiles["f1"] = CachedLibraryFile(
            "f1", "folder-1", "doc.txt", "text/plain", 12, "v1", false, false, 0, "/tmp/staged", "v1", null,
        )

        engine().uploadAsNewFile(id)

        val item = store.outbox.getValue(id)
        assertEquals(OutboxOp.LibraryUploadNew, item.op)
        assertEquals(OutboxState.Pending, item.state)
        assertNull(item.targetId)
        assertNull(item.baseRevision)
        val payload = OfflinePayloads.decodeUpload(item.payloadJson)
        assertEquals("", payload?.localId)
        assertEquals("folder-1", payload?.folderId)
    }

    @Test
    fun unauthorizedHaltsWithoutDeletingTheOutbox() = runBlocking {
        server.enqueue(json("""{"error":{"code":"unauthorized","message":"Sign in again"}}""", responseCode = 401))
        val id = store.enqueue(OutboxOp.KnowledgeCreate, null, null, OfflinePayloads.knowledge(KnowledgeWritePayload(title = "Note")))

        val outcome = engine().drain()

        assertTrue(outcome.authFailure)
        assertFalse(outcome.retry)
        assertEquals(1, authFailures)
        assertEquals(OutboxState.Pending, store.outbox.getValue(id).state)
    }

    @Test
    fun libraryUploadStreamsTheStagedFileAndReplacesThePlaceholder() = runBlocking {
        val staged = File.createTempFile("rei-upload", ".txt").apply { writeText("hello library") }
        store.libraryFiles["local-1"] = CachedLibraryFile(
            "local-1", null, "hello.txt", "text/plain", 0, "", false, false, 0, staged.absolutePath, "", null,
        )
        server.enqueue(json("""{"file":${fileJson("f1", "hello.txt", "text/plain")}}"""))
        store.enqueue(
            OutboxOp.LibraryUploadNew,
            targetId = "local-1",
            baseRevision = null,
            payloadJson = OfflinePayloads.upload(
                LibraryUploadPayload(localId = "local-1", fileName = "hello.txt", mimeType = "text/plain"),
            ),
            stagedFilePath = staged.absolutePath,
        )

        engine().drain()

        val request = server.takeRequest()
        assertEquals("POST", request.method)
        assertEquals("/api/files", request.path)
        val body = request.body.readUtf8()
        assertTrue(body.contains("hello.txt"))
        assertTrue(body.contains("hello library"))
        assertFalse(staged.exists())
        assertEquals(OutboxState.Done, store.outbox.values.single().state)
        assertTrue(store.libraryFiles.containsKey("f1"))
        assertNull(store.libraryFiles["local-1"])
    }

    /** Holds the first upload back until [meanwhile] has run, as another app saving during it would. */
    private fun drainWhile(meanwhile: () -> Unit): List<Pair<String, String>> = runBlocking {
        val started = CountDownLatch(1)
        val release = CountDownLatch(1)
        val requests = java.util.Collections.synchronizedList(mutableListOf<Pair<String, String>>())
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                requests += "${request.method} ${request.path}" to request.body.readUtf8()
                val count = requests.size
                if (count == 1) {
                    started.countDown()
                    release.await(5, TimeUnit.SECONDS)
                }
                return json("""{"file":${fileJson("f1", "a.txt", "text/plain", version = "made$count")}}""")
            }
        }
        val drain = async(Dispatchers.IO) { engine().drain() }
        assertTrue(started.await(3, TimeUnit.SECONDS))
        meanwhile()
        release.countDown()
        assertFalse(drain.await().retry)
        assertTrue(store.outbox.values.all { it.state == OutboxState.Done })
        requests
    }

    private fun staged(text: String) = File.createTempFile("rei-upload", ".txt").apply {
        writeText(text)
        deleteOnExit()
    }

    private fun uploadPayload(name: String = "a.txt") =
        OfflinePayloads.upload(LibraryUploadPayload(localId = "local-1", fileName = name, mimeType = "text/plain"))

    @Test
    fun aFileSavedAgainWhileItsFirstUploadRunsBecomesItsNextVersion() {
        val second = staged("second")
        val id = store.enqueue(OutboxOp.LibraryUploadNew, "local-1", null, uploadPayload(), staged("first").path)
        val requests = drainWhile {
            store.outbox[id] = store.outbox.getValue(id).copy(stagedFilePath = second.path, state = OutboxState.Pending)
        }
        assertEquals(listOf("POST /api/files", "POST /api/files/f1/versions?baseVersionId=made1"), requests.map { it.first })
        assertTrue(requests[1].second.contains("second"))
        assertEquals("made2", store.libraryFiles.getValue("f1").latestVersionId)
        assertNull(store.libraryFiles.getValue("f1").localCachePath)
    }

    @Test
    fun anEditSavedWhileTheLastOneUploadsDoesNotConflictWithIt() {
        val id = store.enqueue(OutboxOp.LibraryUploadVersion, "f1", "v0", uploadPayload(), staged("first").path)
        val requests = drainWhile {
            store.outbox[id] = store.outbox.getValue(id).copy(stagedFilePath = staged("second").path, state = OutboxState.Pending)
        }
        assertEquals(
            listOf("POST /api/files/f1/versions?baseVersionId=v0", "POST /api/files/f1/versions?baseVersionId=made1"),
            requests.map { it.first },
        )
    }

    @Test
    fun aSecondUploadQueuedForTheSameNewFileMakesNoSecondFile() {
        store.enqueue(OutboxOp.LibraryUploadNew, "local-1", null, uploadPayload(), staged("first").path)
        store.enqueue(OutboxOp.LibraryUploadNew, "local-1", null, uploadPayload(), staged("second").path)
        val requests = drainWhile {}
        assertEquals(listOf("POST /api/files", "POST /api/files/f1/versions?baseVersionId=made1"), requests.map { it.first })
    }

    @Test
    fun aNameGivenDuringTheUploadIsSentAfterIt() {
        val id = store.enqueue(OutboxOp.LibraryUploadNew, "local-1", null, uploadPayload(), staged("first").path)
        val requests = drainWhile { store.outbox[id] = store.outbox.getValue(id).copy(payloadJson = uploadPayload("b.txt")) }
        assertEquals(listOf("POST /api/files", "PATCH /api/files/f1"), requests.map { it.first })
        assertTrue(requests[1].second.contains("b.txt"))
    }

    @Test
    fun aPageWhoseAnswerWasLostIsNotMadeAgain() = runBlocking {
        val sent = KnowledgeWritePayload(title = "Trip  plan", body = "Day 1")
        val made = """{"id":"p1","parentId":null,"title":"Trip plan","description":"","updatedAt":1,"updatedBy":{"kind":"user","id":"u1","name":"Me"},"locked":false,"pinned":false,"inbox":false,"childCount":0,"trashedAt":null}"""
        val requests = mutableListOf<String>()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                requests += "${request.method} ${request.path}"
                return when {
                    request.path == "/api/knowledge/tree" -> json("""{"nodes":[$made],"pages":[$made]}""")
                    request.method == "PUT" -> json(page("p1", "Day 1 and 2", revision = 2, title = "Trip plan"))
                    else -> json(page("p1", "Day 1", revision = 1, title = "Trip plan"))
                }
            }
        }
        val same = store.enqueue(OutboxOp.KnowledgeCreate, null, null, OfflinePayloads.knowledge(sent.copy(unconfirmed = sent.asUnconfirmed())))
        engine().drain()
        assertEquals(listOf("GET /api/knowledge/tree", "GET /api/knowledge/pages/p1"), requests)
        assertEquals("p1", store.outbox.getValue(same).targetId)

        // The person wrote on in the meantime: the page that exists takes the new text.
        requests.clear()
        val changed = sent.copy(body = "Day 1 and 2", unconfirmed = sent.asUnconfirmed())
        store.enqueue(OutboxOp.KnowledgeCreate, null, null, OfflinePayloads.knowledge(changed))
        engine().drain()
        assertEquals("PUT /api/knowledge/pages/p1", requests.last())
        assertEquals("Day 1 and 2", store.knowledgeBodies.getValue("p1").body)
        assertFalse(requests.any { it.startsWith("POST") })
    }

    @Test
    fun aSaveThatWentThroughWithoutAnAnswerIsNoConflict() = runBlocking {
        store.knowledgeNodes["p1"] = node("p1", "Inbox", inbox = false)
        store.knowledgeBodies["p1"] = CachedKnowledgeBody("p1", "Mine", emptyList(), 3, true, null, null, 0)
        val id = store.enqueue(
            OutboxOp.KnowledgeSave, "p1", "3", OfflinePayloads.knowledge(KnowledgeWritePayload(title = "Inbox", body = "Mine")),
        )
        server.enqueue(json("""{"error":{"code":"conflict","message":"Changed"}}""", responseCode = 409))
        server.enqueue(json(page("p1", "Mine", revision = 4)))
        engine().drain()
        assertEquals(OutboxState.Done, store.outbox.getValue(id).state)
        assertEquals(4, store.knowledgeBodies.getValue("p1").baseRevision)
        assertFalse(store.knowledgeBodies.getValue("p1").localDirty)
    }

    @Test
    fun tagsSharedToAPageJoinTheOnesItHas() = runBlocking {
        store.enqueue(
            OutboxOp.KnowledgeAppend, "p1", null,
            OfflinePayloads.knowledge(KnowledgeWritePayload(appendText = "Clip", tags = listOf("travel", "Food"))),
        )
        server.enqueue(json(page("p1", "Old", revision = 3, tags = listOf("Travel"))))
        server.enqueue(json(page("p1", "Old\n\nClip", revision = 4, tags = listOf("Travel", "Food"))))
        engine().drain()
        server.takeRequest()
        assertTrue(server.takeRequest().body.readUtf8().contains(""""tags":["Travel","Food"]"""))
    }

    @Test
    fun unmeteredOnlyWorkStaysQueuedOnAMeteredConnection() = runBlocking {
        store.enqueue(
            OutboxOp.LibraryUploadNew,
            targetId = "local-1",
            baseRevision = null,
            payloadJson = OfflinePayloads.upload(LibraryUploadPayload(localId = "local-1", fileName = "big.bin", mimeType = "application/octet-stream")),
            stagedFilePath = "/tmp/missing",
            requiresUnmetered = true,
        )

        val outcome = engine(unmetered = false, wifiOnly = true).drain()

        assertEquals(0, outcome.processed)
        assertEquals(0, server.requestCount)
    }

    @Test
    fun drainAbortsWithoutSendingWhenStoreBelongsToAnotherServer() = runBlocking {
        store.ownerUrl = "https://server-a.example"
        store.enqueue(OutboxOp.KnowledgeCreate, null, null, OfflinePayloads.knowledge(KnowledgeWritePayload(title = "Private")))

        val outcome = engine().drain()

        assertEquals(0, outcome.processed)
        assertEquals(0, server.requestCount)
        assertEquals(OutboxState.Pending, store.outbox.values.single().state)
    }

    private fun enqueueNote(title: String): String =
        store.enqueue(OutboxOp.KnowledgeCreate, null, null, OfflinePayloads.knowledge(KnowledgeWritePayload(title = title)))

    private fun enqueueUpload(
        folderId: String?,
        staged: File = File.createTempFile("rei-upload", ".txt").apply {
            writeText("hello")
            deleteOnExit()
        },
    ): String = store.enqueue(
        OutboxOp.LibraryUploadNew,
        targetId = null,
        baseRevision = null,
        payloadJson = OfflinePayloads.upload(LibraryUploadPayload(fileName = "a.txt", mimeType = "text/plain", folderId = folderId)),
        stagedFilePath = staged.path,
    )

    /** Answers each new page with the status its title gets. */
    private fun answerPages(statusFor: (title: String) -> Int) {
        var made = 0
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val title = Regex("title\":\"([^\"]*)").find(request.body.readUtf8())?.groupValues?.get(1).orEmpty()
                val status = statusFor(title)
                return if (status == 200) json(page("p${++made}", "Body", revision = 1)) else unavailable(status)
            }
        }
    }

    private fun unavailable(status: Int) =
        json("""{"error":{"code":"unavailable","message":"Try later"}}""", responseCode = status)

    private fun node(id: String, title: String, inbox: Boolean) = CachedKnowledgeNode(
        id = id,
        parentId = null,
        title = title,
        description = "",
        pinned = false,
        locked = false,
        revision = 3,
        inbox = inbox,
        updatedAt = 1,
        syncedAt = 0,
    )

    private fun page(
        id: String,
        body: String,
        revision: Int,
        title: String = "Inbox",
        tags: List<String> = emptyList(),
    ): String = """
        {
          "page": {
            "id": "$id", "parentId": null, "title": "$title", "description": "",
            "metadata": {"tags": ${tags.map { JsonPrimitive(it) }}}, "revision": $revision, "locked": false, "pinned": false,
            "inbox": true, "external": false,
            "createdBy": {"kind":"user","id":"u1","name":"Me"},
            "createdAt": 1, "updatedBy": {"kind":"user","id":"u1","name":"Me"}, "updatedAt": 1,
            "activityAt": 1, "trashedAt": null
          },
          "body": ${JsonPrimitive(body)},
          "ancestors": [], "children": [], "backlinks": [], "files": [], "revisions": []
        }
    """.trimIndent()

    private fun fileJson(id: String, name: String, mime: String, version: String = "v1"): String = """
        {
          "id": "$id", "name": "$name", "origin": "upload", "creator": "Me",
          "createdAt": 1, "updatedAt": 1, "folderId": null, "favorite": false, "trashedAt": null,
          "current": {
            "fileId": "$id", "versionId": "$version", "attachmentId": "a1", "number": 1,
            "name": "$name", "mediaType": "$mime", "size": 13, "createdAt": 1, "creator": "Me"
          }
        }
    """.trimIndent()

    private fun json(body: String, responseCode: Int = 200) = MockResponse()
        .setResponseCode(responseCode)
        .setHeader("Content-Type", "application/json")
        .setBody(body)
}
