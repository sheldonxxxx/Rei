package dev.rei.android.feature.agents

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import dev.rei.android.R
import dev.rei.android.data.ReiApi
import dev.rei.android.data.knowledgeTree
import dev.rei.android.data.spaces
import dev.rei.android.feature.settings.FormButton
import dev.rei.android.feature.settings.rememberResource
import dev.rei.android.ui.components.ReiIconButton
import dev.rei.android.ui.components.ReiSheet
import dev.rei.android.ui.components.StatusBanner
import dev.rei.android.ui.components.StatusKind
import dev.rei.android.ui.icons.ReiIcons

@Composable
internal fun KnowledgeScopePicker(api: ReiApi, selected: Set<String>, update: (Set<String>) -> Unit, onDone: () -> Unit) {
    val resource = rememberResource("agent.access.knowledgeTree", api) { api.knowledgeTree() }
    // The tree may have changed while the sheet was closed or after a rejected save.
    LaunchedEffect(resource) { if (resource.value != null && !resource.loading) resource.reload() }
    val nodes = resource.value
    val tree = remember(nodes) { nodes?.let(::KnowledgeScopeTree) }
    val failure = resource.error
    var parentId by rememberSaveable { mutableStateOf<String?>(null) }
    var limitReached by rememberSaveable { mutableStateOf(false) }
    val listState = rememberLazyListState()
    LaunchedEffect(parentId) { listState.scrollToItem(0) }

    ReiSheet(onDismiss = onDone, title = stringResource(R.string.agents_choose_folders)) {
        Column(
            Modifier.fillMaxWidth().padding(horizontal = 16.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            LazyColumn(Modifier.fillMaxWidth().heightIn(max = 500.dp).weight(1f, fill = false), state = listState) {
                item {
                    Text(
                        stringResource(R.string.agents_folder_inheritance_help),
                        Modifier.padding(horizontal = 8.dp, vertical = 4.dp), style = MaterialTheme.typography.bodyMedium,
                    )
                    Text(
                        if (selected.isEmpty()) stringResource(R.string.agents_empty_knowledge_selection)
                        else pluralStringResource(R.plurals.agents_folders_selected, selected.size, selected.size),
                        Modifier.padding(horizontal = 8.dp, vertical = 4.dp), style = MaterialTheme.typography.labelLarge,
                    )
                    if (limitReached) StatusBanner(
                        stringResource(R.string.agents_folder_limit, AgentFolderLimit),
                        kind = StatusKind.Error,
                    )
                    if (failure != null) StatusBanner(
                        failure.asString(), kind = StatusKind.Error, actionLabel = stringResource(R.string.common_try_again),
                        onAction = resource::reload,
                    )
                    if (resource.loading) Text(
                        stringResource(R.string.agents_loading_folders), Modifier.padding(horizontal = 8.dp, vertical = 8.dp),
                    )
                }
                if (tree != null) {
                    val parent = parentId?.let { tree.byId[it] }
                    val children = tree.children[parent?.id].orEmpty()
                    item {
                        if (parent != null) {
                            TextButton(onClick = { parentId = tree.ancestors(parent.id).lastOrNull()?.id }) {
                                Text(stringResource(R.string.agents_folder_up))
                            }
                        }
                        val path = if (parent == null) stringResource(R.string.agents_all_folders)
                        else (tree.ancestors(parent.id).map { it.title } + parent.title).joinToString(" › ")
                        Text(path, Modifier.padding(horizontal = 8.dp, vertical = 6.dp), style = MaterialTheme.typography.titleSmall)
                        if (children.isEmpty()) Text(
                            stringResource(R.string.agents_no_subfolders), Modifier.padding(horizontal = 8.dp, vertical = 8.dp),
                        )
                    }
                    items(children, key = { it.id }) { node ->
                        val inherited = tree.inheritedFrom(node.id, selected)
                        val direct = node.id in selected
                        val expandable = tree.children[node.id].orEmpty().isNotEmpty()
                        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                            ScopeCheckboxRow(
                                node.title, direct || inherited != null,
                                enabled = !resource.loading && (direct || inherited == null),
                                summary = when {
                                    inherited != null && !direct -> stringResource(R.string.agents_included_by_folder, inherited.title)
                                    direct -> stringResource(R.string.agents_included_with_descendants)
                                    else -> null
                                },
                                modifier = Modifier.weight(1f),
                                change = {
                                    val next = tree.selection(node.id, selected)
                                    limitReached = next.size > AgentFolderLimit
                                    if (!limitReached) update(next)
                                },
                            )
                            Box(Modifier.heightIn(min = 48.dp)) {
                                if (expandable) ReiIconButton(
                                    ReiIcons.Forward, stringResource(R.string.agents_open_folder, node.title),
                                    { parentId = node.id },
                                )
                            }
                        }
                    }
                    if (!resource.loading && failure == null) {
                        items((selected - tree.byId.keys).sorted(), key = { "missing:$it" }) { id ->
                            ScopeCheckboxRow(
                                stringResource(R.string.agents_missing_folder), true, true, id,
                                change = { limitReached = false; update(selected - id) },
                            )
                        }
                    }
                }
            }
            FormButton(stringResource(R.string.common_done), onDone, modifier = Modifier.padding(bottom = 4.dp))
        }
    }
}

