package dev.rei.android.feature.spaces

import android.text.format.DateUtils
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import dev.rei.android.R
import dev.rei.android.data.SpaceStatus
import dev.rei.android.data.SpaceSummary
import dev.rei.android.data.SpaceViewKind
import dev.rei.android.di.AppContainer
import dev.rei.android.shell.Destination
import dev.rei.android.shell.DrawerMode
import dev.rei.android.shell.LocalShell
import dev.rei.android.shell.ReiTopBar
import dev.rei.android.shell.ShellController
import dev.rei.android.ui.components.ConfirmDialog
import dev.rei.android.ui.components.EmptyState
import dev.rei.android.ui.components.PillField
import dev.rei.android.ui.components.ReiPreviews
import dev.rei.android.ui.components.ReiScreenPreviewSurface
import dev.rei.android.ui.components.StatusBanner
import dev.rei.android.ui.components.StatusKind
import dev.rei.android.ui.icons.ReiIcons
import dev.rei.android.ui.theme.ReiShapes
import dev.rei.android.ui.theme.ReiTheme
import dev.rei.android.ui.theme.tabular

/**
 * The Spaces destination. [onOpenSpace] opens a Space: on phones/medium windows it pushes the detail route; on
 * expanded windows the shell shows it in the detail pane.
 */
@Composable
fun SpacesScreen(
    container: AppContainer,
    onOpenSpace: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val vm: SpacesViewModel = viewModel(factory = SpacesViewModel.factory(container))
    val state by vm.state.collectAsStateWithLifecycle()
    val newSpace by vm.newSpace.collectAsStateWithLifecycle()
    val openSpace by rememberUpdatedState(onOpenSpace)
    LaunchedEffect(vm) {
        vm.created.collect { space -> openSpace(space.id) }
    }
    SpacesContent(
        state = state,
        onShelf = vm::setShelf,
        onQuery = vm::setQuery,
        onSelectTag = vm::selectTag,
        onClearFilters = vm::clearFilters,
        onOpenSpace = onOpenSpace,
        onRefresh = vm::refresh,
        onRetry = vm::retry,
        onDismissActionError = vm::dismissActionError,
        onRestore = vm::restoreFromTrash,
        onPurge = vm::purgeFromTrash,
        onNewSpace = vm::openNewSpace,
        modifier = modifier,
    )
    if (newSpace.visible) {
        NewSpaceSheet(
            state = newSpace,
            onDismiss = vm::closeNewSpace,
            onTitle = vm::setNewTitle,
            onDescription = vm::setNewDescription,
            onTags = vm::setNewTagsInput,
            onSelectAgent = vm::selectPairedAgent,
            onSelectStarter = vm::selectStarter,
            onRetryBlueprints = vm::retryBlueprints,
            onCreate = vm::createSpace,
        )
    }
}

