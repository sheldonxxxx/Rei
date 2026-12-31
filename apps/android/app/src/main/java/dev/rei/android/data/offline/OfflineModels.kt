package dev.rei.android.data.offline

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject

/** Every capture and edit the app can finish without a connection. */
enum class OutboxOp(val wire: String) {
    KnowledgeCreate("KNOWLEDGE_CREATE"),
    KnowledgeSave("KNOWLEDGE_SAVE"),
    KnowledgeAppend("KNOWLEDGE_APPEND"),
    LibraryUploadNew("LIBRARY_UPLOAD_NEW"),
    LibraryUploadVersion("LIBRARY_UPLOAD_VERSION"),
    LibraryCreateFolder("LIBRARY_CREATE_FOLDER"),
    LibraryTrashFile("LIBRARY_TRASH_FILE"),
    LibraryRenameFile("LIBRARY_RENAME_FILE"),
    LibraryRenameFolder("LIBRARY_RENAME_FOLDER"),
    LibraryDeleteFolder("LIBRARY_DELETE_FOLDER"),
    ;

    companion object {
        fun parse(value: String): OutboxOp? = entries.firstOrNull { it.wire == value }
    }
}

enum class OutboxState(val wire: String) {
    Pending("PENDING"),
    Syncing("SYNCING"),
    Conflict("CONFLICT"),
    Failed("FAILED"),
    Done("DONE"),
    ;

    companion object {
        fun parse(value: String): OutboxState = entries.firstOrNull { it.wire == value } ?: Pending
    }
}

/**
 * One local change waiting for the server. [payloadJson] is the operation's own fields; [stagedFilePath] points at a
 * private staged copy of the bytes, never at the source app's URI.
 */
data class OutboxItem(
    val id: String,
    val op: OutboxOp,
    val targetId: String?,
    val baseRevision: String?,
    val payloadJson: String,
    val stagedFilePath: String?,
    val requiresUnmetered: Boolean,
    val state: OutboxState,
    val attemptCount: Int,
    val lastError: String?,
    val createdAt: Long,
    val updatedAt: Long,
) {
    val payload: JsonObject get() = runCatching { Json.parseToJsonElement(payloadJson).jsonObject }.getOrElse { JsonObject(emptyMap()) }
}

data class CachedKnowledgeNode(
    val id: String,
    val parentId: String?,
    val title: String,
    val description: String,
    val pinned: Boolean,
    val locked: Boolean,
    val revision: Int,
    val inbox: Boolean,
    val updatedAt: Long,
    val syncedAt: Long,
)

data class CachedKnowledgeBody(
    val pageId: String,
    val body: String,
    val tags: List<String>,
    val baseRevision: Int,
    val localDirty: Boolean,
    val conflictServerBody: String?,
    val conflictServerRevision: Int?,
    val fetchedAt: Long,
    val nodeUpdatedAt: Long = 0L,
)

data class CachedLibraryFolder(
    val id: String,
    val parentId: String?,
    val name: String,
    val updatedAt: Long,
    val syncedAt: Long,
)

data class CachedLibraryFile(
    val id: String,
    val folderId: String?,
    val name: String,
    val mimeType: String,
    val sizeBytes: Long,
    val latestVersionId: String,
    val favorite: Boolean,
    val trashed: Boolean,
    val updatedAt: Long,
    val localCachePath: String?,
    val localCacheVersionId: String?,
    val localThumbPath: String?,
)

/**
 * A queued Knowledge append or save. The local body is authoritative until the server accepts it; [baseRevision] is the
 * revision it was written against, and a 409 replaces it with the server's revision before the person resolves it.
 */
@Serializable
data class KnowledgeWritePayload(
    val title: String = "",
    val description: String = "",
    val body: String = "",
    val tags: List<String> = emptyList(),
    val parentId: String? = null,
    val appendText: String = "",
    /** For a new page: what was already sent without an answer coming back. The server may hold it as a page. */
    val unconfirmed: UnconfirmedPage? = null,
)

@Serializable
data class UnconfirmedPage(val title: String, val description: String, val body: String)

fun KnowledgeWritePayload.asUnconfirmed() = UnconfirmedPage(title, description, body)

/** [added] after [tags], leaving out what is there in any case. */
fun mergeTags(tags: List<String>, added: List<String>): List<String> =
    tags + added.filterNot { new -> tags.any { it.equals(new, ignoreCase = true) } }

@Serializable
data class LibraryUploadPayload(
    val localId: String = "",
    val fileName: String,
    val mimeType: String,
    val folderId: String? = null,
)

@Serializable
data class FolderPayload(val name: String, val parentId: String? = null)

@Serializable
data class RenamePayload(val name: String)

object OfflinePayloads {
    private val json = Json { ignoreUnknownKeys = true }

    fun knowledge(payload: KnowledgeWritePayload): String = json.encodeToString(KnowledgeWritePayload.serializer(), payload)
    fun upload(payload: LibraryUploadPayload): String = json.encodeToString(LibraryUploadPayload.serializer(), payload)
    fun folder(payload: FolderPayload): String = json.encodeToString(FolderPayload.serializer(), payload)
    fun rename(payload: RenamePayload): String = json.encodeToString(RenamePayload.serializer(), payload)

    fun decodeKnowledge(raw: String): KnowledgeWritePayload =
        runCatching { json.decodeFromString(KnowledgeWritePayload.serializer(), raw) }.getOrElse { KnowledgeWritePayload() }

    fun decodeUpload(raw: String): LibraryUploadPayload? =
        runCatching { json.decodeFromString(LibraryUploadPayload.serializer(), raw) }.getOrNull()

    fun decodeFolder(raw: String): FolderPayload? =
        runCatching { json.decodeFromString(FolderPayload.serializer(), raw) }.getOrNull()

    fun decodeRename(raw: String): RenamePayload? =
        runCatching { json.decodeFromString(RenamePayload.serializer(), raw) }.getOrNull()
}

/** A local file already copied into the private staging directory. */
data class StagedFile(
    val file: java.io.File,
    val displayName: String,
    val mimeType: String,
    val thumbnailPath: String? = null,
    val isImage: Boolean = false,
)

/** Above this size, a staged upload waits for Wi-Fi when the person turned that on. */
const val LargeUploadBytes = 10L * 1024 * 1024

/** Locally created document and folder ids, before the server has answered. */
const val LocalIdPrefix = "local-"

fun localId(): String = LocalIdPrefix + java.util.UUID.randomUUID()
