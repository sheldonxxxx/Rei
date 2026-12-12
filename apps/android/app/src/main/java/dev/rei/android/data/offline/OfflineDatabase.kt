package dev.rei.android.data.offline

import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import java.io.File

/** The local cache and outbox. Version 1 is additive-only; a future version migrates in place. */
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
                fetched_at INTEGER NOT NULL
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
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        // Version 1 is the first schema. Future versions add migrations here; never drop cached work.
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
        const val Version = 1
    }
}
