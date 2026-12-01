package dev.rei.android.feature.knowledge

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import dev.rei.android.R
import dev.rei.android.data.KnowledgeNode
import dev.rei.android.data.KnowledgePageContentData
import dev.rei.android.data.KnowledgePageData
import dev.rei.android.data.KnowledgeRevision
import dev.rei.android.data.ReiApi
import dev.rei.android.data.knowledgeRevision
import dev.rei.android.data.knowledgeTree
import dev.rei.android.data.previewKnowledgeSource
import dev.rei.android.feature.settings.Resource
import dev.rei.android.feature.settings.Writes
import dev.rei.android.feature.settings.dateTime
import dev.rei.android.feature.settings.rememberResource
import dev.rei.android.ui.components.ConfirmDialog
import dev.rei.android.ui.components.ReiSheet
import dev.rei.android.ui.components.SettingsRow
import dev.rei.android.ui.components.StatusBanner
import dev.rei.android.ui.components.StatusKind
import dev.rei.android.ui.components.markdown.ReiMarkdown
import dev.rei.android.ui.icons.ReiIcons

internal fun knowledgeMoveTargets(tree: List<KnowledgeNode>, pageId: String): List<KnowledgeRow> {
    val children = tree.groupBy { it.parentId }
    val blocked = HashSet<String>()
    val pending = ArrayDeque(listOf(pageId))
    while (pending.isNotEmpty()) {
        val id = pending.removeFirst()
        if (blocked.add(id)) children[id].orEmpty().forEach { pending.add(it.id) }
    }
    val available = tree.filterNot { it.id in blocked || it.trashedAt != null }
    return knowledgeRows(KnowledgeTab.All, available, emptyList(), available.mapTo(HashSet()) { it.id })
}

@Composable
internal fun rememberKnowledgeWrite(): Writes {
    val scope = rememberCoroutineScope()
    return remember(scope) { Writes(scope) }
}

@Composable
internal fun MoveKnowledgePage(
    api: ReiApi, page: KnowledgePageData, onMove: suspend (String?) -> Unit, onClose: () -> Unit,
) {
    val tree = rememberResource("knowledge.move", api to page.id) { api.knowledgeTree() }
    LaunchedEffect(page.id) { if (tree.value != null && !tree.loading) tree.reload() }
    val writes = rememberKnowledgeWrite()
    val rows = remember(tree.value, page.id) { knowledgeMoveTargets(tree.value.orEmpty(), page.id) }
    ReiSheet(onDismiss = { if (!writes.busy) onClose() }, title = stringResource(R.string.knowledge_move_to)) {
        Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp)) {
            PageActionStatus(tree, writes)
            LazyColumn(Modifier.heightIn(max = 450.dp)) {
                item {
                    SettingsRow(
                        stringResource(R.string.knowledge_top_level), icon = ReiIcons.Folder,
                        onClick = if (writes.busy || page.parentId == null || tree.value == null) null else ({
                            writes.run { onMove(null); onClose() }
                        }),
                    )
                }
                items(rows, key = { it.node.id }) { row ->
                    SettingsRow(
                        row.node.title, icon = ReiIcons.Page,
                        modifier = Modifier.padding(start = (12 * row.depth.coerceAtMost(6)).dp),
                        onClick = if (writes.busy || page.parentId == row.node.id) null else ({
                            writes.run { onMove(row.node.id); onClose() }
                        }),
                    )
                }
            }
        }
    }
}

@Composable
internal fun KnowledgeHistory(
    api: ReiApi, page: KnowledgePageData, onRestore: suspend (Int, Int) -> Unit, onClose: () -> Unit,
) {
    var selected by remember { mutableStateOf<Int?>(null) }
    var confirm by remember { mutableStateOf(false) }
    val writes = rememberKnowledgeWrite()
    val revision = selected
    ReiSheet(onDismiss = { if (!writes.busy) onClose() }, title = stringResource(R.string.knowledge_history)) {
        Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            if (revision == null) LazyColumn(Modifier.heightIn(max = 450.dp)) {
                items(page.revisions, key = { it.number }) { entry ->
                    SettingsRow(
                        stringResource(R.string.knowledge_revision_number, entry.number),
                        summary = listOfNotNull(entry.author.takeIf { it.isNotBlank() }, dateTime(entry.date)).joinToString(" · "),
                        trailing = { if (entry.number == page.revision) Text(stringResource(R.string.knowledge_revision_current)) },
                        onClick = { selected = entry.number },
                    )
                }
            } else {
                val resource = rememberResource("knowledge.revision", Triple(api, page.id, revision)) {
                    api.knowledgeRevision(page.id, revision)
                }
                val entry = resource.value
                TextButton({ selected = null; writes.error = null }, enabled = !writes.busy) {
                    Text(stringResource(R.string.knowledge_back_to_history))
                }
                PageActionStatus(resource, writes)
                if (entry != null) {
                    RevisionTitle(entry)
                    KnowledgeDraftPreview(entry.content, api, maxHeight = 320)
                    if (!page.trashed && page.revision != revision) Button({ confirm = true }, enabled = !writes.busy) {
                        Text(stringResource(R.string.knowledge_restore_revision))
                    }
                }
            }
        }
    }
    if (confirm && revision != null) ConfirmDialog(
        title = stringResource(R.string.knowledge_restore_revision),
        text = stringResource(R.string.knowledge_restore_revision_help, revision),
        confirmLabel = stringResource(R.string.knowledge_restore),
        onConfirm = {
            confirm = false
            writes.run { onRestore(revision, page.revision); onClose() }
        },
        onDismiss = { confirm = false },
    )
}

@Composable
private fun RevisionTitle(revision: KnowledgeRevision) {
    Text(
        stringResource(R.string.knowledge_revision_number, revision.number),
        style = MaterialTheme.typography.titleMedium,
    )
}

@Composable
internal fun PreviewKnowledgeDraft(api: ReiApi, draft: PageDraft, source: String?, onClose: () -> Unit) {
    ReiSheet(onDismiss = onClose, title = stringResource(R.string.knowledge_preview)) {
        Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp)) {
            if (source == null) {
                KnowledgeDraftPreview(KnowledgePageContentData(draft.title, draft.description, draft.body, draft.tags), api)
            } else {
                val resource = rememberResource("knowledge.source.preview", api to source) { api.previewKnowledgeSource(source) }
                PageActionStatus(resource)
                resource.value?.let { KnowledgeDraftPreview(it, api) }
            }
            TextButton(onClose) { Text(stringResource(R.string.common_close)) }
        }
    }
}

@Composable
private fun KnowledgeDraftPreview(content: KnowledgePageContentData, api: ReiApi, maxHeight: Int = 420) {
    Column(
        Modifier.fillMaxWidth().heightIn(max = maxHeight.dp).verticalScroll(rememberScrollState()),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(content.title, style = MaterialTheme.typography.headlineSmall)
        if (content.description.isNotBlank()) Text(content.description)
        if (content.tags.isNotEmpty()) Text(content.tags.joinToString(" · ") { "#$it" })
        ReiMarkdown(content.body, api)
    }
}

@Composable
private fun PageActionStatus(resource: Resource<*>, writes: Writes? = null) {
    if (writes?.busy == true || resource.loading) Text(stringResource(R.string.knowledge_action_working))
    writes?.error?.let { StatusBanner(it.asString(), kind = StatusKind.Error) }
    resource.error?.let {
        StatusBanner(it.asString(), kind = StatusKind.Error, actionLabel = stringResource(R.string.common_try_again), onAction = resource::reload)
    }
}
