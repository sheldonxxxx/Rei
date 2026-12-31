package dev.rei.android.feature.widgets

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import dev.rei.android.MainActivity
import dev.rei.android.R
import dev.rei.android.ReiApplication
import dev.rei.android.data.offline.KnowledgeWritePayload
import dev.rei.android.data.offline.OfflinePayloads
import dev.rei.android.data.offline.OutboxOp
import dev.rei.android.data.offline.SyncScheduler
import dev.rei.android.feature.share.ShareActivity
import dev.rei.android.feature.share.ShortcutIds
import dev.rei.android.ui.theme.ReiShapes
import dev.rei.android.ui.theme.ReiTheme
import dev.rei.android.ui.theme.ThemePreference
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * Translucent home-screen capture sheet launched from Quick Ask and Pinned Knowledge widgets.
 * Supports offline-safe quick notes / checklist appends and launching Library file/media pickers into [ShareActivity].
 */
class WidgetCaptureActivity : ComponentActivity() {
    /** The widget was tapped again: a half-written note for the same page stays, anything else starts over. */
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        val same = listOf(EXTRA_MODE, EXTRA_PAGE_ID).all { intent.getStringExtra(it) == this.intent.getStringExtra(it) }
        if (same) return
        finish()
        startActivity(intent)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        val app = application as ReiApplication
        val container = app.container
        val mode = intent.getStringExtra(EXTRA_MODE) ?: MODE_QUICK_NOTE
        val targetPageId = intent.getStringExtra(EXTRA_PAGE_ID)
        val signedIn = WidgetStore.isSignedIn(this)

        setContent {
            val theme by container.themePreferenceStore.preference.collectAsStateWithLifecycle(ThemePreference.System)
            val scope = rememberCoroutineScope()

            ReiTheme(theme) {
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .background(Color.Black.copy(alpha = 0.36f))
                        .imePadding()
                        .clickable(
                            interactionSource = remember { MutableInteractionSource() },
                            indication = null,
                            onClick = { finish() },
                        ),
                    contentAlignment = Alignment.Center,
                ) {
                    Surface(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(20.dp)
                            .widthIn(max = 460.dp)
                            .clickable(
                                interactionSource = remember { MutableInteractionSource() },
                                indication = null,
                                onClick = {},
                            ),
                        shape = ReiShapes.Card,
                        color = ReiTheme.colors.card,
                        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                    ) {
                        when {
                            !signedIn -> SignedOutCaptureCard(
                                onSignIn = {
                                    startActivity(Intent(this@WidgetCaptureActivity, MainActivity::class.java))
                                    finish()
                                },
                                onCancel = { finish() },
                            )
                            mode == MODE_QUICK_UPLOAD -> QuickUploadCard(
                                onPicked = { uris ->
                                    if (uris.isNotEmpty()) {
                                        launchShareForLibrary(uris)
                                    }
                                    finish()
                                },
                                onCancel = { finish() },
                            )
                            else -> QuickNoteCard(
                                pageTitle = remember(targetPageId) {
                                    targetPageId?.let { id ->
                                        runCatching { container.offlineStore.knowledgeNode(id)?.title }.getOrNull()
                                    }
                                },
                                onSave = { rawText, asChecklist ->
                                    scope.launch {
                                        saveQuickNote(container, targetPageId, rawText, asChecklist)
                                        runOnUiThread {
                                            Toast.makeText(
                                                this@WidgetCaptureActivity,
                                                getString(R.string.widget_note_saved),
                                                Toast.LENGTH_SHORT,
                                            ).show()
                                            finish()
                                        }
                                    }
                                },
                                onCancel = { finish() },
                            )
                        }
                    }
                }
            }
        }
    }

    private suspend fun saveQuickNote(
        container: dev.rei.android.di.AppContainer,
        targetPageId: String?,
        rawText: String,
        asChecklist: Boolean,
    ) {
        val trimmed = rawText.trim()
        if (trimmed.isEmpty()) return
        val appendText = if (asChecklist) "- [ ] $trimmed" else trimmed
        withContext(Dispatchers.IO) {
            val store = container.offlineStore
            val resolvedId = when {
                targetPageId.isNullOrBlank() || targetPageId == KNOWLEDGE_INBOX_SENTINEL -> store.inboxNode()?.id
                else -> targetPageId
            }
            val payload = OfflinePayloads.knowledge(KnowledgeWritePayload(appendText = appendText))
            store.enqueue(OutboxOp.KnowledgeAppend, resolvedId, null, payload)

            // Optimistically append to cached body so the Pinned Knowledge widget updates immediately offline.
            // SyncEngine.applyKnowledgeServerPage clears localDirty once the server accepts the append.
            if (resolvedId != null) {
                val node = store.knowledgeNode(resolvedId)
                val body = store.knowledgeBody(resolvedId)
                if (node != null && body != null && !node.locked && body.conflictServerBody == null) {
                    val block = appendText.trim('\n').trimEnd()
                    val nextBody = if (body.body.isBlank()) block else body.body.trimEnd() + "\n\n" + block
                    store.writeKnowledgeDraft(
                        pageId = node.id,
                        title = node.title,
                        description = node.description,
                        body = nextBody,
                        tags = body.tags,
                        baseRevision = body.baseRevision,
                    )
                }
            }
        }
        SyncScheduler.enqueue(this)
        WidgetUpdater.refreshKnowledgeAsync(this)
    }

    private fun launchShareForLibrary(uris: List<Uri>) {
        val shareIntent = Intent(this, ShareActivity::class.java).apply {
            action = Intent.ACTION_SEND_MULTIPLE
            type = "*/*"
            putParcelableArrayListExtra(Intent.EXTRA_STREAM, ArrayList(uris))
            putExtra(ShareActivity.EXTRA_SHORTCUT_ID, ShortcutIds.LibraryFolder)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        startActivity(shareIntent)
    }

    companion object {
        const val EXTRA_MODE = "widget_capture_mode"
        const val EXTRA_PAGE_ID = "widget_capture_page_id"
        const val MODE_QUICK_NOTE = "quick_note"
        const val MODE_QUICK_UPLOAD = "quick_upload"

        fun quickNoteIntent(context: Context, pageId: String? = null): Intent =
            Intent(context, WidgetCaptureActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
                putExtra(EXTRA_MODE, MODE_QUICK_NOTE)
                if (!pageId.isNullOrBlank()) putExtra(EXTRA_PAGE_ID, pageId)
            }

        fun quickUploadIntent(context: Context): Intent =
            Intent(context, WidgetCaptureActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
                putExtra(EXTRA_MODE, MODE_QUICK_UPLOAD)
            }
    }
}

