package dev.rei.android.feature.viewer

import org.junit.Assert.assertEquals
import org.junit.Test

class PreviewKindTest {
    @Test
    fun knownExtensionsWinOverTheMediaType() {
        assertEquals(PreviewKind.Image, previewKind("photo.PNG", "application/octet-stream"))
        assertEquals(PreviewKind.Pdf, previewKind("report.pdf", "application/octet-stream"))
        assertEquals(PreviewKind.Office, previewKind("budget.xlsx", "application/octet-stream"))
        assertEquals(PreviewKind.Markdown, previewKind("notes.md", "text/plain"))
    }

    @Test
    fun theMediaTypeCoversFilesWithoutAKnownExtension() {
        assertEquals(PreviewKind.Office, previewKind("deck", "application/vnd.openxmlformats-officedocument.presentationml.presentation"))
        assertEquals(PreviewKind.Text, previewKind("readme", "text/plain; charset=utf-8"))
        assertEquals(PreviewKind.Image, previewKind("pic", "image/webp"))
        assertEquals(PreviewKind.Unsupported, previewKind("blob.bin", "application/octet-stream"))
    }

    @Test
    fun sizesReadLikeWeb() {
        assertEquals("512 B", fileBytes(512))
        assertEquals("1.5 KiB", fileBytes(1536))
        assertEquals("2.0 MiB", fileBytes(2L * 1024 * 1024))
        assertEquals("PDF", typeLabel("a.pdf"))
        assertEquals("FILE", typeLabel("noext"))
    }

    @Test
    fun downloadFilenamesAndMimeTypesPreserveExtensions() {
        assertEquals("Catalog 2026 (HTML).html", downloadFilename("Catalog 2026 (HTML)", "text/html"))
        assertEquals("年度報告（PDF）.pdf", downloadFilename("年度報告（PDF）", "application/pdf"))
        assertEquals("Overview Sheet.png", downloadFilename("Overview Sheet", "image/png"))
        assertEquals("Q1 Report v1.2.pdf", downloadFilename("Q1 Report v1.2", "application/pdf"))
        assertEquals("report.pdf", downloadFilename("report.pdf", "text/plain"))
        assertEquals("photo.JPG", downloadFilename("photo.JPG", "image/jpeg"))
        assertEquals("mystery", downloadFilename("mystery", "application/octet-stream"))

        assertEquals("text/html", downloadMimeType("Catalog 2026 (HTML).html", "text/html"))
        assertEquals("application/pdf", downloadMimeType("report.pdf", "application/octet-stream"))
        assertEquals("*/*", downloadMimeType("script.ts", "text/plain"))
        assertEquals("*/*", downloadMimeType("config.yaml", "text/plain"))
        assertEquals("image/png", downloadMimeType("photo", "image/png; charset=binary"))
        assertEquals("*/*", downloadMimeType("mystery", "application/octet-stream"))
    }

    @Test
    fun theDocumentRendererGetsANameThatSaysWhatTheFileIs() {
        val pdf = "application/pdf"
        assertEquals("Invoice.pdf", documentName("Invoice", pdf))
        assertEquals("Report v1.2.pdf", documentName("Report v1.2", pdf))
        assertEquals("Plan.final.pdf", documentName("Plan.final", pdf))
        assertEquals("Letter.docx", documentName("Letter", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"))
        for (name in listOf("a.PDF", "b.xltm", "c.dot", "d.pot")) assertEquals(name, documentName(name, "application/octet-stream"))
    }
}
