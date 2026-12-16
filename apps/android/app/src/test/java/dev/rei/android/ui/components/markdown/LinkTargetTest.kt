package dev.rei.android.ui.components.markdown

import org.junit.Assert.assertEquals
import org.junit.Test

class LinkTargetTest {
    @org.junit.Test
    fun duplicateUnicodeHeadingsResolveLikeKnowledgeOnWeb() {
        val headings = listOf("日本語", "Release notes", "Release notes", "Release notes-1", "Release notes")
        assertEquals(0, findKnowledgeHeading(headings, "%E6%97%A5%E6%9C%AC%E8%AA%9E"))
        assertEquals(2, findKnowledgeHeading(headings, "Release-notes-1"))
        assertEquals(3, findKnowledgeHeading(headings, "release-notes-1-1"))
        assertEquals(4, findKnowledgeHeading(headings, "release-notes-2"))
        assertEquals(-1, findKnowledgeHeading(headings, "removed-heading"))
    }
    @Test fun `a page reference opens the page`() {
        assertEquals(LinkTarget.Page("p1"), linkTarget("page:p1"))
        assertEquals(LinkTarget.Page("p1", "intro"), linkTarget("page:p1#intro"))
    }

    @Test fun `a file reference opens the file at its version when it has one`() {
        assertEquals(LinkTarget.File("f1", null), linkTarget("file:f1"))
        assertEquals(LinkTarget.File("f1", "v2"), linkTarget("file:f1@v2"))
    }

    @Test fun `a space reference opens the space`() {
        assertEquals(LinkTarget.Space("spc_1"), linkTarget("space:spc_1"))
        assertEquals(LinkTarget.Ignored, linkTarget("space:"))
        assertEquals(LinkTarget.Ignored, linkTarget("space:spc/1"))
        assertEquals(LinkTarget.Ignored, linkTarget("space:spc_1?x=1"))
    }

    @Test fun `outside addresses go to the browser and the rest goes nowhere`() {
        assertEquals(LinkTarget.External("https://example.com/a"), linkTarget("https://example.com/a"))
        assertEquals(LinkTarget.External("mailto:a@example.com"), linkTarget("mailto:a@example.com"))
        assertEquals(LinkTarget.Ignored, linkTarget("https://user:pw@example.com/"))
        assertEquals(LinkTarget.Ignored, linkTarget("javascript:alert(1)"))
        assertEquals(LinkTarget.Ignored, linkTarget("/knowledge/p1"))
    }
}
