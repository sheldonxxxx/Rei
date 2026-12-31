package dev.rei.android.data.offline

import dev.rei.android.data.LibraryFile

private val OutboxOp.sendsFile get() = this == OutboxOp.LibraryUploadNew || this == OutboxOp.LibraryUploadVersion

/** The queued upload a newer local copy replaces: the last one that starts from the same version of the file. */
fun uploadReplacedBy(queue: List<OutboxItem>, base: String?): OutboxItem? =
    queue.lastOrNull { it.state != OutboxState.Done && it.op.sendsFile && it.baseRevision == base }

/** What an accepted upload leaves to do for its file. */
data class UploadFollowUp(
    /** The rows that change, as they are to be stored. */
    val rows: List<OutboxItem>,
    /** A copy saved while the upload ran. It is what the file holds on this phone, and still has to be sent. */
    val newerCopy: String?,
    /** A name given while the upload ran, which the server does not have yet. */
    val newName: String?,
)

/**
 * [queue] holds the unfinished rows of the uploaded file, [sent] the row as it was when the upload started. Everything
 * queued since then builds on the version the server just made, so it neither conflicts with it nor makes a second file.
 */
fun followUpUpload(queue: List<OutboxItem>, sent: OutboxItem, file: LibraryFile): UploadFollowUp {
    fun OutboxItem.onTop() = copy(op = OutboxOp.LibraryUploadVersion, targetId = file.id, baseRevision = file.current.versionId)
    val current = queue.firstOrNull { it.id == sent.id }
    val replaced = current != null && current.stagedFilePath != sent.stagedFilePath
    val rows = queue.map { item ->
        when {
            item.id == sent.id && replaced -> item.onTop().copy(state = OutboxState.Pending, lastError = null)
            item.id == sent.id -> item.copy(state = OutboxState.Done, lastError = null)
            item.op.sendsFile && item.baseRevision == sent.baseRevision -> item.onTop()
            item.targetId != null -> item.copy(targetId = file.id)
            else -> item
        }
    }
    val sentName = OfflinePayloads.decodeUpload(sent.payloadJson)?.fileName
    val name = current?.let { OfflinePayloads.decodeUpload(it.payloadJson)?.fileName }
    return UploadFollowUp(
        rows = rows.filterIndexed { index, item -> item != queue[index] },
        newerCopy = rows.lastOrNull { it.state != OutboxState.Done && it.op.sendsFile }?.stagedFilePath,
        newName = name?.takeIf { it != sentName },
    )
}
