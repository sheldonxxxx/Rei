package dev.rei.android.feature.knowledge

import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import androidx.lifecycle.viewmodel.compose.viewModel
import dev.rei.android.R
import dev.rei.android.data.KnowledgePageData
import dev.rei.android.data.ChatAgent
import dev.rei.android.data.ReiApi
import dev.rei.android.di.AppContainer
import dev.rei.android.shell.ReiTopBar
import dev.rei.android.ui.components.ConfirmDialog
import dev.rei.android.ui.components.EmptyState
import dev.rei.android.ui.components.ReiIconButton
import dev.rei.android.ui.components.ReiTextField
import dev.rei.android.ui.components.LocalWorkspaceOpener
import dev.rei.android.ui.components.SettingsSwitchRow
import dev.rei.android.ui.components.StatusBanner
import dev.rei.android.ui.components.StatusKind
import dev.rei.android.ui.components.markdown.ReiMarkdown
import dev.rei.android.ui.components.workspace.RemovableChip
import dev.rei.android.ui.icons.ReiIcons
import dev.rei.android.ui.theme.ReiShapes
import dev.rei.android.ui.theme.tabular

/**
 * One Knowledge page: the read view first, an editor behind Edit. [target] is a page id or [NewPageTarget];
 * [onOpenPage] follows a breadcrumb or sub-page link; [onClose] leaves the screen.
 */
@Composable
fun KnowledgePageScreen(
    container: AppContainer,
    api: ReiApi,
    target: String,
    onOpenPage: (String) -> Unit,
    onClose: () -> Unit,
    modifier: Modifier = Modifier,
    onDirtyChanged: (Boolean) -> Unit = {},
    showBack: Boolean = true,
    viewModelKey: String = target,
    anchor: String? = null,
    parentId: String? = null,
    agents: List<ChatAgent> = emptyList(),
    activeAgentId: String? = null,
    onOpenAskedChat: ((String) -> Unit)? = null,
) {
    val vm: KnowledgePageViewModel = viewModel(key = viewModelKey, factory = KnowledgePageViewModel.factory(target, container, parentId))
    val state by vm.state.collectAsStateWithLifecycle()
    val opener = LocalWorkspaceOpener.current
    val resolver = LocalContext.current.contentResolver
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("text/markdown")) { uri ->
        vm.saveDownload(resolver, uri)
    }
    val download = rememberKnowledgeWrite()
    var discard by rememberSaveable { mutableStateOf(false) }
    var menu by remember { mutableStateOf(false) }
    var action by rememberSaveable { mutableStateOf<String?>(null) }

    LaunchedEffect(vm) {
        vm.events.collect { event ->
            when (event) {
                PageEvent.Close -> onClose()
            }
        }
    }
    LaunchedEffect(state.dirty) { onDirtyChanged(state.dirty) }
    DisposableEffect(Unit) { onDispose { onDirtyChanged(false) } }
    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) { vm.refreshRead() }

    fun back() {
        when {
            state.saving || state.convertingSource -> Unit
            state.editing && state.dirty -> discard = true
            state.editing && !state.isNew -> vm.cancelEdit()
            else -> onClose()
        }
    }
    // Only intercept system back when editing; otherwise NavHost drives native Predictive Back.
    BackHandler(enabled = state.editing, onBack = ::back)

    KnowledgePageContent(
        state = state,
        api = api,
        menuOpen = menu,
        onMenu = { menu = it },
        onBack = if (showBack || state.editing) ::back else null,
        onEdit = vm::edit,
        onSave = vm::save,
        onTitle = vm::setTitle,
        onDescription = vm::setDescription,
        onBody = vm::setBody,
        onTagEntry = vm::setTagEntry,
        onCommitTag = vm::commitTag,
        onRemoveTag = vm::removeTag,
        onReload = vm::reloadLatest,
        onKeepMine = vm::keepMineConflict,
        onKeepServer = vm::keepServerConflict,
        onSaveCopy = vm::saveConflictCopy,
        onConflictKeepMine = vm::keepMineAfterConflict,
        onConflictSaveCopy = vm::saveCopyAfterConflict,
        onRetry = vm::retry,
        onOpenPage = onOpenPage,
        onFavorite = vm::togglePinned,
        onTrash = { action = "trash" },
        onRestore = vm::restore,
        modifier = modifier,
        anchor = anchor,
        onLocked = vm::setLocked,
        onSubpage = { state.pageId?.let { opener?.newPage(it) } },
        onMove = { action = "move" },
        onHistory = { action = "history" },
        onDownload = { state.pageId?.let { id -> download.run { picker.launch(vm.prepareDownload(id)) } } },
        onEditSource = vm::editSource,
        onEditForm = vm::editForm,
        onSource = vm::setSource,
        onPreview = { action = "preview" },
        downloadError = download.error?.asString(),
        downloading = download.busy,
        isSubpage = parentId != null,
        onAsk = onOpenAskedChat?.let { { action = "ask" } },
    )
    val page = state.page
    when (action) {
        "ask" -> if (page != null && onOpenAskedChat != null) AskKnowledgeSheet(
            api, page, agents, activeAgentId, vm,
            onOpened = { id -> action = null; onOpenAskedChat(id) }, onClose = { action = null },
        )
        "move" -> if (page != null) MoveKnowledgePage(api, page, { vm.movePage(page.id, it) }, { action = null })
        "history" -> if (page != null) KnowledgeHistory(
            api, page, { revision, base -> vm.restoreRevision(page.id, revision, base) }, { action = null },
        )
        "preview" -> PreviewKnowledgeDraft(api, state.draft, state.source) { action = null }
        "trash" -> if (page != null) ConfirmDialog(
            title = stringResource(R.string.knowledge_page_move_to_trash),
            text = stringResource(R.string.knowledge_trash_page_scope, page.title),
            confirmLabel = stringResource(R.string.knowledge_page_move_to_trash),
            onConfirm = { action = null; vm.trash() },
            onDismiss = { action = null },
            destructive = true,
        )
    }
    if (discard) {
        ConfirmDialog(
            title = stringResource(R.string.knowledge_page_discard_title),
            text = stringResource(R.string.knowledge_page_discard_body),
            confirmLabel = stringResource(R.string.knowledge_page_discard_action),
            destructive = true,
            onConfirm = { discard = false; if (state.isNew) onClose() else vm.cancelEdit() },
            onDismiss = { discard = false },
        )
    }
}

