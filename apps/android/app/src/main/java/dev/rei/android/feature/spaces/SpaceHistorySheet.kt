package dev.rei.android.feature.spaces

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import dev.rei.android.R
import dev.rei.android.data.ReiApi
import dev.rei.android.data.ReiApiException
import dev.rei.android.data.SpaceDetail
import dev.rei.android.data.SpaceRevision
import dev.rei.android.data.SpaceStatus
import dev.rei.android.data.knowledgePage
import dev.rei.android.data.restoreSpaceRevision
import dev.rei.android.data.spaceRevision
import dev.rei.android.feature.settings.dateTime
import dev.rei.android.ui.components.ConfirmDialog
import dev.rei.android.ui.components.LocalWorkspaceOpener
import dev.rei.android.ui.components.ReiSheet
import dev.rei.android.ui.components.StatusBanner
import dev.rei.android.ui.components.StatusKind
import dev.rei.android.ui.components.chat.SpaceSurfaceView
import dev.rei.android.ui.components.chat.SurfaceHost
import dev.rei.android.ui.theme.ReiShapes
import dev.rei.android.ui.theme.ReiTheme
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/**
 * Revision history for a Space (newest first): actor, Current / Outside content badges, summary, timestamp,
 * changed paths, and Open chat when the revision came from a session. Selecting a revision fetches
 * `GET /api/spaces/:id/revisions/:revision` and previews it as a frozen A2UI surface, formatted Canvas dataModel and
 * HTML, or a pruned-snapshot notice. A non-head revision of an active Space can be restored after confirmation via
 * `POST /api/spaces/:id/restore-revision`; [onRestored] receives the updated detail.
 */
