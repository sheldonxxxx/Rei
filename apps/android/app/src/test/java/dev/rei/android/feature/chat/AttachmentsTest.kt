package dev.rei.android.feature.chat

import dev.rei.android.R
import dev.rei.android.data.AttachmentRef
import dev.rei.android.data.ReiApiException
import dev.rei.android.ui.UiText
import java.io.IOException
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class AttachmentsTest {
    private fun attachment(id: String, size: Long = 10L) = AttachmentRef("f-$id", "v-$id", "$id.txt", size)

    @Test
    fun photoPickerModeFollowsRemainingSlotsAndAvoidsSingleItemMultipleMode() {
        assertEquals(PhotoPickerMode.Multiple to AttachmentRef.MaxCount, photoPickerMode(0))
        assertEquals(PhotoPickerMode.Multiple to 2, photoPickerMode(8))
        assertEquals(PhotoPickerMode.Single to 1, photoPickerMode(9))
        assertEquals(PhotoPickerMode.None to 0, photoPickerMode(10))
        assertEquals(PhotoPickerMode.None to 0, photoPickerMode(12))
        assertEquals(PhotoPickerMode.Multiple to AttachmentRef.MaxCount, photoPickerMode(-3))
    }

    @Test
    fun batchUploadsItemsInOrderAndAttachesEachImmediately() = runBlocking {
        val uploaded = mutableListOf<String>()
        val attached = mutableListOf<AttachmentRef>()

        val result = uploadAttachmentBatch(
            items = listOf("a", "b", "c"),
            hasRoom = { attached.size < AttachmentRef.MaxCount },
            isStillActive = { true },
            upload = { item ->
                uploaded += item
                assertEquals(uploaded.size - 1, attached.size)
                attachment(item)
            },
            attach = { ref ->
                attached += ref
                null
            },
        )

        assertEquals(listOf("a", "b", "c"), uploaded)
        assertEquals(listOf(attachment("a"), attachment("b"), attachment("c")), attached)
        assertNull(result.notice)
        assertNull(result.authFailure)
    }

    @Test
    fun batchStopsBeforeUploadingBeyondMaxCount() = runBlocking {
        val uploaded = mutableListOf<String>()
        val attached = MutableList(8) { attachment("existing-$it") }

        val result = uploadAttachmentBatch(
            items = listOf("1", "2", "3", "4", "5"),
            hasRoom = { attached.size < AttachmentRef.MaxCount },
            isStillActive = { true },
            upload = { item ->
                uploaded += item
                attachment(item)
            },
            attach = { ref ->
                attached += ref
                null
            },
        )

        assertEquals(listOf("1", "2"), uploaded)
        assertEquals(AttachmentRef.MaxCount, attached.size)
        assertEquals(UiText.Resource(R.string.chat_err_attachment_limit), result.notice)
        assertNull(result.authFailure)
    }

    @Test
    fun singleFailurePreservesUiTextAndContinuesUploadingRemainingItems() = runBlocking {
        val uploaded = mutableListOf<String>()
        val attached = mutableListOf<AttachmentRef>()

        val result = uploadAttachmentBatch(
            items = listOf("a", "too-big", "c"),
            hasRoom = { true },
            isStillActive = { true },
            upload = { item ->
                uploaded += item
                if (item == "too-big") {
                    throw ReiApiException(413, "attachment_too_large", "attachment_too_large", UiText.Resource(R.string.upload_err_too_large))
                }
                attachment(item)
            },
            attach = { ref ->
                attached += ref
                null
            },
        )

        assertEquals(listOf("a", "too-big", "c"), uploaded)
        assertEquals(listOf(attachment("a"), attachment("c")), attached)
        assertEquals(UiText.Resource(R.string.upload_err_too_large), result.notice)
    }

    @Test
    fun singleGenericOrBlankFailureFallsBackToGenericAttachError() = runBlocking {
        val blankResult = uploadAttachmentBatch(
            items = listOf("a"),
            hasRoom = { true },
            isStillActive = { true },
            upload = { throw ReiApiException(500, "err", "   ", UiText.Literal("   ")) },
            attach = { null },
        )
        assertEquals(UiText.Resource(R.string.chat_err_attach_file), blankResult.notice)

        val ioResult = uploadAttachmentBatch(
            items = listOf("a"),
            hasRoom = { true },
            isStillActive = { true },
            upload = { throw IOException("broken pipe") },
            attach = { null },
        )
        assertEquals(UiText.Resource(R.string.chat_err_attach_file), ioResult.notice)
    }

    @Test
    fun multipleFailuresContinueAndReportPluralCount() = runBlocking {
        val attached = mutableListOf<AttachmentRef>()

        val result = uploadAttachmentBatch(
            items = listOf("a", "bad1", "b", "bad2"),
            hasRoom = { true },
            isStillActive = { true },
            upload = { item ->
                if (item.startsWith("bad")) throw IOException("fail")
                attachment(item)
            },
            attach = { ref ->
                attached += ref
                null
            },
        )

        assertEquals(listOf(attachment("a"), attachment("b")), attached)
        assertEquals(UiText.Plural(R.plurals.chat_err_attach_files, 2, 2), result.notice)
    }

    @Test
    fun authFailureAbortsImmediatelyWithoutUploadingLaterItems() = runBlocking {
        val uploaded = mutableListOf<String>()
        val authError = ReiApiException(401, "unauthorized", "Session expired")

        val result = uploadAttachmentBatch(
            items = listOf("a", "auth", "c"),
            hasRoom = { true },
            isStillActive = { true },
            upload = { item ->
                uploaded += item
                if (item == "auth") throw authError
                attachment(item)
            },
            attach = { null },
        )

        assertEquals(listOf("a", "auth"), uploaded)
        assertEquals(authError, result.authFailure)
        assertNull(result.notice)
    }

    @Test
    fun switchingChatMidBatchStopsWithoutAttachingOrReturningNotice() = runBlocking {
        var active = true
        val uploaded = mutableListOf<String>()
        val attached = mutableListOf<AttachmentRef>()

        val result = uploadAttachmentBatch(
            items = listOf("a", "b", "c"),
            hasRoom = { true },
            isStillActive = { active },
            upload = { item ->
                uploaded += item
                if (item == "b") active = false
                attachment(item)
            },
            attach = { ref ->
                attached += ref
                null
            },
        )

        assertEquals(listOf("a", "b"), uploaded)
        assertEquals(listOf(attachment("a")), attached)
        assertNull(result.notice)
        assertNull(result.authFailure)
    }

    @Test
    fun attachRejectionNoticeIsPreservedWhenUploadsSucceed() = runBlocking {
        val result = uploadAttachmentBatch(
            items = listOf("a", "b"),
            hasRoom = { true },
            isStillActive = { true },
            upload = { attachment(it) },
            attach = { ref ->
                if (ref.name == "a.txt") UiText.Resource(R.string.chat_err_already_attached) else null
            },
        )

        assertEquals(UiText.Resource(R.string.chat_err_already_attached), result.notice)
    }
}
