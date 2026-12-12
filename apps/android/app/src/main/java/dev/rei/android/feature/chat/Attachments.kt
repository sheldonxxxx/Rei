package dev.rei.android.feature.chat

import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.Composable
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.platform.LocalContext
import dev.rei.android.R
import dev.rei.android.data.AttachmentRef
import dev.rei.android.data.ReiApiException
import dev.rei.android.ui.HasUiText
import dev.rei.android.ui.UiText
import kotlinx.coroutines.CancellationException

/** Launchers for the two ways to bring files or photos from the device. Each upload is attached to the draft as it finishes. */
class AttachmentPickers(val deviceFiles: () -> Unit, val photos: () -> Unit)

internal enum class PhotoPickerMode { None, Single, Multiple }

internal fun photoPickerMode(attachedCount: Int): Pair<PhotoPickerMode, Int> {
    val remaining = (AttachmentRef.MaxCount - attachedCount).coerceAtMost(AttachmentRef.MaxCount)
    return when {
        remaining <= 0 -> PhotoPickerMode.None to 0
        remaining == 1 -> PhotoPickerMode.Single to 1
        else -> PhotoPickerMode.Multiple to remaining
    }
}

internal data class AttachmentBatchResult(
    val notice: UiText? = null,
    val authFailure: ReiApiException? = null,
)

internal suspend fun <T> uploadAttachmentBatch(
    items: List<T>,
    hasRoom: () -> Boolean,
    isStillActive: () -> Boolean,
    upload: suspend (T) -> AttachmentRef,
    attach: (AttachmentRef) -> UiText?,
): AttachmentBatchResult {
    var failedCount = 0
    var firstFailure: UiText? = null
    var attachNotice: UiText? = null

    for (item in items) {
        if (!isStillActive()) return AttachmentBatchResult()
        if (!hasRoom()) {
            if (attachNotice == null) attachNotice = UiText.Resource(R.string.chat_err_attachment_limit)
            break
        }
        try {
            val uploaded = upload(item)
            if (!isStillActive()) return AttachmentBatchResult()
            val rejected = attach(uploaded)
            if (rejected != null && attachNotice == null) attachNotice = rejected
        } catch (failure: CancellationException) {
            throw failure
        } catch (failure: Exception) {
            if (failure is ReiApiException && failure.status in setOf(401, 426)) {
                return AttachmentBatchResult(authFailure = failure)
            }
            failedCount += 1
            if (firstFailure == null) {
                firstFailure = (failure as? HasUiText)?.uiText
                    ?.takeUnless { it is UiText.Literal && it.value.isBlank() }
                    ?: UiText.Resource(R.string.chat_err_attach_file)
            }
        }
    }

    val notice = when {
        failedCount == 1 -> firstFailure
        failedCount > 1 -> UiText.Plural(R.plurals.chat_err_attach_files, failedCount, failedCount)
        else -> attachNotice
    }
    return AttachmentBatchResult(notice = notice)
}

@Composable
fun rememberAttachmentPickers(sessionId: String, chat: ChatViewModel): AttachmentPickers {
    val provider = LocalContext.current.contentResolver
    val currentChat = rememberUpdatedState(chat)
    val currentSession = rememberUpdatedState(sessionId)

    fun upload(uris: List<Uri>) {
        if (uris.isNotEmpty()) currentChat.value.uploadAttachments(provider, currentSession.value, uris)
    }

    val pickDocuments = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { upload(it) }
    val pickSinglePhoto = rememberLauncherForActivityResult(ActivityResultContracts.PickVisualMedia()) { uri ->
        if (uri != null) upload(listOf(uri))
    }
    val pickMultiplePhotos = rememberLauncherForActivityResult(ActivityResultContracts.PickMultipleVisualMedia()) { upload(it) }
    return AttachmentPickers(
        deviceFiles = {
            if (photoPickerMode(currentChat.value.state.value.attachments.size).second > 0) {
                pickDocuments.launch(arrayOf("*/*"))
            }
        },
        photos = {
            val (mode, limit) = photoPickerMode(currentChat.value.state.value.attachments.size)
            when (mode) {
                PhotoPickerMode.None -> Unit
                PhotoPickerMode.Single -> pickSinglePhoto.launch(
                    PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageAndVideo),
                )
                PhotoPickerMode.Multiple -> pickMultiplePhotos.launch(
                    PickVisualMediaRequest(
                        mediaType = ActivityResultContracts.PickVisualMedia.ImageAndVideo,
                        maxItems = limit,
                    ),
                )
            }
        },
    )
}