@Composable
fun SpaceHistorySheet(
    api: ReiApi,
    detail: SpaceDetail,
    onDismiss: () -> Unit,
    onRestored: (SpaceDetail) -> Unit,
    onOpenChat: (String) -> Unit,
    onOpenSpace: (String) -> Unit,
    onError: (String) -> Unit = {},
    onAuthFailure: (ReiApiException) -> Unit = {},
    writeScope: CoroutineScope? = null,
) {
    val space = detail.space
    val context = LocalContext.current
    val opener = LocalWorkspaceOpener.current
    val localScope = rememberCoroutineScope()
    val scope = writeScope ?: localScope
    val revisions = remember(detail.revisions) { detail.revisions.sortedByDescending { it.revision } }
    var selected by remember(space.id) { mutableStateOf<Int?>(null) }
    var preview by remember(space.id) { mutableStateOf<SpaceRevision?>(null) }
    var loading by remember(space.id) { mutableStateOf(false) }
    var loadError by remember(space.id) { mutableStateOf<String?>(null) }
    var loadAttempt by remember(space.id) { mutableIntStateOf(0) }
    var restoring by remember { mutableStateOf(false) }
    var restoreError by remember { mutableStateOf<String?>(null) }
    var confirmRestore by remember { mutableStateOf(false) }

    val host = remember(api, opener, onOpenSpace) {
        SurfaceHost(
            hideHeader = true,
            interactive = false,
            loadKnowledgePage = { pageId -> runCatching { api.knowledgePage(pageId) }.getOrNull() },
            openFile = { fileId, versionId -> opener?.openFile(fileId, versionId) },
            openPage = { pageId, anchor -> opener?.openPage(pageId, anchor) },
            openSpace = onOpenSpace,
        )
    }

    LaunchedEffect(space.id, selected, loadAttempt) {
        val revision = selected ?: return@LaunchedEffect
        loading = true
        loadError = null
        preview = null
        try {
            preview = api.spaceRevision(space.id, revision)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failure: Exception) {
            reportSpaceAuthFailure(failure, onAuthFailure)
            loadError = spaceErrorMessage(context, failure, R.string.space_mgmt_history_load_failed)
        } finally {
            loading = false
        }
    }

    fun restore(revision: Int) {
        if (restoring) return
        restoring = true
        restoreError = null
        scope.launch {
            try {
                val updated = api.restoreSpaceRevision(space.id, revision)
                onRestored(updated)
                onDismiss()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                reportSpaceAuthFailure(failure, onAuthFailure)
                val message = spaceErrorMessage(context, failure, R.string.space_mgmt_history_restore_failed)
                restoreError = message
                onError(message)
            } finally {
                restoring = false
            }
        }
    }

    val selectedRevision = selected
    val currentRevision = preview
    val selectedRow = selectedRevision?.let { value -> revisions.firstOrNull { it.revision == value } }

    ReiSheet(onDismiss = { if (!restoring) onDismiss() }, title = stringResource(R.string.space_mgmt_history_title)) {
        Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            restoreError?.let { StatusBanner(it, kind = StatusKind.Error) }
            if (selectedRevision == null) {
                Text(
                    stringResource(R.string.space_mgmt_history_help),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                if (revisions.isEmpty()) {
                    Text(
                        stringResource(R.string.space_mgmt_history_no_revisions),
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                } else {
                    Column(
                        Modifier.fillMaxWidth().heightIn(max = 500.dp).verticalScroll(rememberScrollState()),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        revisions.forEach { revision ->
                            RevisionCard(
                                revision = revision,
                                current = revision.revision == space.revision,
                                enabled = !restoring,
                                onPreview = {
                                    loadError = null
                                    restoreError = null
                                    selected = revision.revision
                                },
                                onOpenChat = { sessionId ->
                                    onDismiss()
                                    onOpenChat(sessionId)
                                },
                            )
                        }
                    }
                }
                OutlinedButton(
                    onClick = onDismiss,
                    enabled = !restoring,
                    modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
                    shape = ReiShapes.Pill,
                ) {
                    Text(stringResource(R.string.common_close))
                }
            } else {
                TextButton(
                    onClick = { selected = null; loadError = null; restoreError = null },
                    enabled = !restoring,
                    modifier = Modifier.heightIn(min = 48.dp),
                ) {
                    Text(stringResource(R.string.space_mgmt_history_back))
                }
                Column(
                    Modifier.fillMaxWidth().heightIn(max = 480.dp).verticalScroll(rememberScrollState()),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    val heading = currentRevision ?: selectedRow
                    if (heading != null) {
                        RevisionHeading(heading, current = selectedRevision == space.revision)
                    }
                    when {
                        loading -> Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
                            Text(stringResource(R.string.space_mgmt_history_loading), style = MaterialTheme.typography.bodyMedium)
                        }
                        loadError != null -> StatusBanner(
                            loadError.orEmpty(),
                            kind = StatusKind.Error,
                            actionLabel = stringResource(R.string.common_try_again),
                            onAction = { loadAttempt++ },
                        )
                        currentRevision != null -> {
                            val sessionId = currentRevision.sessionId
                            if (sessionId != null) {
                                TextButton(
                                    onClick = { onDismiss(); onOpenChat(sessionId) },
                                    enabled = !restoring,
                                    modifier = Modifier.heightIn(min = 48.dp),
                                ) {
                                    Text(stringResource(R.string.space_mgmt_open_chat))
                                }
                            }
                            HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                            RevisionSnapshot(api, detail, currentRevision, host)
                        }
                    }
                }
                if (currentRevision != null && !loading && loadError == null) {
                    val previewKind = currentRevision.let { revisionPreviewKind(it, detail.space.viewKind) }
                    if (canRestoreRevision(selectedRevision, space.revision, space.status, previewKind)) {
                        Button(
                            onClick = { confirmRestore = true },
                            enabled = !restoring,
                            modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
                            shape = ReiShapes.Pill,
                        ) {
                            Text(stringResource(if (restoring) R.string.space_mgmt_history_restoring else R.string.space_mgmt_history_restore))
                        }
                    } else if (selectedRevision != space.revision && space.status == SpaceStatus.Archived) {
                        StatusBanner(stringResource(R.string.space_mgmt_history_archived_restore), kind = StatusKind.Info)
                    }
                }
            }
        }
    }

    if (confirmRestore && selectedRevision != null) {
        ConfirmDialog(
            title = stringResource(R.string.space_mgmt_history_restore_title, selectedRevision),
            text = stringResource(R.string.space_mgmt_history_restore_body, selectedRevision),
            confirmLabel = stringResource(R.string.space_mgmt_history_restore_confirm),
            onConfirm = {
                confirmRestore = false
                restore(selectedRevision)
            },
            onDismiss = { confirmRestore = false },
            busy = restoring,
            confirmEnabled = !restoring,
        )
    }
}

@Composable
private fun RevisionCard(
    revision: SpaceRevision,
    current: Boolean,
    enabled: Boolean,
    onPreview: () -> Unit,
    onOpenChat: (String) -> Unit,
) {
    Surface(
        modifier = Modifier.fillMaxWidth(),
        shape = ReiShapes.Card,
        color = ReiTheme.colors.card,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
    ) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            RevisionHeading(revision, current)
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(4.dp),
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                TextButton(onClick = onPreview, enabled = enabled, modifier = Modifier.heightIn(min = 48.dp)) {
                    Text(stringResource(R.string.space_mgmt_history_preview))
                }
                val sessionId = revision.sessionId
                if (sessionId != null) {
                    TextButton(onClick = { onOpenChat(sessionId) }, enabled = enabled, modifier = Modifier.heightIn(min = 48.dp)) {
                        Text(stringResource(R.string.space_mgmt_open_chat))
                    }
                }
            }
        }
    }
}

