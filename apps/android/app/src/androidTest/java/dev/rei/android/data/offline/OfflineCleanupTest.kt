package dev.rei.android.data.offline

import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Sign-out removes queued captures and every private copy, not just the credential. */
class OfflineCleanupTest {
    @Test
    fun signOutWipesTheOutboxStagingAndDatabase() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val store = OfflineStore(context)
        val paths = OfflinePaths(context).also { it.prepare() }
        val staged = File(paths.staging, "cleanup-${System.nanoTime()}.txt").apply { writeText("private") }
        store.enqueue(OutboxOp.KnowledgeCreate, null, null, OfflinePayloads.knowledge(KnowledgeWritePayload(title = "Private")))
        assertTrue(store.outbox().isNotEmpty())

        OfflineCleanup.run(context, store, ShareHandoffStore())

        assertTrue(store.outbox().isEmpty())
        assertFalse(staged.exists())
        assertFalse(paths.staging.exists())
        assertNull(store.inboxNode())
    }
}
