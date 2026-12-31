package dev.rei.android.feature

import android.net.Uri
import androidx.core.content.edit
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.ViewModelStore
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import androidx.test.platform.app.InstrumentationRegistry
import dev.rei.android.SignedInApp
import dev.rei.android.data.ReiApiException
import dev.rei.android.data.offline.OfflinePayloads
import dev.rei.android.data.offline.OutboxItem
import dev.rei.android.data.offline.OutboxOp
import dev.rei.android.feature.library.LibraryViewModel
import dev.rei.android.feature.share.KnowledgeTarget
import dev.rei.android.feature.share.SharePayload
import dev.rei.android.feature.share.ShareTab
import dev.rei.android.feature.share.ShareViewModel
import dev.rei.android.feature.widgets.KnowledgeWidgetConfig
import dev.rei.android.feature.widgets.WidgetStore
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** What the person started or typed is still there after a screen, or the sign-in, ends. */
class LeftBehindWorkTest {
    private fun SignedInApp.picked(name: String): Uri = Uri.fromFile(File(context.cacheDir, name).apply { writeText(name) })

    private fun SignedInApp.awaitQueued(count: Int): List<OutboxItem> {
        waitUntil { container.offlineStore.outbox().size == count }
        return container.offlineStore.outbox()
    }

    private inline fun <reified T : ViewModel> onMain(store: ViewModelStore, crossinline make: () -> T, crossinline use: (T) -> Unit) =
        InstrumentationRegistry.getInstrumentation().runOnMainSync {
            use(ViewModelProvider(store, viewModelFactory { initializer { make() } })[T::class.java])
        }

    @Test
    fun aShareGoesOnAfterItsSheetCloses() = SignedInApp().use { app ->
        val screen = ViewModelStore()
        val names = (1..8).map { "clip$it.bin" }
        val payload = SharePayload(null, null, null, names.map { "${app.picked(it)}" })
        onMain(screen, { ShareViewModel(payload, null, app.container) }) {
            it.setTab(ShareTab.Library)
            it.save()
            screen.clear()
        }

        assertEquals(names, app.awaitQueued(8).map { File(it.stagedFilePath!!).readText() })
    }

    @Test
    fun pickedFilesAreQueuedAfterTheLibraryIsLeft() = SignedInApp().use { app ->
        val screen = ViewModelStore()
        val container = app.container
        onMain(screen, {
            LibraryViewModel(
                container.sessionRepository, container.workspaceRepository, SavedStateHandle(), container.dispatchers,
                container.mediaPreprocessor, container.behaviorStore, container.offlineStore, uploadScope = container.appScope,
            )
        }) {
            it.upload(app.context.contentResolver, listOf(app.picked("a.bin"), app.picked("b.bin")), "file", null)
            screen.clear()
        }

        assertEquals(setOf("a.bin", "b.bin"), app.awaitQueued(2).map { File(it.stagedFilePath!!).readText() }.toSet())
    }

    @Test
    fun aPictureForAPageAddsItsTagsAndNoText() = SignedInApp().use { app ->
        val payload = SharePayload(null, "IMG_2041", null, listOf("${app.picked("IMG_2041.bin")}"))
        onMain(ViewModelStore(), { ShareViewModel(payload, null, app.container) }) {
            it.setTarget(KnowledgeTarget.Page("p1"))
            it.toggleTag("Travel")
            it.save()
        }

        val append = app.awaitQueued(2).single { it.op == OutboxOp.KnowledgeAppend }
        val sent = OfflinePayloads.decodeKnowledge(append.payloadJson)
        assertEquals("" to listOf("Travel"), sent.appendText to sent.tags)
    }

    @Test
    fun draftsAndWidgetsAreThereWhenThePersonSignsInAgain() = SignedInApp().use { app ->
        val drafts = app.container.chatPreferences
        fun widget() = WidgetStore.loadKnowledgeConfig(app.context, 7)
        drafts.edit { putString("draft:s1", "Half a thought") }
        WidgetStore.saveKnowledgeConfig(app.context, 7, KnowledgeWidgetConfig("p1"))

        app.container.sessionRepository.reportFailure(ReiApiException(401, "unauthorized", "Signed out"))
        app.waitUntil { !app.container.sessionRepository.state.value.signedIn }
        assertEquals("Half a thought", drafts.getString("draft:s1", null))
        assertNotNull(widget())

        app.container.credentials.save(app.url, "token")
        app.container.sessionRepository.restore()
        app.waitUntil { app.container.sessionRepository.state.value.signedIn }
        app.container.sessionRepository.disconnect()
        app.waitUntil { widget() == null }
        assertNull(drafts.getString("draft:s1", null))
        assertTrue(drafts.all.isEmpty())
    }
}