/** Stateless Spaces index: previews and UI tests drive it with a [SpacesUiState]. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SpacesContent(
    state: SpacesUiState,
    onShelf: (SpaceShelf) -> Unit,
    onQuery: (String) -> Unit,
    onSelectTag: (String?) -> Unit,
    onClearFilters: () -> Unit,
    onOpenSpace: (String) -> Unit,
    onRefresh: () -> Unit,
    onRetry: () -> Unit,
    onDismissActionError: () -> Unit,
    onRestore: (String) -> Unit,
    onPurge: (String) -> Unit,
    onNewSpace: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val listState = rememberLazyListState()
    val scrolled by remember { derivedStateOf { listState.firstVisibleItemIndex > 0 || listState.firstVisibleItemScrollOffset > 0 } }
    var purgeTarget by remember { mutableStateOf<SpaceSummary?>(null) }
    LaunchedEffect(state.shelf, state.selectedTag) { listState.scrollToItem(0) }

    Column(modifier.fillMaxSize()) {
        ReiTopBar("", scrolledTitle = stringResource(R.string.spaces_index_title), scrolled = scrolled)
        PullToRefreshBox(isRefreshing = state.loading && state.loaded, onRefresh = onRefresh, modifier = Modifier.weight(1f)) {
            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.TopCenter) {
                LazyColumn(
                    state = listState,
                    modifier = Modifier.widthIn(max = 760.dp).fillMaxSize(),
                    contentPadding = PaddingValues(start = 16.dp, end = 16.dp, bottom = 96.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    item(key = "header", contentType = "header") {
                        SpacesHeader(
                            state = state,
                            onShelf = onShelf,
                            onQuery = onQuery,
                            onSelectTag = onSelectTag,
                            onClearFilters = onClearFilters,
                            onNewSpace = onNewSpace,
                        )
                    }
                    state.actionError?.let { message ->
                        item(key = "action-error", contentType = "banner") {
                            StatusBanner(
                                message.asString(),
                                kind = StatusKind.Error,
                                actionLabel = stringResource(R.string.common_dismiss),
                                onAction = onDismissActionError,
                            )
                        }
                    }
                    state.error?.takeIf { state.loaded }?.let { message ->
                        item(key = "error-banner", contentType = "banner") {
                            StatusBanner(
                                message.asString(),
                                kind = StatusKind.Error,
                                actionLabel = stringResource(R.string.common_try_again),
                                onAction = onRetry,
                            )
                        }
                    }
                    val rows = state.visibleSpaces
                    when {
                        !state.loaded && state.error != null -> item(key = "error", contentType = "error") {
                            EmptyState(
                                ReiIcons.Alert,
                                stringResource(R.string.spaces_index_load_failed),
                                body = state.error.asString(),
                            ) {
                                OutlinedButton(onClick = onRetry, modifier = Modifier.heightIn(min = 48.dp)) {
                                    Text(stringResource(R.string.common_try_again))
                                }
                            }
                        }
                        !state.loaded -> item(key = "loading", contentType = "loading") { LoadingSpaces() }
                        rows.isEmpty() -> item(key = "empty", contentType = "empty") {
                            SpacesEmpty(state = state, onClearFilters = onClearFilters, onNewSpace = onNewSpace)
                        }
                        else -> items(rows, key = { "space-${it.id}" }, contentType = { "space" }) { space ->
                            if (state.shelf == SpaceShelf.Trash) {
                                TrashSpaceCard(
                                    space = space,
                                    restoring = space.id in state.restoringIds,
                                    purging = space.id in state.purgingIds,
                                    onRestore = { onRestore(space.id) },
                                    onPurge = { purgeTarget = space },
                                )
                            } else {
                                SpaceCard(space = space, onOpen = { onOpenSpace(space.id) })
                            }
                        }
                    }
                }
            }
        }
    }
    purgeTarget?.let { target ->
        ConfirmDialog(
            title = stringResource(R.string.spaces_index_purge_title, target.title),
            text = stringResource(R.string.spaces_index_purge_body),
            confirmLabel = stringResource(R.string.spaces_index_purge_confirm),
            onConfirm = {
                purgeTarget = null
                onPurge(target.id)
            },
            onDismiss = { purgeTarget = null },
            destructive = true,
        )
    }
}

@Composable
private fun SpacesHeader(
    state: SpacesUiState,
    onShelf: (SpaceShelf) -> Unit,
    onQuery: (String) -> Unit,
    onSelectTag: (String?) -> Unit,
    onClearFilters: () -> Unit,
    onNewSpace: () -> Unit,
) {
    val largeFont = LocalDensity.current.fontScale > 1.3f
    var tagMenu by remember { mutableStateOf(false) }
    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Row(
            Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                stringResource(R.string.spaces_index_title),
                Modifier.weight(1f).semantics { heading() },
                style = MaterialTheme.typography.headlineMedium,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
            FilledTonalButton(
                onClick = onNewSpace,
                modifier = Modifier.heightIn(min = 48.dp),
                shape = ReiShapes.Pill,
                contentPadding = PaddingValues(horizontal = 14.dp, vertical = 8.dp),
            ) {
                if (!largeFont) {
                    Icon(ReiIcons.Plus, contentDescription = null, modifier = Modifier.size(18.dp))
                }
                Text(
                    stringResource(R.string.spaces_index_new_space),
                    Modifier.padding(start = if (largeFont) 0.dp else 6.dp),
                    maxLines = 1,
                )
            }
        }
        SpaceShelves(state.shelf, state.trashedCount, onShelf)
        if (state.shelf != SpaceShelf.Trash) {
            val keyboard = LocalSoftwareKeyboardController.current
            PillField(
                value = state.query,
                onValueChange = onQuery,
                placeholder = stringResource(R.string.spaces_index_search),
                description = stringResource(R.string.spaces_index_search),
                leadingIcon = ReiIcons.Search,
                keyboardActions = KeyboardActions(onSearch = { keyboard?.hide() }),
            )
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Box {
                    val tagLabel = state.selectedTag?.let { stringResource(R.string.spaces_index_tag_label, it) }
                        ?: stringResource(R.string.spaces_index_tag_filter)
                    FilterChip(
                        selected = state.selectedTag != null,
                        onClick = { tagMenu = true },
                        label = { Text(tagLabel, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                        trailingIcon = { Icon(ReiIcons.Chevron, contentDescription = null, modifier = Modifier.size(18.dp)) },
                        modifier = Modifier.heightIn(min = 48.dp),
                    )
                    DropdownMenu(expanded = tagMenu, onDismissRequest = { tagMenu = false }) {
                        DropdownMenuItem(
                            text = { Text(stringResource(R.string.spaces_index_all_tags)) },
                            leadingIcon = {
                                if (state.selectedTag == null) {
                                    Icon(ReiIcons.Check, contentDescription = null, modifier = Modifier.size(18.dp))
                                }
                            },
                            onClick = {
                                tagMenu = false
                                onSelectTag(null)
                            },
                        )
                        state.tags.forEach { tag ->
                            DropdownMenuItem(
                                text = { Text(stringResource(R.string.spaces_index_tag_label, tag)) },
                                leadingIcon = {
                                    if (state.selectedTag == tag) {
                                        Icon(ReiIcons.Check, contentDescription = null, modifier = Modifier.size(18.dp))
                                    }
                                },
                                onClick = {
                                    tagMenu = false
                                    onSelectTag(tag)
                                },
                            )
                        }
                    }
                }
                if (state.filtering) {
                    TextButton(onClick = onClearFilters, modifier = Modifier.heightIn(min = 48.dp)) {
                        Text(stringResource(R.string.spaces_index_clear_filters))
                    }
                }
            }
        }
    }
}

@Composable
private fun SpaceShelves(selected: SpaceShelf, trashedCount: Int, onShelf: (SpaceShelf) -> Unit) {
    val largeFont = LocalDensity.current.fontScale > 1.3f
    SingleChoiceSegmentedButtonRow(Modifier.fillMaxWidth().height(IntrinsicSize.Min)) {
        SpaceShelf.entries.forEachIndexed { index, shelf ->
            val label = if (shelf == SpaceShelf.Trash && trashedCount > 0) {
                stringResource(R.string.spaces_index_shelf_trash_count, trashedCount)
            } else {
                stringResource(shelf.labelRes)
            }
            SegmentedButton(
                selected = selected == shelf,
                onClick = { onShelf(shelf) },
                shape = SegmentedButtonDefaults.itemShape(index, SpaceShelf.entries.size),
                modifier = Modifier.fillMaxHeight(),
                icon = { if (!largeFont) SegmentedButtonDefaults.Icon(selected == shelf) },
                label = {
                    Text(
                        label,
                        maxLines = if (largeFont) 3 else 1,
                        overflow = TextOverflow.Ellipsis,
                        textAlign = TextAlign.Center,
                    )
                },
            )
        }
    }
}

@Composable
private fun LoadingSpaces() {
    Column(
        Modifier.fillMaxWidth().padding(48.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        CircularProgressIndicator(Modifier.size(28.dp), strokeWidth = 3.dp)
        Text(
            stringResource(R.string.spaces_index_loading),
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

@Composable
private fun SpacesEmpty(state: SpacesUiState, onClearFilters: () -> Unit, onNewSpace: () -> Unit) {
    when {
        state.shelf == SpaceShelf.Trash -> EmptyState(
            ReiIcons.Trash,
            stringResource(R.string.spaces_index_trash_empty_title),
            body = stringResource(R.string.spaces_index_trash_empty_body),
        )
        state.filtering -> EmptyState(
            ReiIcons.Search,
            stringResource(R.string.spaces_index_no_match_title),
            body = stringResource(R.string.spaces_index_no_match_body),
        ) {
            OutlinedButton(onClick = onClearFilters, modifier = Modifier.heightIn(min = 48.dp)) {
                Text(stringResource(R.string.spaces_index_clear_filters))
            }
        }
        state.shelf == SpaceShelf.Archived -> EmptyState(
            ReiIcons.Archive,
            stringResource(R.string.spaces_index_archived_empty_title),
            body = stringResource(R.string.spaces_index_archived_empty_body),
        )
        else -> EmptyState(
            ReiIcons.Spaces,
            stringResource(R.string.spaces_index_empty_title),
            body = stringResource(R.string.spaces_index_empty_body),
        ) {
            FilledTonalButton(
                onClick = onNewSpace,
                modifier = Modifier.heightIn(min = 48.dp),
                shape = ReiShapes.Pill,
            ) {
                Text(stringResource(R.string.spaces_index_empty_cta))
            }
        }
    }
}

@Composable
private fun SpaceCard(space: SpaceSummary, onOpen: () -> Unit, modifier: Modifier = Modifier) {
    val colors = MaterialTheme.colorScheme
    val updated = relativeAge(space.updatedAt)
    val stateParts = buildList {
        if (space.hasUnreadChanges) add(stringResource(R.string.spaces_index_card_updated))
        if (space.viewKind == SpaceViewKind.Canvas) add(stringResource(R.string.spaces_index_card_canvas))
        if (space.pinned && !space.pinScheduleJson.isNullOrBlank()) add(stringResource(R.string.spaces_index_card_scheduled))
        if (space.status == SpaceStatus.Archived) add(stringResource(R.string.spaces_index_card_archived))
        if (space.taint.isNotEmpty()) add(stringResource(R.string.spaces_index_card_outside))
    }
    val description = stateParts.joinToString(", ")
    Surface(
        modifier = modifier.fillMaxWidth(),
        shape = ReiShapes.Card,
        color = ReiTheme.colors.card,
        border = BorderStroke(1.dp, colors.outlineVariant),
    ) {
        Column(
            Modifier
                .fillMaxWidth()
                .clickable(role = Role.Button, onClick = onOpen)
                .semantics(mergeDescendants = true) {
                    if (description.isNotEmpty()) stateDescription = description
                }
                .padding(horizontal = 14.dp, vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(
                    if (space.viewKind == SpaceViewKind.Canvas) ReiIcons.Code else ReiIcons.Spaces,
                    contentDescription = null,
                    modifier = Modifier.size(20.dp),
                    tint = colors.onSurfaceVariant,
                )
                Text(
                    space.title,
                    Modifier.weight(1f),
                    style = MaterialTheme.typography.titleMedium,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
                if (space.hasUnreadChanges) {
                    Box(Modifier.size(8.dp).background(colors.primary, CircleShape))
                }
            }
            SpaceBadges(space)
            if (space.description.isNotBlank()) {
                Text(
                    space.description,
                    style = MaterialTheme.typography.bodyMedium,
                    color = colors.onSurfaceVariant,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            if (space.tags.isNotEmpty()) SpaceTags(space.tags)
            Row(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    stringResource(R.string.spaces_index_card_revision, space.revision),
                    style = MaterialTheme.typography.labelSmall.tabular(),
                    color = colors.onSurfaceVariant,
                )
                Text(
                    stringResource(R.string.spaces_index_card_updated_relative, updated),
                    style = MaterialTheme.typography.labelSmall.tabular(),
                    color = colors.onSurfaceVariant,
                )
            }
        }
    }
}

@Composable
private fun TrashSpaceCard(
    space: SpaceSummary,
    restoring: Boolean,
    purging: Boolean,
    onRestore: () -> Unit,
    onPurge: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = MaterialTheme.colorScheme
    val trashedAt = space.trashedAt
    val timeText = if (trashedAt != null) {
        stringResource(R.string.spaces_index_card_trashed_relative, relativeAge(trashedAt))
    } else {
        stringResource(R.string.spaces_index_card_updated_relative, relativeAge(space.updatedAt))
    }
    val restoreCd = stringResource(R.string.spaces_index_restore_cd, space.title)
    val purgeCd = stringResource(R.string.spaces_index_purge_cd, space.title)
    Surface(
        modifier = modifier.fillMaxWidth(),
        shape = ReiShapes.Card,
        color = ReiTheme.colors.card,
        border = BorderStroke(1.dp, colors.outlineVariant),
    ) {
        Column(
            Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(
                    if (space.viewKind == SpaceViewKind.Canvas) ReiIcons.Code else ReiIcons.Spaces,
                    contentDescription = null,
                    modifier = Modifier.size(20.dp),
                    tint = colors.onSurfaceVariant,
                )
                Text(
                    space.title,
                    Modifier.weight(1f),
                    style = MaterialTheme.typography.titleMedium,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            SpaceBadges(space)
            if (space.description.isNotBlank()) {
                Text(
                    space.description,
                    style = MaterialTheme.typography.bodyMedium,
                    color = colors.onSurfaceVariant,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            if (space.tags.isNotEmpty()) SpaceTags(space.tags)
            Text(
                timeText,
                style = MaterialTheme.typography.labelSmall.tabular(),
                color = colors.onSurfaceVariant,
            )
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                OutlinedButton(
                    onClick = onRestore,
                    modifier = Modifier.heightIn(min = 48.dp).semantics { contentDescription = restoreCd },
                    enabled = !restoring && !purging,
                    shape = ReiShapes.Pill,
                ) {
                    Text(stringResource(if (restoring) R.string.spaces_index_restoring else R.string.spaces_index_restore))
                }
                TextButton(
                    onClick = onPurge,
                    modifier = Modifier.heightIn(min = 48.dp).semantics { contentDescription = purgeCd },
                    enabled = !restoring && !purging,
                    colors = ButtonDefaults.textButtonColors(contentColor = colors.error),
                ) {
                    Text(stringResource(if (purging) R.string.spaces_index_purging else R.string.spaces_index_purge))
                }
            }
        }
    }
}

@Composable
private fun SpaceBadges(space: SpaceSummary) {
    val badges = buildList {
        if (space.viewKind == SpaceViewKind.Canvas) add(stringResource(R.string.spaces_index_card_canvas) to false)
        if (space.pinned && !space.pinScheduleJson.isNullOrBlank()) add(stringResource(R.string.spaces_index_card_scheduled) to false)
        if (space.status == SpaceStatus.Archived) add(stringResource(R.string.spaces_index_card_archived) to false)
        if (space.taint.isNotEmpty()) add(stringResource(R.string.spaces_index_card_outside) to true)
    }
    if (badges.isEmpty()) return
    FlowRow(
        horizontalArrangement = Arrangement.spacedBy(6.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        badges.forEach { (label, attention) -> SpaceBadge(label, attention = attention) }
    }
}

/** A small pill label used for Space metadata badges and starter labels. Text always carries the meaning. */
@Composable
internal fun SpaceBadge(text: String, modifier: Modifier = Modifier, attention: Boolean = false) {
    Surface(
        modifier = modifier,
        shape = ReiShapes.Pill,
        color = if (attention) MaterialTheme.colorScheme.tertiaryContainer else MaterialTheme.colorScheme.surfaceContainerHigh,
        contentColor = if (attention) MaterialTheme.colorScheme.onTertiaryContainer else MaterialTheme.colorScheme.onSurfaceVariant,
        border = if (attention) BorderStroke(1.dp, ReiTheme.colors.attentionBorder) else null,
    ) {
        Text(
            text,
            Modifier.padding(horizontal = 8.dp, vertical = 2.dp),
            style = MaterialTheme.typography.labelSmall,
            maxLines = 1,
        )
    }
}

