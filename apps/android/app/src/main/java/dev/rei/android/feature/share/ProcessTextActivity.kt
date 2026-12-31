package dev.rei.android.feature.share

import android.content.Intent
import android.os.Bundle
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.lifecycle.lifecycleScope
import dev.rei.android.R
import dev.rei.android.ReiApplication
import dev.rei.android.data.offline.KnowledgeWritePayload
import dev.rei.android.data.offline.OfflinePayloads
import dev.rei.android.data.offline.OutboxOp
import dev.rei.android.data.offline.SyncScheduler
import java.time.ZonedDateTime
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** ACTION_PROCESS_TEXT: a quick Inbox clip, or the normal share sheet when the person asked to choose. */
class ProcessTextActivity : ComponentActivity() {
    private val container by lazy { (application as ReiApplication).container }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        lifecycleScope.launch {
            // Android may have started Rei for this selection, and the saved sign-in is still being read then.
            if (container.sessionRepository.awaitSignedIn(RestoreWaitMs)) {
                save()
            } else {
                toast(R.string.share_sign_in_body)
            }
            finish()
        }
    }

    private fun save() {
        val text = parseProcessText(
            ProcessTextInput(
                text = intent.getCharSequenceExtra(Intent.EXTRA_PROCESS_TEXT)?.toString(),
                readOnly = intent.getBooleanExtra(Intent.EXTRA_PROCESS_TEXT_READONLY, false),
            ),
        )
        if (text == null) {
            toast(R.string.process_text_blank)
            return
        }
        when (container.behaviorStore.state.value.textSelectionAction) {
            dev.rei.android.data.TextSelectionAction.ChooseDestination -> {
                startActivity(
                    Intent(this, ShareActivity::class.java)
                        .setAction(Intent.ACTION_SEND)
                        .setType("text/plain")
                        .putExtra(Intent.EXTRA_TEXT, text),
                )
            }
            dev.rei.android.data.TextSelectionAction.QuickClip -> {
                val block = clippedBlock(text, ZonedDateTime.now())
                // The activity closes right away, so a rotation can neither drop this clip nor save it twice.
                container.appScope.launch {
                    try {
                        withContext(Dispatchers.IO) { clip(block) }
                        toast(R.string.process_text_saved)
                    } catch (failure: Exception) {
                        toast(R.string.process_text_failed)
                    }
                }
            }
        }
    }

    private suspend fun clip(block: String) = withContext(Dispatchers.IO) {
        val store = container.offlineStore
        val catalog = container.offlineCatalog
        val inbox = store.inboxNode()
        val cached = inbox?.let { store.knowledgeBody(it.id) }
        if (inbox != null && cached != null) {
            val appended = if (cached.body.isBlank()) block.trim() else cached.body.trimEnd() + block
            store.writeKnowledgeDraft(inbox.id, inbox.title, inbox.description, appended, cached.tags, cached.baseRevision)
        }
        store.enqueue(
            OutboxOp.KnowledgeAppend,
            targetId = inbox?.id,
            baseRevision = cached?.baseRevision?.toString(),
            payloadJson = OfflinePayloads.knowledge(KnowledgeWritePayload(appendText = block)),
        )
        SyncScheduler.enqueue(applicationContext)
        catalog.refreshCachedShortcuts()
    }

    private fun toast(message: Int) {
        Toast.makeText(applicationContext, getString(message), Toast.LENGTH_SHORT).show()
    }

    private companion object {
        const val RestoreWaitMs = 5_000L
    }
}
