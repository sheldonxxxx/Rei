package dev.rei.android.data.offline

import android.content.ContentValues
import android.database.sqlite.SQLiteDatabase
import androidx.test.platform.app.InstrumentationRegistry
import dev.rei.android.data.ChatAgent
import dev.rei.android.data.ChatProfile
import dev.rei.android.data.KnowledgeNode
import dev.rei.android.data.KnowledgePageData
import dev.rei.android.data.Message
import dev.rei.android.data.Session
import dev.rei.android.data.SpaceDetail
import dev.rei.android.data.SpaceStatus
import dev.rei.android.data.SpaceSummary
import dev.rei.android.data.SpaceViewKind
import kotlinx.serialization.json.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Verifies v1 -> v2 schema migration preserves data and exercises v2 read-cache APIs plus selective clearReadCaches. */
class OfflineDatabaseMigrationTest {
    @Test
    fun upgradesV1DatabasePreservesOutboxAndSupportsV2ReadCaches() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val dbFile = context.getDatabasePath(OfflineDatabase.Name)
        dbFile.parentFile?.mkdirs()
        for (suffix in listOf("", "-wal", "-shm", "-journal")) {
            java.io.File(dbFile.path + suffix).delete()
        }

        // Seed a realistic version 1 database before OfflineDatabase opens it.
        SQLiteDatabase.openOrCreateDatabase(dbFile, null).use { v1 ->
            v1.execSQL(
                """
                CREATE TABLE cached_knowledge_nodes (
                    id TEXT PRIMARY KEY,
                    parent_id TEXT,
                    title TEXT NOT NULL,
                    description TEXT NOT NULL,
                    pinned INTEGER NOT NULL,
                    locked INTEGER NOT NULL,
                    revision INTEGER NOT NULL,
                    is_inbox INTEGER NOT NULL,
                    updated_at TEXT NOT NULL,
                    synced_at INTEGER NOT NULL
                )
                """.trimIndent(),
            )
            v1.execSQL(
                """
                CREATE TABLE cached_knowledge_bodies (
                    page_id TEXT PRIMARY KEY,
                    body TEXT NOT NULL,
                    tags_json TEXT NOT NULL,
                    base_revision INTEGER NOT NULL,
                    local_dirty INTEGER NOT NULL DEFAULT 0,
                    conflict_server_body TEXT,
                    conflict_server_revision INTEGER,
                    fetched_at INTEGER NOT NULL
                )
                """.trimIndent(),
            )
            v1.execSQL(
                """
                CREATE TABLE cached_library_folders (
                    id TEXT PRIMARY KEY,
                    parent_id TEXT,
                    name TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    synced_at INTEGER NOT NULL
                )
                """.trimIndent(),
            )
            v1.execSQL(
                """
                CREATE TABLE cached_library_files (
                    id TEXT PRIMARY KEY,
                    folder_id TEXT,
                    name TEXT NOT NULL,
                    mime_type TEXT NOT NULL,
                    size_bytes INTEGER NOT NULL,
                    latest_version_id TEXT NOT NULL,
                    favorite INTEGER NOT NULL,
                    trashed INTEGER NOT NULL,
                    updated_at TEXT NOT NULL,
                    local_cache_path TEXT,
                    local_cache_version_id TEXT,
                    local_thumb_path TEXT
                )
                """.trimIndent(),
            )
            v1.execSQL(
                """
                CREATE TABLE sync_outbox (
                    id TEXT PRIMARY KEY,
                    op_type TEXT NOT NULL,
                    target_id TEXT,
                    base_revision TEXT,
                    payload_json TEXT NOT NULL,
                    staged_file_path TEXT,
                    requires_unmetered INTEGER NOT NULL DEFAULT 0,
                    state TEXT NOT NULL,
                    attempt_count INTEGER NOT NULL DEFAULT 0,
                    last_error TEXT,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL
                )
                """.trimIndent(),
            )
            v1.insertOrThrow(
                "cached_knowledge_nodes",
                null,
                ContentValues().apply {
                    put("id", "dirty-page")
                    put("title", "Dirty draft")
                    put("description", "desc")
                    put("pinned", 0)
                    put("locked", 0)
                    put("revision", 1)
                    put("is_inbox", 0)
                    put("updated_at", "100")
                    put("synced_at", 100L)
                },
            )
            v1.insertOrThrow(
                "cached_knowledge_bodies",
                null,
                ContentValues().apply {
                    put("page_id", "dirty-page")
                    put("body", "Unsynced edit")
                    put("tags_json", "[]")
                    put("base_revision", 1)
                    put("local_dirty", 1)
                    put("fetched_at", 100L)
                },
            )
            v1.insertOrThrow(
                "sync_outbox",
                null,
                ContentValues().apply {
                    put("id", "ob-1")
                    put("op_type", OutboxOp.KnowledgeSave.wire)
                    put("target_id", "dirty-page")
                    put("payload_json", "{}")
                    put("state", OutboxState.Pending.wire)
                    put("created_at", 100L)
                    put("updated_at", 100L)
                },
            )
            v1.version = 1
        }