/** Stateless page view and editor, for previews and tests. */
@Composable
fun KnowledgePageContent(
    state: PageUiState,
    api: ReiApi?,
    menuOpen: Boolean,
    onMenu: (Boolean) -> Unit,
    onBack: (() -> Unit)?,
    onEdit: () -> Unit,
    onSave: () -> Unit,
    onTitle: (String) -> Unit,
    onDescription: (String) -> Unit,
    onBody: (String) -> Unit,
    onTagEntry: (String) -> Unit,
    onCommitTag: () -> Unit,
    onRemoveTag: (String) -> Unit,
    onReload: () -> Unit,
    onKeepMine: () -> Unit = {},
    onKeepServer: () -> Unit = {},
    onSaveCopy: () -> Unit = {},
    onConflictKeepMine: () -> Unit = {},
    onConflictSaveCopy: () -> Unit = {},
    onRetry: () -> Unit,
    onOpenPage: (String) -> Unit,
    onFavorite: () -> Unit,
    onTrash: () -> Unit,
    onRestore: () -> Unit,
    modifier: Modifier = Modifier,
    anchor: String? = null,
    onLocked: ((Boolean) -> Unit)? = null,
    onSubpage: (() -> Unit)? = null,
    onMove: (() -> Unit)? = null,
    onHistory: (() -> Unit)? = null,
    onDownload: (() -> Unit)? = null,
    onEditSource: (() -> Unit)? = null,
    onEditForm: (() -> Unit)? = null,
    onSource: (String) -> Unit = {},
    onPreview: (() -> Unit)? = null,
    downloadError: String? = null,
    downloading: Boolean = false,
    isSubpage: Boolean = false,
    onAsk: (() -> Unit)? = null,
) {
    val page = state.page
    Column(modifier.fillMaxSize()) {
        if (state.editing) {
            ReiTopBar(
                title = stringResource(when {
                    !state.isNew -> R.string.knowledge_page_edit_title
                    isSubpage -> R.string.knowledge_add_subpage
                    else -> R.string.knowledge_new_page
                }),
                onBack = onBack,
                actions = {
                    Button(onSave, enabled = state.canSave, modifier = Modifier.padding(end = 8.dp)) {
                        Text(stringResource(if (state.saving) R.string.knowledge_page_saving else R.string.common_save))
                    }
                },
            )
        } else {
            ReiTopBar(
                title = "",
                onBack = onBack,
                actions = {
                    TextButton(onEdit, enabled = page != null && !page.trashed && !state.updatingPage) {
                        Text(stringResource(R.string.knowledge_page_edit))
                    }
                    ReiIconButton(ReiIcons.MoreVertical, stringResource(R.string.knowledge_page_more_options), { onMenu(true) }, enabled = page != null)
                    DropdownMenu(expanded = menuOpen, onDismissRequest = { onMenu(false) }) {
                        if (page != null) {
                            if (!page.trashed && onSubpage != null) DropdownMenuItem(
                                text = { Text(stringResource(R.string.knowledge_add_subpage)) }, leadingIcon = { Icon(ReiIcons.Plus, null) },
                                onClick = { onMenu(false); onSubpage() },
                            )
                            if (!page.trashed && !page.inbox && onMove != null) DropdownMenuItem(
                                text = { Text(stringResource(R.string.knowledge_move_to)) }, leadingIcon = { Icon(ReiIcons.Folder, null) },
                                onClick = { onMenu(false); onMove() },
                            )
                            if (onHistory != null) DropdownMenuItem(
                                text = { Text(stringResource(R.string.knowledge_history)) }, leadingIcon = { Icon(ReiIcons.History, null) },
                                onClick = { onMenu(false); onHistory() },
                            )
                            if (onDownload != null) DropdownMenuItem(
                                text = { Text(stringResource(R.string.knowledge_download_markdown)) }, leadingIcon = { Icon(ReiIcons.Download, null) },
                                enabled = !downloading, onClick = { onMenu(false); onDownload() },
                            )
                            if (!page.trashed) {
                                DropdownMenuItem(
                                    text = { Text(stringResource(if (page.pinned) R.string.knowledge_page_favorite_remove else R.string.knowledge_page_favorite_add)) },
                                    leadingIcon = { Icon(ReiIcons.Star, null) },
                                    onClick = { onMenu(false); onFavorite() },
                                )
                            }
                            if (page.trashed) {
                                DropdownMenuItem(text = { Text(stringResource(R.string.knowledge_restore)) }, leadingIcon = { Icon(ReiIcons.Undo, null) }, onClick = { onMenu(false); onRestore() })
                            } else if (!page.inbox) {
                                DropdownMenuItem(
                                    text = { Text(stringResource(R.string.knowledge_page_move_to_trash), color = MaterialTheme.colorScheme.error) },
                                    leadingIcon = { Icon(ReiIcons.Trash, null, tint = MaterialTheme.colorScheme.error) },
                                    onClick = { onMenu(false); onTrash() },
                                )
                            }
                        }
                    }
                },
            )
        }
        if (downloading) androidx.compose.material3.LinearProgressIndicator(Modifier.fillMaxWidth())
        if (downloadError != null) StatusBanner(
            downloadError, Modifier.padding(horizontal = 16.dp), kind = StatusKind.Error,
            actionLabel = onDownload?.let { stringResource(R.string.common_try_again) }, onAction = onDownload,
        )
        state.syncConflict?.let {
            Column(Modifier.padding(horizontal = 16.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                StatusBanner(stringResource(R.string.sync_conflict_knowledge), kind = StatusKind.Attention)
                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    TextButton(onKeepMine) { Text(stringResource(R.string.sync_keep_mine)) }
                    TextButton(onKeepServer) { Text(stringResource(R.string.sync_keep_server)) }
                    TextButton(onSaveCopy) { Text(stringResource(R.string.sync_save_copy)) }
                }
            }
        }
        if (state.queuedOffline) {
            StatusBanner(
                stringResource(R.string.knowledge_saved_offline),
                Modifier.padding(horizontal = 16.dp),
                kind = StatusKind.Info,
            )
        }
        when {
            state.loading -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { CircularProgressIndicator(Modifier.size(28.dp), strokeWidth = 3.dp) }
            state.error != null -> EmptyState(ReiIcons.Alert, stringResource(R.string.knowledge_page_open_failed_title), body = state.error.asString()) {
                OutlinedButton(onRetry) { Text(stringResource(R.string.common_try_again)) }
            }
            state.editing -> PageEditor(
                state, onTitle, onDescription, onBody, onTagEntry, onCommitTag, onRemoveTag, onReload,
                onEditSource, onEditForm, onSource, onPreview,
                onConflictKeepMine, onConflictSaveCopy,
            )
            page != null -> PageReader(page, api, onOpenPage, onRestore, anchor, onLocked, state.updatingPage, onAsk)
        }
    }
}

