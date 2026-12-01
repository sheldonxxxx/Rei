package dev.rei.android.feature.library

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import dev.rei.android.R
import dev.rei.android.data.LibraryFile
import dev.rei.android.data.LibraryFolder
import dev.rei.android.data.LibraryTab
import dev.rei.android.ui.components.ReiSheet
import dev.rei.android.ui.components.ReiTextField
import dev.rei.android.ui.components.SettingsRow
import dev.rei.android.ui.components.StatusBanner
import dev.rei.android.ui.components.StatusKind
import dev.rei.android.ui.icons.ReiIcons
import dev.rei.android.ui.theme.tabular

internal class LibraryCommands(
    val openFolder: (String?) -> Unit,
    val setListView: (Boolean) -> Unit,
    val startSelection: (LibraryFile?) -> Unit,
    val toggleSelection: (LibraryFile) -> Unit,
    val finishSelection: () -> Unit,
    val applySelection: (LibraryAction, String?) -> Unit,
    val saveFolder: (String, LibraryFolder?, () -> Unit) -> Unit,
    val clearFolderError: () -> Unit,
    val dismissBatchResult: () -> Unit,
)

internal fun Map<String, LibraryFolder>.folderPath(folderId: String?): List<LibraryFolder> {
    val path = mutableListOf<LibraryFolder>()
    val visited = mutableSetOf<String>()
    var next = folderId?.let(::get)
    while (next != null && visited.add(next.id)) {
        path.add(next)
        next = next.parentId?.let(::get)
    }
    return path.asReversed()
}

@Composable
internal fun LibraryBreadcrumbs(path: List<LibraryFolder>, onOpen: (String?) -> Unit) {
    if (path.isEmpty()) return
    FlowRow(verticalArrangement = Arrangement.spacedBy(2.dp)) {
        TextButton({ onOpen(null) }) { Text(stringResource(R.string.library_all_files)) }
        path.forEach { folder ->
            Row(Modifier.heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically) {
                Text("›", color = MaterialTheme.colorScheme.onSurfaceVariant)
                if (folder == path.last()) {
                    Text(folder.name, Modifier.padding(horizontal = 12.dp), style = MaterialTheme.typography.titleSmall)
                } else {
                    TextButton({ onOpen(folder.id) }) { Text(folder.name) }
                }
            }
        }
    }
}

@Composable
internal fun LibrarySelectionBar(
    state: LibraryUiState,
    onDone: () -> Unit,
    onAction: (LibraryAction) -> Unit,
) {
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                stringResource(R.string.library_selected_count, state.selected.size),
                Modifier.weight(1f),
                style = MaterialTheme.typography.titleMedium.tabular(),
            )
            TextButton(onDone, enabled = !state.batchRunning) { Text(stringResource(R.string.library_done_selecting)) }
        }
        when {
            state.batchRunning -> Text(stringResource(R.string.library_batch_working), Modifier.padding(bottom = 8.dp))
            state.selected.isEmpty() -> Text(stringResource(R.string.library_selection_hint), Modifier.padding(bottom = 8.dp))
            else -> FlowRow(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                if (state.query.tab == LibraryTab.Trash) {
                    OutlinedButton({ onAction(LibraryAction.Restore) }) { Text(stringResource(R.string.library_restore_files)) }
                    TextButton({ onAction(LibraryAction.Delete) }) {
                        Text(stringResource(R.string.library_delete_files), color = MaterialTheme.colorScheme.error)
                    }
                } else {
                    OutlinedButton({ onAction(LibraryAction.Move) }) { Text(stringResource(R.string.library_move_files)) }
                    if (state.selected.any { !it.favorite }) {
                        TextButton({ onAction(LibraryAction.Favorite) }) { Text(stringResource(R.string.library_favorite_files)) }
                    }
                    if (state.selected.any { it.favorite }) {
                        TextButton({ onAction(LibraryAction.Unfavorite) }) { Text(stringResource(R.string.library_unfavorite_files)) }
                    }
                    TextButton({ onAction(LibraryAction.Trash) }) { Text(stringResource(R.string.library_trash_files)) }
                }
            }
        }
    }
}

@Composable
internal fun LibraryViewOptions(
    listView: Boolean,
    canRename: Boolean,
    onView: (Boolean) -> Unit,
    onRename: () -> Unit,
    onClose: () -> Unit,
) {
    ReiSheet(onDismiss = onClose, title = stringResource(R.string.library_view_options)) {
        SettingsRow(stringResource(R.string.library_grid_view), Modifier.semantics { selected = !listView }, icon = ReiIcons.Grid,
            trailing = { RadioButton(!listView, onClick = null) }, onClick = { onView(false) })
        SettingsRow(stringResource(R.string.library_list_view), Modifier.semantics { selected = listView }, icon = ReiIcons.List,
            trailing = { RadioButton(listView, onClick = null) }, onClick = { onView(true) })
        if (canRename) SettingsRow(stringResource(R.string.library_folder_rename), icon = ReiIcons.Folder, onClick = onRename)
    }
}

@Composable
internal fun LibraryFolderEditor(
    rename: Boolean,
    name: String,
    onName: (String) -> Unit,
    busy: Boolean,
    error: String?,
    onSave: () -> Unit,
    onClose: () -> Unit,
) {
    val title = stringResource(if (rename) R.string.library_folder_rename else R.string.library_folder_new)
    ReiSheet(onDismiss = { if (!busy) onClose() }, title = title) {
        Column(Modifier.fillMaxWidth().padding(horizontal = 20.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            ReiTextField(name, onName, stringResource(R.string.library_folder_name), enabled = !busy)
            error?.let { StatusBanner(it, kind = StatusKind.Error) }
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(onSave, enabled = !busy && name.isNotBlank()) {
                    Text(stringResource(if (rename) R.string.common_save else R.string.library_folder_create))
                }
                TextButton(onClose, enabled = !busy) { Text(stringResource(R.string.common_cancel)) }
            }
        }
    }
}

@Composable
internal fun LibraryMovePicker(folders: List<LibraryFolder>, onMove: (String?) -> Unit, onClose: () -> Unit) {
    val indexed = folders.associateBy { it.id }
    ReiSheet(onDismiss = onClose, title = stringResource(R.string.library_move_files)) {
        LazyColumn(Modifier.heightIn(max = 360.dp)) {
            item { SettingsRow(stringResource(R.string.library_move_no_folder), icon = ReiIcons.Library, onClick = { onMove(null) }) }
            items(folders, key = { it.id }) { folder ->
                SettingsRow(indexed.folderPath(folder.id).joinToString(" / ") { it.name }, icon = ReiIcons.Folder,
                    onClick = { onMove(folder.id) })
            }
        }
    }
}
