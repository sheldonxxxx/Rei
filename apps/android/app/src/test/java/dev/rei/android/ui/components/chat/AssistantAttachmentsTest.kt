package dev.rei.android.ui.components.chat

import dev.rei.android.data.AttachmentRef
import dev.rei.android.data.MessagePart
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AssistantAttachmentsTest {
    @Test
    fun hidesOnlyImageAttachmentsAlreadyEmbeddedInline() {
        val inlineImage = AttachmentRef("img1", "v1", "photo.png", 100, mediaType = "image/png")
        val extraImage = AttachmentRef("img2", "v1", "chart.png", 200, mediaType = "image/png")
        val pdf = AttachmentRef("doc1", "v1", "summary.pdf", 300, mediaType = "application/pdf")

        val visible = visibleAssistantAttachments(
            text = "Here is ![photo](file:img1@v1) and [summary](file:doc1@v1).",
            parts = emptyList(),
            attachments = listOf("photo.png", "chart.png", "summary.pdf"),
            fileReferences = listOf(inlineImage, extraImage, pdf),
        )

        assertEquals(listOf("chart.png", "summary.pdf"), visible.map { it.name })
        assertTrue(visible[0].isImage)
        assertEquals("img2", visible[0].reference?.fileId)
        assertFalse(visible[1].isImage)
        assertEquals("doc1", visible[1].reference?.fileId)
    }

    @Test
    fun pairsDuplicateNamesInOrderAndKeepsUnavailableEntries() {
        val first = AttachmentRef("f1", "v1", "notes.txt", 10, mediaType = "text/plain")
        val second = AttachmentRef("f2", "v2", "notes.txt", 20, mediaType = "text/plain")
        val visible = visibleAssistantAttachments(
            text = "",
            parts = listOf(MessagePart.Text("Attached files.")),
            attachments = listOf("notes.txt", "notes.txt", "missing.bin"),
            fileReferences = listOf(first, second),
        )

        assertEquals(3, visible.size)
        assertEquals("f1", visible[0].reference?.fileId)
        assertEquals("f2", visible[1].reference?.fileId)
        assertEquals("missing.bin", visible[2].name)
        assertNull(visible[2].reference)
    }

    @Test
    fun hidesInlineImageWhenEmbedOmitsVersion() {
        val inlineImage = AttachmentRef("img1", "v9", "shot.jpg", 120, mediaType = "image/jpeg")
        val visible = visibleAssistantAttachments(
            text = "![shot](file:img1)",
            parts = emptyList(),
            attachments = listOf("shot.jpg"),
            fileReferences = listOf(inlineImage),
        )
        assertTrue(visible.isEmpty())
    }

    @Test
    fun filesWithTheSameNameKeepTheirOwnContents() {
        val first = AttachmentRef("f1", "v1", "image.png", 10, mediaType = "image/png")
        val second = AttachmentRef("f2", "v1", "image.png", 20, mediaType = "image/png")
        assertEquals(
            listOf("image.png" to first, "gone.txt" to null, "image.png" to second, "image.png" to null),
            pairAttachments(listOf("image.png", "gone.txt", "image.png", "image.png"), listOf(first, second)),
        )
    }
}