@Composable
private fun PageReader(
    page: KnowledgePageData, api: ReiApi?, onOpenPage: (String) -> Unit, onRestore: () -> Unit,
    anchor: String?, onLocked: ((Boolean) -> Unit)?, updating: Boolean,
    onAsk: (() -> Unit)?,
) {
    val colors = MaterialTheme.colorScheme
    val context = LocalContext.current
    val updated = remember(page.updatedAt) { relative(context, page.updatedAt) }
    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.TopCenter) {
        Column(
            Modifier.widthIn(max = 760.dp).fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal = 20.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
        if (page.trashed) StatusBanner(stringResource(R.string.knowledge_page_in_trash), actionLabel = stringResource(R.string.knowledge_restore), onAction = onRestore)
        if (page.ancestors.isNotEmpty()) {
            FlowRow(horizontalArrangement = Arrangement.spacedBy(4.dp), itemVerticalAlignment = Alignment.CenterVertically) {
                page.ancestors.forEachIndexed { index, ancestor ->
                    Box(
                        Modifier.heightIn(min = 48.dp).clickable(role = Role.Button) { onOpenPage(ancestor.id) }.padding(horizontal = 2.dp),
                        contentAlignment = Alignment.CenterStart,
                    ) {
                        Text(
                            ancestor.title,
                            style = MaterialTheme.typography.labelMedium,
                            color = colors.primary,
                        )
                    }
                    if (index != page.ancestors.lastIndex) Text("/", style = MaterialTheme.typography.labelMedium, color = colors.onSurfaceVariant)
                }
            }
        }
        Text(page.title, Modifier.semantics { heading() }, style = MaterialTheme.typography.headlineMedium)
        if (onAsk != null && !page.trashed) OutlinedButton(onAsk) {
            Text(stringResource(R.string.knowledge_ask))
        }
        if (page.description.isNotBlank()) Text(page.description, style = MaterialTheme.typography.bodyLarge, color = colors.onSurfaceVariant)
        if (page.tags.isNotEmpty()) {
            FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                page.tags.forEach { tag ->
                    Surface(shape = ReiShapes.Pill, color = colors.surfaceContainerHigh) {
                        Text("#$tag", Modifier.padding(horizontal = 10.dp, vertical = 4.dp), style = MaterialTheme.typography.labelMedium)
                    }
                }
            }
        }
        Text(
            buildString {
                if (page.updatedBy.isNotBlank()) append(stringResource(R.string.knowledge_page_updated_by, page.updatedBy))
                append(updated)
                append(stringResource(R.string.knowledge_page_revision, page.revision))
            },
            style = MaterialTheme.typography.labelSmall.tabular(),
            color = colors.onSurfaceVariant,
        )
        if (!page.trashed && onLocked != null) SettingsSwitchRow(
            title = stringResource(R.string.knowledge_lock_for_agents),
            checked = page.locked,
            onCheckedChange = onLocked,
            summary = stringResource(R.string.knowledge_lock_explanation),
            enabled = !updating,
        )
        HorizontalDivider(color = colors.outlineVariant)
        if (page.body.isBlank()) Text(stringResource(R.string.knowledge_page_empty_body), color = colors.onSurfaceVariant, style = MaterialTheme.typography.bodyMedium)
        else if (api != null) ReiMarkdown(page.body, api, sectionAnchor = anchor)
        if (page.children.isNotEmpty()) {
            HorizontalDivider(color = colors.outlineVariant)
            Text(stringResource(R.string.knowledge_page_subpages), style = MaterialTheme.typography.titleSmall, color = colors.onSurfaceVariant)
            page.children.forEach { child ->
                Row(
                    Modifier.fillMaxWidth().heightIn(min = 48.dp).clickable(role = Role.Button) { onOpenPage(child.id) },
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Icon(ReiIcons.Page, null, Modifier.size(20.dp), tint = colors.onSurfaceVariant)
                    Text(child.title, style = MaterialTheme.typography.bodyLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
        }
        Box(Modifier.size(24.dp))
    }
    }
}

@Composable
private fun PageEditor(
    state: PageUiState,
    onTitle: (String) -> Unit,
    onDescription: (String) -> Unit,
    onBody: (String) -> Unit,
    onTagEntry: (String) -> Unit,
    onCommitTag: () -> Unit,
    onRemoveTag: (String) -> Unit,
    onReload: () -> Unit,
    onEditSource: (() -> Unit)?,
    onEditForm: (() -> Unit)?,
    onSource: (String) -> Unit,
    onPreview: (() -> Unit)?,
    onConflictKeepMine: () -> Unit,
    onConflictSaveCopy: () -> Unit,
) {
    val draft = state.draft
    val scroll = rememberScrollState()
    LaunchedEffect(state.saveError) { if (state.saveError != null) scroll.scrollTo(0) }
    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.TopCenter) {
        Column(
            Modifier.widthIn(max = 760.dp).fillMaxSize().verticalScroll(scroll).padding(horizontal = 20.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
        state.saveError?.asString()?.let { message ->
            if (state.conflict) {
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    StatusBanner(stringResource(R.string.knowledge_page_conflict_msg, message), kind = StatusKind.Error)
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        TextButton(onConflictKeepMine) { Text(stringResource(R.string.sync_keep_mine)) }
                        TextButton(onReload) { Text(stringResource(R.string.sync_keep_server)) }
                        TextButton(onConflictSaveCopy) { Text(stringResource(R.string.sync_save_copy)) }
                    }
                }
            } else {
                StatusBanner(message, kind = StatusKind.Error)
            }
        }
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            if (state.source == null && onEditSource != null) TextButton(onEditSource, enabled = !state.saving) {
                Text(stringResource(R.string.knowledge_edit_source))
            }
            if (state.source != null && onEditForm != null) TextButton(onEditForm, enabled = !state.saving && !state.convertingSource) {
                Text(stringResource(R.string.knowledge_edit_form))
            }
            if (onPreview != null) TextButton(onPreview, enabled = !state.saving && !state.convertingSource) {
                Text(stringResource(R.string.knowledge_preview))
            }
        }
        val source = state.source
        if (source != null) {
            ReiTextField(
                source, onSource, stringResource(R.string.knowledge_markdown_source),
                singleLine = false, minLines = 12, enabled = !state.saving && !state.convertingSource,
                supportingText = stringResource(R.string.knowledge_markdown_source_help),
            )
            return@Column
        }
        ReiTextField(
            draft.title,
            onTitle,
            stringResource(R.string.knowledge_page_field_title),
            enabled = !state.saving,
            error = if (draft.title.isBlank() && state.dirty) stringResource(R.string.knowledge_page_title_required) else null,
            keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences, imeAction = ImeAction.Next),
        )
        ReiTextField(
            draft.description,
            onDescription,
            stringResource(R.string.knowledge_page_field_description),
            enabled = !state.saving,
            singleLine = false,
            minLines = 2,
            maxLines = 4,
            supportingText = stringResource(R.string.knowledge_page_description_hint),
            keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
        )
        ReiTextField(
            draft.body,
            onBody,
            stringResource(R.string.knowledge_page_field_body),
            enabled = !state.saving,
            singleLine = false,
            minLines = 10,
            supportingText = stringResource(R.string.knowledge_page_body_hint),
            keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
        )
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(stringResource(R.string.knowledge_tags), style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onSurfaceVariant)
            if (draft.tags.isNotEmpty()) {
                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    draft.tags.forEach { tag ->
                        RemovableChip(
                            label = "#$tag",
                            onRemove = { onRemoveTag(tag) },
                            removeContentDescription = stringResource(R.string.common_remove_tag, tag),
                        )
                    }
                }
            }
            ReiTextField(
                state.tagEntry,
                onTagEntry,
                stringResource(R.string.knowledge_page_add_tag),
                error = state.tagError?.asString(),
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
                keyboardActions = KeyboardActions(onDone = { onCommitTag() }),
                trailingContent = { TextButton(onCommitTag, enabled = state.tagEntry.isNotBlank()) { Text(stringResource(R.string.knowledge_page_add)) } },
            )
        }
        Box(Modifier.size(24.dp))
    }
    }
}
