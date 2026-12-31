package dev.rei.android.feature.share

import dev.rei.android.data.offline.CachedKnowledgeNode
import dev.rei.android.data.offline.CachedLibraryFolder
import dev.rei.android.feature.widgets.WidgetLaunchTarget
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ShareIntentTest {
    @Test
    fun sendWithTextAndSubjectPrefillsKnowledge() {
        val payload = parseShare(ShareInput(ACTION_SEND, "text/plain", "Read later", "https://example.com/a story"))
        assertEquals("Read later", payload?.subject)
        assertEquals("Read later", prefillTitle(payload!!))
        assertEquals("https://example.com/a story", prefillBody(payload))
    }

    @Test
    fun aBareUrlUsesItsHostAsTheTitle() {
        val payload = parseShare(ShareInput(ACTION_SEND, "text/plain", null, "https://www.example.com/article"))
        assertEquals("example.com", prefillTitle(payload!!))
    }

    @Test
    fun multipleImagesKeepEveryStream() {
        val payload = parseShare(
            ShareInput(
                ACTION_SEND_MULTIPLE,
                "image/jpeg",
                null,
                null,
                listOf("content://a/1", "content://a/2"),
            ),
        )
        assertEquals(2, payload?.streams?.size)
    }

    @Test
    fun blankSharesAreRejectedButSubjectsCountAsContent() {
        assertNull(parseShare(ShareInput(ACTION_SEND, "text/plain", null, "   ")))
        assertEquals("Only a subject", parseShare(ShareInput(ACTION_SEND, "text/plain", "Only a subject", null))?.subject)
    }

    @Test
    fun ownDocumentsProviderUrisAreRecognised() {
        assertTrue(isOwnDocumentsUri("content://dev.rei.android.documents/root", "dev.rei.android.documents"))
        assertFalse(isOwnDocumentsUri("content://com.android.providers.media.documents/1", "dev.rei.android.documents"))
        assertFalse(isOwnDocumentsUri("https://example.com", "dev.rei.android.documents"))
    }

    @Test
    fun shortcutIdsChooseTabAndDestination() {
        assertEquals(ShareDestination.Knowledge(null), shortcutTarget(ShortcutIds.KnowledgeInbox))
        assertEquals(ShareDestination.Knowledge("p1"), shortcutTarget("knowledge:p1"))
        assertEquals(ShareDestination.Library("f1"), shortcutTarget("library:f1"))
        assertNull(shortcutTarget("something-else"))
    }

    @Test
    fun directShareStopsAtFourAndPutsInboxFirst() {
        val nodes = listOf(
            node("inbox", "Inbox", inbox = true),
            node("p1", "One", pinned = true),
            node("p2", "Two", pinned = true),
            node("p3", "Three", pinned = true),
        )
        val folders = listOf(
            CachedLibraryFolder("f1", null, "Trips", 0, 0),
            CachedLibraryFolder("f2", null, "Work", 0, 0),
        )
        val targets = directShareTargets(nodes, folders)
        assertEquals(4, targets.size)
        assertEquals(ShortcutIds.KnowledgeInbox, targets.first().id)
        assertEquals("knowledge:p1", targets[1].id)
        assertEquals("knowledge:p2", targets[2].id)
        assertEquals("library:f1", targets[3].id)
    }

    private fun node(id: String, title: String, inbox: Boolean = false, pinned: Boolean = false) = CachedKnowledgeNode(
        id = id,
        parentId = null,
        title = title,
        description = "",
        pinned = pinned,
        locked = false,
        revision = 1,
        inbox = inbox,
        updatedAt = 1,
        syncedAt = 0,
    )

    @Test
    fun aShortcutOpensWhatItNames() {
        fun target(page: String? = null, folder: String? = null) = DirectShareTarget("id", "Label", "category", page, folder)
        assertEquals(WidgetLaunchTarget.OpenKnowledgePage("p1"), launchTarget(target(page = "p1")))
        assertEquals(WidgetLaunchTarget.OpenLibrary("f1"), launchTarget(target(folder = "f1")))
        assertEquals(WidgetLaunchTarget.OpenKnowledge, launchTarget(target()))
    }

    @Test
    fun onlyTextOrALoneTitleIsAddedToAPage() {
        assertEquals("Clip", appendedText("Trip", " Clip ", hasFiles = false))
        assertEquals("Clip", appendedText("Trip", "Clip", hasFiles = true))
        assertEquals("A headline", appendedText("A headline", " ", hasFiles = false))
        assertEquals("", appendedText("IMG_2041", "", hasFiles = true))
    }
}
