package dev.rei.android.feature.offline

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import dev.rei.android.R
import dev.rei.android.data.offline.OfflinePayloads
import dev.rei.android.data.offline.OutboxItem
import dev.rei.android.data.offline.OutboxOp
import dev.rei.android.data.offline.OutboxState
import dev.rei.android.data.offline.SyncErrors
import dev.rei.android.data.offline.SyncScheduler
import dev.rei.android.di.AppContainer
import dev.rei.android.ui.components.ReiSheet
import dev.rei.android.ui.components.StatusBanner
import dev.rei.android.ui.components.StatusKind
import dev.rei.android.ui.theme.ReiShapes
import dev.rei.android.ui.theme.ReiTheme
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** One quiet banner for queued work that needs a decision; pending-only work stays invisible. */
@Composable
fun SyncIssuesBanner(container: AppContainer, modifier: Modifier = Modifier) {
    val status by container.syncStatusRepository.state.collectAsStateWithLifecycle()
    if (!status.needsAttention) return
    var open by remember { mutableStateOf(false) }
    val count = status.failed + status.conflicts
    StatusBanner(
        text = if (count == 1) stringResource(R.string.sync_needs_you_one) else stringResource(R.string.sync_needs_you, count),
        modifier = modifier,
        kind = StatusKind.Attention,
        actionLabel = stringResource(R.string.sync_review),
        onAction = { open = true },
    )
    if (open) {
        SyncIssuesSheet(container) { open = false }
    }
}

@Composable
private fun SyncIssuesSheet(container: AppContainer, onDismiss: () -> Unit) {
    val status by container.syncStatusRepository.state.collectAsStateWithLifecycle()
    val scope = rememberCoroutineScope()
    val engine = container.syncEngine
    fun requestSync() {
        SyncScheduler.enqueue(container.appContext)
        if (container.behaviorStore.state.value.wifiOnlyLargeUploads) {
            SyncScheduler.enqueue(container.appContext, requiresUnmetered = true)
        }
        container.syncStatusRepository.refresh()
    }
    ReiSheet(onDismiss = onDismiss, title = stringResource(R.string.sync_sheet_title)) {
        Column(
            Modifier.fillMaxWidth().heightIn(max = 480.dp).verticalScroll(rememberScrollState()).padding(horizontal = 20.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            status.items.filter { it.state == OutboxState.Conflict || it.state == OutboxState.Failed }.forEach { item ->
                Surface(
                    shape = ReiShapes.Card,
                    color = ReiTheme.colors.card,
                    border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text(outboxTitle(container, item), style = MaterialTheme.typography.titleSmall)
                        Text(
                            when {
                                item.state == OutboxState.Conflict && item.op == OutboxOp.LibraryUploadVersion ->
                                    stringResource(R.string.sync_conflict_library)
                                item.state == OutboxState.Conflict -> stringResource(R.string.sync_conflict_knowledge)
                                item.lastError == SyncErrors.FileMissing -> stringResource(R.string.sync_failed_file_missing)
                                item.lastError == SyncErrors.FolderMissing -> stringResource(R.string.sync_failed_folder_missing)
                                item.lastError == SyncErrors.EarlierSignIn -> stringResource(R.string.sync_failed_earlier_sign_in)
                                else -> item.lastError ?: stringResource(R.string.sync_item_change)
                            },
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            when {
                                item.state == OutboxState.Failed -> {
                                    TextButton({
                                        scope.launch {
                                            withContext(Dispatchers.IO) { engine.retry(item.id) }
                                            requestSync()
                                        }
                                    }) { Text(stringResource(R.string.sync_retry)) }
                                    TextButton({
                                        scope.launch {
                                            withContext(Dispatchers.IO) { engine.discard(item.id) }
                                            container.workspaceRepository.notifyFilesChanged()
                                            container.workspaceRepository.notifyPagesChanged()
                                            requestSync()
                                        }
                                    }) { Text(stringResource(R.string.sync_discard)) }
                                }
                                item.op == OutboxOp.LibraryUploadVersion -> {
                                    TextButton({
                                        scope.launch {
                                            withContext(Dispatchers.IO) { engine.uploadAsNewFile(item.id) }
                                            requestSync()
                                        }
                                    }) { Text(stringResource(R.string.sync_upload_new)) }
                                    TextButton({
                                        scope.launch {
                                            val updated = withContext(Dispatchers.IO) { engine.overwriteAsNextVersion(item.id) }
                                            if (updated) requestSync()
                                        }
                                    }) { Text(stringResource(R.string.sync_overwrite_version)) }
                                }
                                else -> {
                                    TextButton({
                                        scope.launch {
                                            withContext(Dispatchers.IO) { engine.keepMine(item.id) }
                                            requestSync()
                                        }
                                    }) { Text(stringResource(R.string.sync_keep_mine)) }
                                    TextButton({
                                        scope.launch {
                                            withContext(Dispatchers.IO) { engine.keepServer(item.id) }
                                            requestSync()
                                        }
                                    }) { Text(stringResource(R.string.sync_keep_server)) }
                                    TextButton({
                                        scope.launch {
                                            withContext(Dispatchers.IO) { engine.saveAsCopy(item.id) }
                                            requestSync()
                                        }
                                    }) { Text(stringResource(R.string.sync_save_copy)) }
                                }
                            }
                        }
                    }
                }
            }
            TextButton(onClick = onDismiss, modifier = Modifier.padding(bottom = 12.dp)) {
                Text(stringResource(R.string.common_close))
            }
        }
    }
}

private fun outboxTitle(container: AppContainer, item: OutboxItem): String {
    val upload = OfflinePayloads.decodeUpload(item.payloadJson)
    if (upload != null) return upload.fileName
    return when (item.op) {
        OutboxOp.KnowledgeCreate, OutboxOp.KnowledgeSave, OutboxOp.KnowledgeAppend ->
            container.appContext.getString(R.string.sync_item_knowledge)
        OutboxOp.LibraryCreateFolder -> OfflinePayloads.decodeFolder(item.payloadJson)?.name
            ?: container.appContext.getString(R.string.sync_item_folder)
        else -> container.appContext.getString(R.string.sync_item_change)
    }
}
