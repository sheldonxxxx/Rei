package dev.rei.android.feature.drive

import android.content.Context
import android.content.pm.ProviderInfo
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import android.provider.DocumentsContract.Root
import androidx.test.platform.app.InstrumentationRegistry
import dev.rei.android.ReiApplication
import dev.rei.android.SignedInApp
import dev.rei.android.data.CredentialStore
import dev.rei.android.data.LibraryFile
import dev.rei.android.data.LibraryFolder
import dev.rei.android.data.LibraryVersion
import dev.rei.android.data.offline.OfflineCleanup
import dev.rei.android.data.offline.OutboxItem
import dev.rei.android.data.offline.OutboxOp
import java.io.File
import java.io.FileOutputStream
import java.util.concurrent.CompletableFuture
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ReiDocumentsProviderTest {
    private fun provider(context: Context) = ReiDocumentsProvider().apply {
        attachInfo(context, ProviderInfo().apply {
            authority = OfflineCleanup.Authority
            exported = true
            grantUriPermissions = true
            readPermission = "android.permission.MANAGE_DOCUMENTS"
            writePermission = "android.permission.MANAGE_DOCUMENTS"
        })
    }

    private fun file(id: String, version: String, folderId: String? = null, name: String = "notes.txt") = LibraryFile(
        id, name, "upload", "Me", 1, 1, false, null,
        LibraryVersion(id, version, 1, name, "text/plain", 3, 1, "Me"), folderId,
    )

    /** Calls come from other apps on binder threads, which may wait while the main thread works. */
    private fun <T> SignedInApp.fromAnotherApp(call: () -> T): T {
        val result = CompletableFuture<T>()
        Thread { runCatching(call).fold(result::complete, result::completeExceptionally) }.start()
        waitUntil { result.isDone }
        return result.get()
    }

    private fun ParcelFileDescriptor.write(text: String) = FileOutputStream(fileDescriptor).write(text.toByteArray())

    private fun SignedInApp.edit(provider: ReiDocumentsProvider, id: String, text: String) {
        val before = queued()
        fromAnotherApp { provider.openDocument(id, "wt", null) }.also { it.write(text) }.close()
        waitUntil { queued() != before }
    }

    private fun SignedInApp.queued() = container.offlineStore.outbox().map { it.id to it.stagedFilePath }

    private fun SignedInApp.read(provider: ReiDocumentsProvider, id: String): String =
        ParcelFileDescriptor.AutoCloseInputStream(fromAnotherApp { provider.openDocument(id, "r", null) })
            .use { it.readBytes().decodeToString() }

    @Test
    fun signedOutProviderHidesItsRoot() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        CredentialStore(context).clear()
        val container = (context.applicationContext as ReiApplication).container
        container.sessionRepository.disconnect()
        delay(300)

        val roots = provider(context).queryRoots(arrayOf(Root.COLUMN_ROOT_ID))
        try {
            assertFalse(roots.moveToFirst())
        } finally {
            roots.close()
        }
    }

    @Test
    fun aListingSaysWhereItsChangesAreAnnounced() = SignedInApp().use { app ->
        app.container.offlineStore.cacheLibrary(listOf(LibraryFolder("work", "Work", null)), emptyList(), null)
        val provider = provider(app.context)
        fun children(id: String): Uri = DocumentsContract.buildChildDocumentsUri(OfflineCleanup.Authority, id)

        app.fromAnotherApp { provider.queryChildDocuments("root", null, null as String?) }
            .use { assertEquals(children("root"), it.notificationUri) }
        app.fromAnotherApp { provider.queryChildDocuments("folder:work", null, null as String?) }
            .use { assertEquals(children("folder:work"), it.notificationUri) }
        app.fromAnotherApp { provider.queryRoots(null) }
            .use { assertEquals(DocumentsContract.buildRootsUri(OfflineCleanup.Authority), it.notificationUri) }
    }

    @Test
    fun aFileDeepInsideAFolderBelongsToThatFolder() = SignedInApp().use { app ->
        val folders = listOf(LibraryFolder("work", "Work", null), LibraryFolder("2026", "2026", "work"), LibraryFolder("home", "Home", null))
        app.container.offlineStore.cacheLibrary(folders, listOf(file("f1", "v1", folderId = "2026")), "2026")
        val provider = provider(app.context)

        assertTrue(app.fromAnotherApp { provider.isChildDocument("folder:work", "file:f1") })
        assertTrue(app.fromAnotherApp { provider.isChildDocument("folder:2026", "file:f1") })
        assertFalse(app.fromAnotherApp { provider.isChildDocument("folder:home", "file:f1") })
    }

    @Test
    fun aWriteThatFailsLeavesTheFileAsItWas() = SignedInApp { MockResponse().setBody("old") }.use { app ->
        val store = app.container.offlineStore
        store.cacheLibraryFile(file("f1", "v1"))
        val provider = provider(app.context)

        app.fromAnotherApp { provider.openDocument("file:f1", "wt", null) }.also { it.write("ne") }.closeWithError("no space")
        app.waitUntil { app.container.offlinePaths.staging.listFiles().orEmpty().none { it.name.startsWith("edit-") } }

        assertEquals(emptyList<OutboxItem>(), store.outbox())
        assertEquals("old", app.read(provider, "file:f1"))
    }

    @Test
    fun anUnfinishedEditIsNotWhatOthersRead() = SignedInApp { MockResponse().setBody("old") }.use { app ->
        app.container.offlineStore.cacheLibraryFile(file("f1", "v1"))
        val provider = provider(app.context)
        val open = app.fromAnotherApp { provider.openDocument("file:f1", "wt", null) }.also { it.write("ne") }

        assertEquals("old", app.read(provider, "file:f1"))

        open.write("w")
        open.close()
        app.waitUntil { app.container.offlineStore.outbox().isNotEmpty() }
        assertEquals("new", app.read(provider, "file:f1"))
    }

    @Test
    fun aFileMadeByAnotherAppKeepsWorkingUnderTheIdThatAppWasGiven() = SignedInApp().use { app ->
        val store = app.container.offlineStore
        val provider = provider(app.context)
        val id = app.fromAnotherApp { provider.createDocument("root", "text/plain", "notes.txt") }
        app.edit(provider, id, "one")
        val upload = store.outbox().single()
        assertEquals(OutboxOp.LibraryUploadNew, upload.op)

        store.completeLibraryUpload(upload, file("f1", "v1"))

        app.fromAnotherApp { provider.queryDocument(id, arrayOf(Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME)) }.use {
            assertTrue(it.moveToFirst())
            assertEquals(id, it.getString(0))
            assertEquals("notes.txt", it.getString(1))
        }
        app.edit(provider, id, "two")
        val second = store.outbox().single()
        assertEquals(listOf(OutboxOp.LibraryUploadVersion, "f1", "v1"), listOf(second.op, second.targetId, second.baseRevision))
        assertEquals("two", File(second.stagedFilePath!!).readText())
    }

    @Test
    fun anEditOutlivesTheUploadAndTheCacheThatHappenWhileTheFileIsOpen() = SignedInApp { MockResponse().setBody("old") }.use { app ->
        val store = app.container.offlineStore
        store.cacheLibraryFile(file("f1", "v1"))
        val provider = provider(app.context)
        app.edit(provider, "file:f1", "first")
        val open = app.fromAnotherApp { provider.openDocument("file:f1", "wt", null) }
        store.completeLibraryUpload(store.outbox().single(), file("f1", "v2"))
        store.clearReadCaches()
        app.container.offlinePaths.clearReadCaches(store.pendingStagedAndPlaceholderPaths())

        open.write("second")
        open.close()
        app.waitUntil { store.outbox().isNotEmpty() }

        val row = store.outbox().single()
        assertEquals(listOf(OutboxOp.LibraryUploadVersion, "f1", "v2"), listOf(row.op, row.targetId, row.baseRevision))
        assertEquals("second", File(row.stagedFilePath!!).readText())
        assertNotNull(store.libraryFile("f1"))
    }
}
