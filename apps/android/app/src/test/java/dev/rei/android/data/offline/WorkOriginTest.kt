package dev.rei.android.data.offline

import dev.rei.android.data.ReiApi
import dev.rei.android.data.ReiApiException
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Before
import org.junit.Test

class WorkOriginTest {
    private lateinit var server: MockWebServer
    private val tree = mutableListOf<String>()
    private val trash = mutableListOf<String>()
    private val files = mutableListOf<String>()
    private var fileError = 404

    @Before
    fun setUp() {
        server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.path.orEmpty()
                return when {
                    path == "/api/knowledge/tree" -> json(pages(tree))
                    path == "/api/knowledge/trash" -> json(pages(trash))
                    path.removePrefix("/api/files/") in files -> json(file(path.removePrefix("/api/files/")))
                    else -> json("""{"error":{"code":"not_found","message":"No such file"}}""").setResponseCode(fileError)
                }
            }
        }
        server.start()
    }

    @After
    fun tearDown() {
        server.shutdown()
    }

    private fun origin(pages: Set<String> = emptySet(), files: List<String> = emptyList()): WorkOrigin = runBlocking {
        workOrigin(ReiApi(server.url("/").toString()), ServerIds(pages, files))
    }

    @Test
    fun oneSharedIdMeansTheSameServer() {
        tree += listOf("pg_a", "pg_b")
        trash += "pg_t"
        files += "file_2"
        assertEquals(WorkOrigin.SameServer, origin(pages = setOf("pg_b", "pg_gone")))
        assertEquals(WorkOrigin.SameServer, origin(pages = setOf("pg_t")))
        assertEquals(WorkOrigin.SameServer, origin(pages = setOf("pg_gone"), files = listOf("file_1", "file_2")))
    }

    @Test
    fun idsTheServerDoesNotKnowMeanAnotherServer() {
        tree += "pg_a"
        assertEquals(WorkOrigin.OtherServer, origin(pages = setOf("pg_x"), files = List(30) { "file_$it" }))
        // Two lists of pages, and the newest ten files.
        assertEquals(12, server.requestCount)
    }

    @Test
    fun withoutIdsNothingIsKnownAndNothingIsAsked() {
        assertEquals(WorkOrigin.Unknown, origin())
        assertEquals(0, server.requestCount)
    }

    @Test
    fun aServerThatCannotAnswerDecidesNothing() {
        fileError = 500
        assertThrows(ReiApiException::class.java) { origin(files = listOf("file_1")) }
    }

    private fun json(body: String) = MockResponse().setHeader("Content-Type", "application/json").setBody(body)

    private fun pages(ids: List<String>) = ids.joinToString(",", """{"pages":[""", "]}") { id ->
        """{"id":"$id","parentId":null,"title":"Page","description":"","pinned":false,"locked":false,"inbox":false,
            "revision":1,"updatedAt":1,"activityAt":1,"childCount":0,"trashedAt":null}"""
    }

    private fun file(id: String) = """
        {"file":{
          "id": "$id", "name": "a.txt", "origin": "upload", "creator": "Me",
          "createdAt": 1, "updatedAt": 1, "folderId": null, "favorite": false, "trashedAt": null,
          "current": {"fileId": "$id", "versionId": "v1", "attachmentId": "a1", "number": 1,
            "name": "a.txt", "mediaType": "text/plain", "size": 13, "createdAt": 1, "creator": "Me"}
        }, "versions": [], "chats": [], "folder": null}
    """.trimIndent()
}
