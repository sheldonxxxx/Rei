package dev.rei.android.data.offline

import android.content.ContentValues
import android.database.sqlite.SQLiteDatabase
import androidx.test.platform.app.InstrumentationRegistry
import dev.rei.android.data.LibraryFile
import dev.rei.android.data.LibraryVersion
import dev.rei.android.data.Message
import dev.rei.android.data.Session
import java.io.File
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class OfflineStoreTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val store = OfflineStore(context)

    @Before
    @After
    fun empty() = store.wipe()

    private fun file(id: String, version: String) = LibraryFile(
        id, "notes.txt", "upload", "Me", 1, 1, false, null, LibraryVersion(id, version, 1, "notes.txt", "text/plain", 3, 1, "Me"),
    )

    private fun copy(name: String) = File(context.cacheDir, name).apply { writeText(name) }.absolutePath

    @Test
    fun savingAgainBeforeTheUploadReplacesTheQueuedCopy() {
        store.cacheLibraryFile(file("f1", "v1"))
        val opened = store.libraryFile("f1")!!
        assertTrue(store.queueLibraryEdit(opened, copy("one")))
        assertTrue(store.queueLibraryEdit(opened, copy("two")))

        val row = store.outbox().single()
        assertEquals("v1", row.baseRevision)
        assertEquals("two", File(row.stagedFilePath!!).readText())
    }

    @Test
    fun anEditSavedWhileTheUploadRunsIsSentOnTopOfIt() {
        store.cacheLibraryFile(file("f1", "v1"))
        store.queueLibraryEdit(store.libraryFile("f1")!!, copy("one"))
        val running = store.outbox().single()
        store.markSyncing(running.id)
        store.queueLibraryEdit(store.libraryFile("f1")!!, copy("two"))

        assertFalse(store.completeLibraryUpload(running, file("f1", "v2")))

        val next = store.outbox().single()
        assertEquals(OutboxState.Pending, next.state)
        assertEquals("v2", next.baseRevision)
        assertEquals("two", File(next.stagedFilePath!!).readText())
        assertEquals(next.stagedFilePath, store.libraryFile("f1")?.localCachePath)
    }

    @Test
    fun aDocumentDeletedBeforeItsFirstUploadStaysDeleted() {
        val id = localId()
        store.insertPlaceholderFile(id, null, "notes.txt", "text/plain", copy("one"), null)
        val opened = store.libraryFile(id)!!
        store.deleteLocalFile(id)

        assertFalse(store.queueLibraryEdit(opened, copy("two")))
        assertEquals(emptyList<OutboxItem>(), store.outbox())
    }

    @Test
    fun aLongChatKeepsItsNewestMessagesWithinWhatAndroidReadsBack() {
        val messages = (1..60).map { Message("m$it", "user", "$it " + "x".repeat(60_000), "complete", createdAt = it.toLong()) }

        store.cacheChatTranscript("s1", "older", messages)

        val cached = store.cachedChatTranscript("s1")
        assertNotNull(cached)
        assertEquals("m60", cached!!.messages.last().id)
        assertTrue(cached.messages.size in 5..59)
    }

    @Test
    fun aChatStoredTooLargeByAnEarlierVersionIsForgottenInsteadOfFailing() {
        store.cacheChatCatalog(emptyList(), null, listOf("big", "small").map { Session(it, "a1", it, "", "user", "idle", 0, updatedAt = 5) }, true)
        store.cacheChatTranscript("small", null, listOf(Message("m1", "user", "find me", "complete", createdAt = 1)))
        SQLiteDatabase.openDatabase(context.getDatabasePath(OfflineDatabase.Name).path, null, SQLiteDatabase.OPEN_READWRITE).use { db ->
            db.insertOrThrow(
                "cached_chat_transcripts",
                null,
                ContentValues().apply {
                    put("session_id", "big")
                    put("messages_json", "x".repeat(5_000_000))
                    put("fetched_at", Long.MAX_VALUE)
                },
            )
        }

        assertEquals(listOf("small"), store.searchCachedChats("find", null).map { it.sessionId })
        assertNull(store.cachedChatTranscript("big"))
    }
}