@Composable
private fun SignedOutCaptureCard(onSignIn: () -> Unit, onCancel: () -> Unit) {
    Column(Modifier.padding(20.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Text(stringResource(R.string.widget_sign_in), style = MaterialTheme.typography.titleMedium)
        Text(
            stringResource(R.string.widget_sign_in_hint),
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
            TextButton(onClick = onCancel) { Text(stringResource(R.string.common_cancel)) }
            Spacer(Modifier.widthIn(min = 8.dp))
            Button(onClick = onSignIn) { Text(stringResource(R.string.widget_sign_in)) }
        }
    }
}

@Composable
private fun QuickNoteCard(
    pageTitle: String?,
    onSave: (String, Boolean) -> Unit,
    onCancel: () -> Unit,
) {
    var text by rememberSaveable { mutableStateOf("") }
    var asChecklist by rememberSaveable { mutableStateOf(false) }
    val focusRequester = remember { FocusRequester() }
    LaunchedEffect(Unit) { focusRequester.requestFocus() }

    Column(Modifier.padding(20.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Text(
            text = if (!pageTitle.isNullOrBlank()) {
                stringResource(R.string.widget_note_append_title, pageTitle)
            } else {
                stringResource(R.string.widget_note_title)
            },
            style = MaterialTheme.typography.titleMedium,
        )
        OutlinedTextField(
            value = text,
            onValueChange = { text = it },
            modifier = Modifier.fillMaxWidth().focusRequester(focusRequester),
            placeholder = { Text(stringResource(R.string.widget_note_placeholder)) },
            minLines = 3,
            maxLines = 6,
        )
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                stringResource(R.string.widget_note_checklist_toggle),
                style = MaterialTheme.typography.bodyMedium,
            )
            Switch(checked = asChecklist, onCheckedChange = { asChecklist = it })
        }
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
            TextButton(onClick = onCancel) { Text(stringResource(R.string.common_cancel)) }
            Spacer(Modifier.widthIn(min = 8.dp))
            Button(
                onClick = { onSave(text, asChecklist) },
                enabled = text.isNotBlank(),
            ) { Text(stringResource(R.string.common_save)) }
        }
    }
}

@Composable
private fun QuickUploadCard(
    onPicked: (List<Uri>) -> Unit,
    onCancel: () -> Unit,
) {
    val mediaPicker = rememberLauncherForActivityResult(
        ActivityResultContracts.PickMultipleVisualMedia(maxItems = 10),
    ) { uris -> onPicked(uris) }
    val filePicker = rememberLauncherForActivityResult(
        ActivityResultContracts.OpenMultipleDocuments(),
    ) { uris -> onPicked(uris) }

    Column(Modifier.padding(20.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Text(stringResource(R.string.widget_upload_title), style = MaterialTheme.typography.titleMedium)
        Text(
            stringResource(R.string.widget_upload_hint),
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Spacer(Modifier.height(2.dp))
        Button(
            onClick = { mediaPicker.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageAndVideo)) },
            modifier = Modifier.fillMaxWidth(),
        ) { Text(stringResource(R.string.widget_upload_media)) }
        OutlinedButton(
            onClick = { filePicker.launch(arrayOf("*/*")) },
            modifier = Modifier.fillMaxWidth(),
        ) { Text(stringResource(R.string.widget_upload_files)) }
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
            TextButton(onClick = onCancel) { Text(stringResource(R.string.common_cancel)) }
        }
    }
}