/** Picks the live Spaces an agent may use; reloaded whenever the sheet reopens so unavailable Spaces can be removed. */
@Composable
internal fun SpaceScopePicker(api: ReiApi, selected: Set<String>, update: (Set<String>) -> Unit, onDone: () -> Unit) {
    val resource = rememberResource("agent.access.spaces", api) { api.spaces("all").spaces }
    LaunchedEffect(resource) { if (resource.value != null && !resource.loading) resource.reload() }
    val spaces = resource.value
    val failure = resource.error

    ReiSheet(onDismiss = onDone, title = stringResource(R.string.agents_choose_spaces)) {
        Column(
            Modifier.fillMaxWidth().padding(horizontal = 16.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            LazyColumn(Modifier.fillMaxWidth().heightIn(max = 500.dp).weight(1f, fill = false)) {
                item {
                    Text(
                        if (selected.isEmpty()) stringResource(R.string.agents_empty_space_selection)
                        else pluralStringResource(R.plurals.agents_spaces_selected, selected.size, selected.size),
                        Modifier.padding(horizontal = 8.dp, vertical = 4.dp), style = MaterialTheme.typography.labelLarge,
                    )
                    if (failure != null) StatusBanner(
                        failure.asString(), kind = StatusKind.Error, actionLabel = stringResource(R.string.common_try_again),
                        onAction = resource::reload,
                    )
                    if (spaces == null && resource.loading) Text(
                        stringResource(R.string.agents_loading_spaces), Modifier.padding(horizontal = 8.dp, vertical = 8.dp),
                    )
                }
                if (spaces != null) {
                    if (spaces.isEmpty()) item {
                        Text(stringResource(R.string.agents_no_spaces), Modifier.padding(horizontal = 8.dp, vertical = 8.dp))
                    }
                    items(spaces, key = { it.id }) { space ->
                        ScopeCheckboxRow(
                            space.title.ifBlank { space.id }, space.id in selected, true,
                            summary = space.description.takeIf(String::isNotBlank),
                            change = { checked -> update(if (checked) selected + space.id else selected - space.id) },
                        )
                    }
                    if (!resource.loading && failure == null) {
                        items((selected - spaces.map { it.id }.toSet()).sorted(), key = { "missing:$it" }) { id ->
                            ScopeCheckboxRow(
                                stringResource(R.string.agents_missing_space), true, true, id,
                                change = { update(selected - id) },
                            )
                        }
                    }
                }
            }
            FormButton(stringResource(R.string.common_done), onDone, modifier = Modifier.padding(bottom = 4.dp))
        }
    }
}
