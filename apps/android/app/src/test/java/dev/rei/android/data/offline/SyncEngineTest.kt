package dev.rei.android.data.offline

import dev.rei.android.data.ReiApi
import java.io.File
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonPrimitive
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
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
    fun transientServerErrorsStayQueuedUntilTheAttemptLimit() = runBlocking {
        store.enqueue(OutboxOp.KnowledgeCreate, null, null, OfflinePayloads.knowledge(KnowledgeWritePayload(title = "Note")))
        val id = store.outbox.keys.single()
        repeat(4) {
            server.enqueue(json("""{"error":{"code":"unavailable","message":"Try later"}}""", responseCode = 503))
            val outcome = engine().drain()
            assertTrue(outcome.retry)
            assertEquals(OutboxState.Pending, store.outbox.getValue(id).state)
        }
        server.enqueue(json("""{"error":{"code":"unavailable","message":"Try later"}}""", responseCode = 503))
        val outcome = engine().drain()
        assertFalse(outcome.retry)
        assertEquals(OutboxState.Failed, store.outbox.getValue(id).state)
        assertEquals(5, store.outbox.getValue(id).attemptCount)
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

    private fun page(id: String, body: String, revision: Int): String = """
        {
          "page": {
            "id": "$id", "parentId": null, "title": "Inbox", "description": "",
            "metadata": {"tags": []}, "revision": $revision, "locked": false, "pinned": false,
            "inbox": true, "external": false,
            "createdBy": {"kind":"user","id":"u1","name":"Me"},
            "createdAt": 1, "updatedBy": {"kind":"user","id":"u1","name":"Me"}, "updatedAt": 1,
            "activityAt": 1, "trashedAt": null
          },
          "body": ${JsonPrimitive(body)},
          "ancestors": [], "children": [], "backlinks": [], "files": [], "revisions": []
        }
    """.trimIndent()

    private fun fileJson(id: String, name: String, mime: String): String = """
        {
          "id": "$id", "name": "$name", "origin": "upload", "creator": "Me",
          "createdAt": 1, "updatedAt": 1, "folderId": null, "favorite": false, "trashedAt": null,
          "current": {
            "fileId": "$id", "versionId": "v1", "attachmentId": "a1", "number": 1,
            "name": "$name", "mediaType": "$mime", "size": 13, "createdAt": 1, "creator": "Me"
          }
        }
    """.trimIndent()

    private fun json(body: String, responseCode: Int = 200) = MockResponse()
        .setResponseCode(responseCode)
        .setHeader("Content-Type", "application/json")
        .setBody(body)
}
