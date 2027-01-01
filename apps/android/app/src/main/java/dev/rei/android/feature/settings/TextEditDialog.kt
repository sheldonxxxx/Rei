package dev.rei.android.feature.settings

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import dev.rei.android.R
import dev.rei.android.ui.components.ReiTextField
import dev.rei.android.ui.components.StatusBanner
import dev.rei.android.ui.components.StatusKind
import dev.rei.android.ui.theme.ReiShapes
import dev.rei.android.ui.theme.ReiTheme

/**
 * A dialog with one text field: rename a device, edit a memory entry, add a line. Save stays off until there is a change
 * within [limit]. [value] belongs to the screen, so a rotation keeps it; the screen closes the dialog once the save went
 * through and shows [busy] and [error] here until then, so a failed save keeps what was typed.
 */
@Composable
fun TextEditDialog(
    title: String,
    label: String,
    initial: String,
    value: String,
    onValueChange: (String) -> Unit,
    limit: Int,
    onDismiss: () -> Unit,
    onSave: (String) -> Unit,
    singleLine: Boolean = limit <= 120,
    saveLabel: String = stringResource(R.string.common_save),
    busy: Boolean = false,
    error: String? = null,
) {
    val trimmed = value.trim()
    AlertDialog(
        onDismissRequest = { if (!busy) onDismiss() },
        shape = ReiShapes.Dialog,
        containerColor = ReiTheme.colors.card,
        title = { Text(title) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                ReiTextField(
                    value = value,
                    onValueChange = onValueChange,
                    label = label,
                    singleLine = singleLine,
                    minLines = if (singleLine) 1 else 3,
                    error = if (value.length > limit) stringResource(R.string.settings_max_chars, limit) else null,
                    enabled = !busy,
                    visualTransformation = VisualTransformation.None,
                )
                error?.let { StatusBanner(it, kind = StatusKind.Error) }
            }
        },
        dismissButton = { TextButton(onDismiss, enabled = !busy) { Text(stringResource(R.string.common_cancel)) } },
        confirmButton = {
            TextButton(onClick = { onSave(trimmed) }, enabled = !busy && trimmed.isNotEmpty() && trimmed != initial && value.length <= limit) { Text(saveLabel) }
        },
    )
}

/** What a [TextEditDialog] is open for and the text in it; null while it is closed. */
internal data class TextEdit<T>(val target: T, val text: String)
