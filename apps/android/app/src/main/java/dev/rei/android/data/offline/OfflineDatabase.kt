package dev.rei.android.data.offline

import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import java.io.File

/** The local cache and outbox. Additive migrations preserve cached work and queued edits across upgrades. */
class OfflineDatabase(context: Context) : SQLiteOpenHelper(context.applicationContext, Name, null, Version) {
    private val appContext = context.applicationContext

    init {
        setWriteAheadLoggingEnabled(true)
    }

    override fun onConfigure(db: SQLiteDatabase) {
        super.onConfigure(db)
        db.setForeignKeyConstraintsEnabled(true)
    }

    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL(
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
        db.execSQL(
            """
            CREATE TABLE cached_knowledge_bodies (
                page_id TEXT PRIMARY KEY,
                body TEXT NOT NULL,
                tags_json TEXT NOT NULL,
                base_revision INTEGER NOT NULL,
                local_dirty INTEGER NOT NULL DEFAULT 0,
                conflict_server_body TEXT,
                conflict_server_revision INTEGER,
                fetched_at INTEGER NOT NULL,
                node_updated_at INTEGER NOT NULL DEFAULT 0
            )
            """.trimIndent(),
        )
        db.execSQL(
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
        db.execSQL(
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
        db.execSQL(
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
        db.execSQL("CREATE INDEX index_knowledge_parent ON cached_knowledge_nodes(parent_id)")
        db.execSQL("CREATE INDEX index_library_folder ON cached_library_files(folder_id)")
        db.execSQL("CREATE INDEX index_library_trash ON cached_library_files(trashed)")
        db.execSQL("CREATE INDEX index_outbox_state ON sync_outbox(state, created_at)")
        createV2Tables(db)
        createV3Tables(db)
        createV4Tables(db)
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        if (oldVersion < 2) {
            runCatching {
                db.execSQL("ALTER TABLE cached_knowledge_bodies ADD COLUMN node_updated_at INTEGER NOT NULL DEFAULT 0")
            }
            createV2Tables(db)
        }
        if (oldVersion < 3) {
            createV3Tables(db)
        }
        if (oldVersion < 4) {
            createV4Tables(db)
        }
    }

    /**
     * Other apps keep the document ids and versions they were given. `library_ids` leads a provisional id to the one the
     * server gave, and `library_versions` leads what an edit started from to the version this phone's own upload made.
     */
    private fun createV4Tables(db: SQLiteDatabase) {
        db.execSQL("CREATE TABLE IF NOT EXISTS library_ids (local_id TEXT PRIMARY KEY, server_id TEXT NOT NULL)")
        db.execSQL("CREATE TABLE IF NOT EXISTS library_versions (base TEXT PRIMARY KEY, version_id TEXT NOT NULL)")
    }

    private fun createV3Tables(db: SQLiteDatabase) {
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS offline_meta (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            )
            """.trimIndent(),
        )
    }

    private fun createV2Tables(db: SQLiteDatabase) {
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS cached_agents (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                home_session_id TEXT NOT NULL,
                is_default INTEGER NOT NULL DEFAULT 0,
                json TEXT NOT NULL,
                synced_at INTEGER NOT NULL
            )
            """.trimIndent(),
        )
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS cached_sessions (
                id TEXT PRIMARY KEY,
                agent_id TEXT NOT NULL,
                title TEXT NOT NULL,
                origin TEXT NOT NULL,
                pinned INTEGER NOT NULL DEFAULT 0,
                updated_at INTEGER NOT NULL,
                json TEXT NOT NULL,
                synced_at INTEGER NOT NULL
            )
            """.trimIndent(),
        )
        db.execSQL("CREATE INDEX IF NOT EXISTS index_sessions_updated ON cached_sessions(updated_at DESC)")
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS cached_chat_transcripts (
                session_id TEXT PRIMARY KEY,
                before_cursor TEXT,
                messages_json TEXT NOT NULL,
                fetched_at INTEGER NOT NULL
            )
            """.trimIndent(),
        )
        db.execSQL("CREATE INDEX IF NOT EXISTS index_transcripts_fetched ON cached_chat_transcripts(fetched_at DESC)")
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS cached_spaces (
                id TEXT PRIMARY KEY,
                status TEXT NOT NULL,
                pinned INTEGER NOT NULL DEFAULT 0,
                updated_at INTEGER NOT NULL,
                json TEXT NOT NULL,
                synced_at INTEGER NOT NULL
            )
            """.trimIndent(),
        )
        db.execSQL("CREATE INDEX IF NOT EXISTS index_spaces_shelf ON cached_spaces(status, pinned DESC, updated_at DESC)")
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS cached_space_details (
                space_id TEXT PRIMARY KEY,
                revision INTEGER NOT NULL,
                json TEXT NOT NULL,
                fetched_at INTEGER NOT NULL
            )
            """.trimIndent(),
        )
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS cached_space_canvas_frames (
                space_id TEXT PRIMARY KEY,
                content_key TEXT NOT NULL,
                nonce TEXT NOT NULL,
                html TEXT NOT NULL,
                csp TEXT,
                fetched_at INTEGER NOT NULL
            )
            """.trimIndent(),
        )
    }

    /** Deletes the database and its WAL files so the next writer creates an empty schema. */
    @Synchronized
    fun wipe() {
        runCatching { close() }
        val base = appContext.getDatabasePath(Name).path
        for (suffix in listOf("", "-wal", "-shm", "-journal")) {
            val file = File(base + suffix)
            if (file.exists()) runCatching { file.delete() }
        }
    }

    companion object {
        const val Name = "rei_offline.db"
        const val Version = 4
    }
}
