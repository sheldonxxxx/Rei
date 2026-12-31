package dev.rei.android.feature.share

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.rei.android.R
import dev.rei.android.data.MediaPreset
import dev.rei.android.data.offline.CachedKnowledgeNode
import dev.rei.android.data.offline.CachedLibraryFolder
import dev.rei.android.ui.components.ReiSheet
import dev.rei.android.ui.components.ReiTextField
import dev.rei.android.ui.components.SettingsSwitchRow
import dev.rei.android.ui.components.StatusBanner
import dev.rei.android.ui.components.StatusKind
import dev.rei.android.ui.icons.ReiIcons
import dev.rei.android.ui.theme.ReiShapes
import dev.rei.android.ui.theme.ReiTheme

/** The translucent share sheet. Stateless so previews and tests can drive every destination without an Activity. */
@Composable
fun ShareScreen(
    state: ShareUiState,
    onTab: (ShareTab) -> Unit,
    onTarget: (KnowledgeTarget) -> Unit,
    onNewParent: (String?) -> Unit,
    onTitle: (String) -> Unit,
    onBody: (String) -> Unit,
    onTagEntry: (String) -> Unit,
    onCommitTag: () -> Unit,
    onToggleTag: (String) -> Unit,
    onRemoveTag: (String) -> Unit,
    onFolder: (String?) -> Unit,
    onAgent: (String) -> Unit,
    onChatSession: (String?) -> Unit,
    onPreset: (MediaPreset) -> Unit,
    onStripGps: (Boolean) -> Unit,
    onDismissError: () -> Unit,
    onClose: () -> Unit,
    onSignIn: () -> Unit,
    onSave: () -> Unit,
) {
    ReiSheet(onDismiss = onClose, title = stringResource(R.string.share_title)) {
        if (!state.signedIn) {
            SignInCard(onSignIn)
            return@ReiSheet
        }
        Column(
            Modifier
                .fillMaxWidth()
                .heightIn(max = 600.dp)
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                ShareTab.entries.forEach { tab ->
                    FilterChip(state.tab == tab, { onTab(tab) }, { Text(stringResource(tab.labelRes)) })
                }
            }
            when (state.tab) {
                ShareTab.Knowledge -> KnowledgeDestination(
                    state, onTarget, onNewParent, onTitle, onBody, onTagEntry, onCommitTag, onToggleTag, onRemoveTag,
                )
                ShareTab.Library -> LibraryDestination(state, onFolder, onPreset, onStripGps)
                ShareTab.Chat -> ChatDestination(state, onAgent, onChatSession, onBody, onPreset, onStripGps)
            }
            state.error?.let { error ->
                StatusBanner(error.asString(), kind = StatusKind.Error, actionLabel = stringResource(R.string.common_dismiss), onAction = onDismissError)
            }
            if (state.staging) LinearProgressIndicator(Modifier.fillMaxWidth())
            Button(
                onClick = onSave,
                enabled = state.canSave && !state.staging,
                shape = ReiShapes.Pill,
                modifier = Modifier.fillMaxWidth().padding(bottom = 12.dp),
            ) {
                Text(
                    stringResource(
                        when (state.tab) {
                            ShareTab.Knowledge -> R.string.share_knowledge_save
                            ShareTab.Library -> R.string.share_library_save
                            ShareTab.Chat -> R.string.share_chat_save
                        },
                    ),
                )
            }
        }
    }
}

@Composable
private fun SignInCard(onSignIn: () -> Unit) {
    Surface(
        shape = ReiShapes.Card,
        color = ReiTheme.colors.card,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
        modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 8.dp),
    ) {
        Column(Modifier.padding(20.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text(stringResource(R.string.share_sign_in_title), style = MaterialTheme.typography.titleMedium)
            Text(stringResource(R.string.share_sign_in_body), color = MaterialTheme.colorScheme.onSurfaceVariant)
            Button(onClick = onSignIn, shape = ReiShapes.Pill) { Text(stringResource(R.string.share_sign_in_action)) }
        }
    }
}