@Composable
private fun SpaceTags(tags: List<String>) {
    FlowRow(
        horizontalArrangement = Arrangement.spacedBy(6.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        tags.take(3).forEach { tag ->
            Surface(shape = ReiShapes.Pill, color = MaterialTheme.colorScheme.surfaceContainerHigh) {
                Text(
                    stringResource(R.string.spaces_index_tag_label, tag),
                    Modifier.padding(horizontal = 8.dp, vertical = 2.dp),
                    style = MaterialTheme.typography.labelSmall,
                    maxLines = 1,
                )
            }
        }
    }
}

/** "5 min. ago" style age; a clock a little ahead of this device never reads as "In 0 min.". */
private fun relativeAge(millis: Long): String {
    val now = System.currentTimeMillis()
    return DateUtils.getRelativeTimeSpanString(
        minOf(millis, now),
        now,
        DateUtils.MINUTE_IN_MILLIS,
        DateUtils.FORMAT_ABBREV_RELATIVE,
    ).toString()
}

private fun previewSpace(
    id: String,
    title: String,
    description: String = "",
    tags: List<String> = emptyList(),
    viewKind: SpaceViewKind = SpaceViewKind.A2ui,
    status: SpaceStatus = SpaceStatus.Active,
    pinned: Boolean = false,
    pinScheduleJson: String? = null,
    hasUnreadChanges: Boolean = false,
    taint: List<String> = emptyList(),
    updatedAt: Long = 1_700_000_000_000L,
    trashedAt: Long? = null,
) = SpaceSummary(
    id = id,
    title = title,
    description = description,
    tags = tags,
    status = status,
    pinned = pinned,
    pinScheduleJson = pinScheduleJson,
    viewKind = viewKind,
    canvasAllowCdn = false,
    canvasCdnHosts = emptyList(),
    revision = 3,
    lastViewedRevision = 2,
    hasUnreadChanges = hasUnreadChanges,
    taint = taint,
    pairedAgentId = null,
    pairedSessionId = null,
    createdAt = updatedAt,
    updatedAt = updatedAt,
    trashedAt = trashedAt,
)

@ReiPreviews
@Composable
private fun SpacesContentPreview() = ReiScreenPreviewSurface {
    val shell = remember { ShellController(Destination.Spaces, DrawerMode.Permanent, {}, {}, {}) }
    CompositionLocalProvider(LocalShell provides shell) {
        SpacesContent(
            state = SpacesUiState(
                shelf = SpaceShelf.Active,
                tags = listOf("Travel", "Planning"),
                spaces = listOf(
                    previewSpace(
                        id = "sp1",
                        title = "Kyoto trip plan",
                        description = "Itinerary, bookings, and daily plans for the spring trip.",
                        tags = listOf("Travel", "Planning", "Japan"),
                        pinned = true,
                        pinScheduleJson = """{"days":[1,2,3]}""",
                        hasUnreadChanges = true,
                        taint = listOf("web"),
                    ),
                    previewSpace(
                        id = "sp2",
                        title = "Reading dashboard",
                        description = "A canvas of what I am reading this month.",
                        tags = listOf("Books"),
                        viewKind = SpaceViewKind.Canvas,
                    ),
                ),
                trashedCount = 2,
                loaded = true,
            ),
            onShelf = {},
            onQuery = {},
            onSelectTag = {},
            onClearFilters = {},
            onOpenSpace = {},
            onRefresh = {},
            onRetry = {},
            onDismissActionError = {},
            onRestore = {},
            onPurge = {},
            onNewSpace = {},
        )
    }
}