        val store = OfflineStore(context)
        try {
            // V1 data survived upgrade.
            assertEquals("Unsynced edit", store.knowledgeBody("dirty-page")?.body)
            assertEquals(1, store.outbox().size)

            // Chats & agents + search.
            val agent = ChatAgent("a1", "Rei", "s-home", defaultProfile = ChatProfile.Standard)
            val session = Session("s-home", "a1", "Home", "hi", "home", "idle", 0, pinned = true, updatedAt = 500L)
            store.cacheChatCatalog(listOf(agent), "a1", listOf(session), replaceSessions = true)
            store.cacheChatTranscript(
                "s-home",
                "cur-1",
                listOf(Message("m1", "assistant", "Kyoto autumn leaves guide", "complete", createdAt = 500L)),
            )
            assertEquals(listOf(agent), store.cachedAgents().first)
            assertEquals("a1", store.cachedAgents().second)
            assertEquals(listOf(session), store.cachedSessions())
            assertEquals("cur-1", store.cachedChatTranscript("s-home")?.beforeCursor)
            assertEquals(1, store.searchCachedChats("kyoto", "a1").size)

            // Spaces & Canvas frame.
            val space = SpaceSummary(
                id = "sp1",
                title = "Trip",
                description = "Japan",
                tags = listOf("travel"),
                status = SpaceStatus.Active,
                pinned = true,
                pinScheduleJson = null,
                viewKind = SpaceViewKind.Canvas,
                canvasAllowCdn = false,
                canvasCdnHosts = emptyList(),
                revision = 2,
                lastViewedRevision = 2,
                hasUnreadChanges = false,
                taint = emptyList(),
                pairedAgentId = "a1",
                pairedSessionId = "s-home",
                createdAt = 1L,
                updatedAt = 2L,
                trashedAt = null,
            )
            val detail = SpaceDetail(space, "cat", "1", emptyList(), JsonObject(emptyMap()), "<p>ok</p>", "ok", emptyList(), emptyList())
            store.cacheSpaceDetail(detail)
            store.cacheSpaceCanvasFrame("sp1", "key-1", "nonce-1234", "<html>ok</html>", null)
            assertEquals(detail, store.cachedSpaceDetail("sp1"))
            assertEquals("nonce-1234", store.cachedSpaceCanvasFrame("sp1", "key-1")?.nonce)

            // Knowledge tree, ancestors, children, body needing refresh, search.
            store.cacheKnowledgeTree(
                listOf(
                    KnowledgeNode("dirty-page", null, "Dirty draft", "desc", 100L, "", false, false, false, 0, null),
                    KnowledgeNode("root", null, "Root", "", 200L, "", false, true, false, 1, null),
                    KnowledgeNode("child", "root", "Child", "notes", 300L, "", false, false, false, 0, null),
                ),
            )
            assertTrue("child" in store.knowledgePageIdsNeedingBody())
            store.cacheKnowledgePage(
                KnowledgePageData("child", "root", "Child", "notes", listOf("travel"), 1, false, false, null, 300L, "", "Ramen shops in Kyoto", emptyList(), emptyList()),
            )
            assertEquals(listOf("Root"), store.cachedKnowledgeAncestors("child").map { it.title })
            assertEquals(listOf("Child"), store.cachedKnowledgeChildren("root").map { it.title })
            assertEquals(listOf("child"), store.searchCachedKnowledge("ramen", listOf("travel")).map { it.pageId })

            // Local placeholder survives clearReadCaches.
            val placeholderId = localId()
            val stagedFile = java.io.File(context.filesDir, "keep-${System.nanoTime()}.txt").apply { writeText("keep") }
            store.insertPlaceholderFile(placeholderId, null, "photo.jpg", "image/jpeg", stagedFile.absolutePath, null)

            store.clearReadCaches()

            assertTrue(store.cachedSessions().isEmpty())
            assertTrue(store.cachedAgents().first.isEmpty())
            assertNull(store.cachedSpaceDetail("sp1"))
            assertNull(store.cachedSpaceCanvasFrame("sp1", "key-1"))
            assertNull(store.knowledgeBody("child"))
            assertNotNull(store.knowledgeBody("dirty-page"))
            assertEquals(1, store.outbox().size)
            assertNotNull(store.libraryFile(placeholderId))
            assertTrue(stagedFile.absolutePath in store.pendingStagedAndPlaceholderPaths())
            stagedFile.delete()
        } finally {
            store.wipe()
        }
    }
}