@Composable
private fun RevisionHeading(revision: SpaceRevision, current: Boolean) {
    val actorKind = stringResource(spaceActorKindRes(revision.actor.kind))
    val actorName = revision.actor.name.trim().takeIf { it.isNotEmpty() }
    val actor = if (actorName != null) {
        stringResource(R.string.space_mgmt_history_actor, actorKind, actorName)
    } else {
        actorKind
    }
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp),
            itemVerticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                "r" + revision.revision,
                modifier = Modifier.semantics { heading() },
                style = MaterialTheme.typography.titleSmall,
            )
            if (current) {
                RevisionBadge(
                    stringResource(R.string.space_mgmt_history_current),
                    MaterialTheme.colorScheme.primaryContainer,
                    MaterialTheme.colorScheme.onPrimaryContainer,
                )
            }
            if (revision.hadOutsideContent) {
                RevisionBadge(
                    stringResource(R.string.space_mgmt_history_outside),
                    MaterialTheme.colorScheme.tertiaryContainer,
                    MaterialTheme.colorScheme.onTertiaryContainer,
                )
            }
        }
        Text(
            listOfNotNull(actor, dateTime(revision.createdAt)).joinToString(" · "),
            style = MaterialTheme.typography.labelMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        if (revision.summary.isNotBlank()) {
            Text(revision.summary, style = MaterialTheme.typography.bodyMedium)
        }
        if (revision.changedPaths.isNotEmpty()) {
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                revision.changedPaths.forEach { path -> ChangedPathChip(path) }
            }
        }
    }
}

@Composable
private fun RevisionBadge(text: String, container: androidx.compose.ui.graphics.Color, content: androidx.compose.ui.graphics.Color) {
    Surface(shape = ReiShapes.Pill, color = container, contentColor = content) {
        Text(
            text,
            Modifier.padding(horizontal = 8.dp, vertical = 3.dp),
            style = MaterialTheme.typography.labelSmall,
        )
    }
}

@Composable
private fun ChangedPathChip(path: String) {
    Surface(shape = ReiShapes.Pill, color = MaterialTheme.colorScheme.surfaceContainerHigh) {
        Text(
            path,
            Modifier.padding(horizontal = 8.dp, vertical = 3.dp),
            style = MaterialTheme.typography.labelSmall.copy(fontFamily = FontFamily.Monospace),
        )
    }
}

@Composable
private fun RevisionSnapshot(
    api: ReiApi,
    detail: SpaceDetail,
    revision: SpaceRevision,
    host: SurfaceHost,
) {
    when (revisionPreviewKind(revision, detail.space.viewKind)) {
        RevisionPreviewKind.Pruned -> StatusBanner(
            stringResource(R.string.space_mgmt_history_pruned),
            kind = StatusKind.Info,
        )
        RevisionPreviewKind.A2ui -> {
            val components = revision.components
            if (components == null) {
                StatusBanner(stringResource(R.string.space_mgmt_history_pruned), kind = StatusKind.Info)
            } else {
                SpaceSurfaceView(
                    api = api,
                    surfaceId = detail.space.id,
                    title = detail.space.title,
                    revision = revision.revision,
                    components = components,
                    dataModel = revision.dataModel ?: JsonObject(emptyMap()),
                    fallback = detail.fallback,
                    host = host,
                    state = "frozen",
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        }
        RevisionPreviewKind.Canvas -> {
            val dataModel = revision.dataModel
            if (dataModel != null) {
                val formatted = remember(dataModel) { SnapshotJson.encodeToString(JsonElement.serializer(), dataModel) }
                SnapshotTextBlock(stringResource(R.string.space_mgmt_preview_data_model), formatted)
            }
            val html = revision.canvasHtml
            if (html != null) {
                SnapshotTextBlock(stringResource(R.string.space_mgmt_preview_canvas_html), html)
            } else {
                StatusBanner(stringResource(R.string.space_mgmt_preview_no_canvas_html), kind = StatusKind.Info)
            }
        }
    }
}

private val SnapshotJson = Json { prettyPrint = true }

@Composable
private fun SnapshotTextBlock(label: String, text: String) {
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(
            label,
            style = MaterialTheme.typography.labelLarge,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Surface(
            modifier = Modifier.fillMaxWidth(),
            shape = ReiShapes.Card,
            color = MaterialTheme.colorScheme.surfaceContainerHigh,
        ) {
            Text(
                text,
                Modifier.padding(12.dp),
                style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
            )
        }
    }
}