@Composable
private fun KnowledgeDestination(
    state: ShareUiState,
    onTarget: (KnowledgeTarget) -> Unit,
    onNewParent: (String?) -> Unit,
    onTitle: (String) -> Unit,
    onBody: (String) -> Unit,
    onTagEntry: (String) -> Unit,
    onCommitTag: () -> Unit,
    onToggleTag: (String) -> Unit,
    onRemoveTag: (String) -> Unit,
) {
    val pages = remember(state.nodes) { state.nodes.filterNot(CachedKnowledgeNode::inbox).take(12) }
    Text(stringResource(R.string.share_knowledge_page), style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onSurfaceVariant)
    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        FilterChip(state.target == KnowledgeTarget.Inbox, { onTarget(KnowledgeTarget.Inbox) }, { Text(stringResource(R.string.share_knowledge_inbox)) })
        FilterChip(state.target == KnowledgeTarget.New, { onTarget(KnowledgeTarget.New) }, { Text(stringResource(R.string.share_knowledge_new)) })
        pages.forEach { page ->
            FilterChip(
                state.target == KnowledgeTarget.Page(page.id),
                { onTarget(KnowledgeTarget.Page(page.id)) },
                { Text(page.title, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.widthIn(max = 180.dp)) },
            )
        }
    }
    if (state.hasFiles) {
        StatusBanner(stringResource(R.string.share_knowledge_files_hint), kind = StatusKind.Info)
    }
    if (state.target == KnowledgeTarget.New) {
        Text(stringResource(R.string.share_knowledge_parent), style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onSurfaceVariant)
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            FilterChip(state.newParentId == null, { onNewParent(null) }, { Text(stringResource(R.string.share_knowledge_top_level)) })
            state.nodes.take(8).forEach { page ->
                FilterChip(state.newParentId == page.id, { onNewParent(page.id) }, {
                    Text(page.title, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.widthIn(max = 160.dp))
                })
            }
        }
        ReiTextField(state.title, onTitle, stringResource(R.string.share_knowledge_title), singleLine = true)
    }
    ReiTextField(
        state.body,
        onBody,
        stringResource(R.string.share_knowledge_body),
        singleLine = false,
        minLines = 3,
        maxLines = 8,
    )
    // Everything lands in the Inbox, so tags on that page would say nothing about this clip.
    if (state.target == KnowledgeTarget.Inbox) return
    Text(stringResource(R.string.share_knowledge_tags), style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onSurfaceVariant)
    if (state.tags.isNotEmpty()) {
        FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            state.tags.forEach { tag ->
                FilterChip(true, { onRemoveTag(tag) }, {
                    Text("#$tag")
                    Icon(ReiIcons.Close, stringResource(R.string.share_remove_tag, tag), modifier = Modifier.padding(start = 4.dp))
                })
            }
        }
    }
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        ReiTextField(
            state.tagEntry,
            onTagEntry,
            stringResource(R.string.share_knowledge_tags),
            singleLine = true,
            modifier = Modifier.weight(1f),
            error = state.tagError?.asString(),
        )
        TextButton(onClick = onCommitTag, enabled = state.tagEntry.isNotBlank()) { Text(stringResource(R.string.share_add)) }
    }
    val suggestions = state.allTags.filterNot { tag -> state.tags.any { it.equals(tag, ignoreCase = true) } }.take(8)
    if (suggestions.isNotEmpty()) {
        FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            suggestions.forEach { tag -> FilterChip(false, { onToggleTag(tag) }, { Text("#$tag") }) }
        }
    }
}

@Composable
private fun LibraryDestination(
    state: ShareUiState,
    onFolder: (String?) -> Unit,
    onPreset: (MediaPreset) -> Unit,
    onStripGps: (Boolean) -> Unit,
) {
    Text(stringResource(R.string.share_library_folder), style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onSurfaceVariant)
    val folders = remember(state.folders) { state.folders.take(12) }
    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        FilterChip(state.folderId == null, { onFolder(null) }, { Text(stringResource(R.string.share_library_root)) })
        folders.forEach { folder: CachedLibraryFolder ->
            FilterChip(state.folderId == folder.id, { onFolder(folder.id) }, { Text(folder.name, maxLines = 1, overflow = TextOverflow.Ellipsis) })
        }
    }
    if (state.folderFiles.isNotEmpty()) {
        Text(
            if (state.folderFiles.size == 1) stringResource(R.string.share_library_files_one)
            else stringResource(R.string.share_library_files, state.folderFiles.size),
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        state.folderFiles.take(4).forEach { file ->
            Text("• ${file.name}", style = MaterialTheme.typography.bodyMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
    }
    Text(stringResource(R.string.share_library_preset), style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onSurfaceVariant)
    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        MediaPreset.entries.forEach { preset ->
            FilterChip(state.preset == preset, { onPreset(preset) }, { Text(stringResource(preset.labelRes)) })
        }
    }
    Text(stringResource(state.preset.summaryRes), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
    SettingsSwitchRow(
        title = stringResource(if (state.stripGps) R.string.settings_media_strip_gps else R.string.share_keep_location),
        checked = state.stripGps,
        onCheckedChange = onStripGps,
        summary = stringResource(R.string.settings_media_strip_gps_summary),
    )
}

@Composable
private fun ChatDestination(
    state: ShareUiState,
    onAgent: (String) -> Unit,
    onChatSession: (String?) -> Unit,
    onBody: (String) -> Unit,
    onPreset: (MediaPreset) -> Unit,
    onStripGps: (Boolean) -> Unit,
) {
    Text(stringResource(R.string.share_chat_description), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
    if (state.agents.isNotEmpty()) {
        Text(stringResource(R.string.share_chat_agent), style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onSurfaceVariant)
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            state.agents.take(8).forEach { agent ->
                FilterChip(state.chatSessionId == null && state.agentId == agent.id, {
                    onChatSession(null)
                    onAgent(agent.id)
                }, { Text(agent.name) })
            }
        }
    }
    if (state.sessions.isNotEmpty()) {
        Text(stringResource(R.string.share_chat_session), style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onSurfaceVariant)
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            state.sessions.take(8).forEach { chat ->
                FilterChip(state.chatSessionId == chat.id, { onChatSession(chat.id) }, {
                    Text(chat.title.ifBlank { stringResource(R.string.share_untitled_chat) }, maxLines = 1, overflow = TextOverflow.Ellipsis)
                })
            }
        }
    }
    if (state.agents.isEmpty() && state.sessions.isEmpty()) {
        StatusBanner(stringResource(R.string.share_no_chats), kind = StatusKind.Info)
    }
    ReiTextField(state.body, onBody, stringResource(R.string.share_knowledge_body), singleLine = false, minLines = 3, maxLines = 8)
    if (state.hasFiles) {
        Text(stringResource(R.string.share_library_preset), style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onSurfaceVariant)
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            MediaPreset.entries.forEach { preset ->
                FilterChip(state.preset == preset, { onPreset(preset) }, { Text(stringResource(preset.labelRes)) })
            }
        }
        SettingsSwitchRow(
            title = stringResource(if (state.stripGps) R.string.settings_media_strip_gps else R.string.share_keep_location),
            checked = state.stripGps,
            onCheckedChange = onStripGps,
            summary = stringResource(R.string.settings_media_strip_gps_summary),
        )
    }
}
