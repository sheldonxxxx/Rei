package dev.rei.android.feature.settings

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Checkbox
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.Alignment
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.SecureFlagPolicy
import dev.rei.android.R
import dev.rei.android.ui.components.StatusBanner
import dev.rei.android.ui.components.StatusKind
import dev.rei.android.ui.components.copyToClipboard

/** Shows a secret the server gives out only once, so a tap outside or Back does not close it: only its buttons do. */
@Composable
internal fun SecretRevealDialog(
    title: String,
    explanation: String,
    secret: String,
    copyLabel: String,
    doneLabel: String,
    onDone: () -> Unit,
    onDismiss: () -> Unit,
    busy: Boolean = false,
    saved: Boolean? = null,
    onSaved: (Boolean) -> Unit = {},
    error: String? = null,
) {
    val context = LocalContext.current
    AlertDialog(
        onDismissRequest = {},
        properties = DialogProperties(dismissOnBackPress = false, dismissOnClickOutside = false, securePolicy = SecureFlagPolicy.SecureOn),
        title = { Text(title) },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(explanation)
                Text(secret, style = MaterialTheme.typography.bodyMedium)
                TextButton({ copyToClipboard(context, title, secret, sensitive = true) }, enabled = !busy) {
                    Text(copyLabel)
                }
                if (saved != null) {
                    Row(Modifier.fillMaxWidth().heightIn(min = 48.dp)
                        .toggleable(saved, enabled = !busy, role = Role.Checkbox, onValueChange = onSaved),
                        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                        Checkbox(saved, onCheckedChange = null, enabled = !busy)
                        Text(stringResource(R.string.settings_backup_password_saved))
                    }
                }
                error?.let { StatusBanner(it, kind = StatusKind.Error) }
            }
        },
        confirmButton = { TextButton(onDone, enabled = !busy && saved != false) { Text(doneLabel) } },
        dismissButton = if (saved == null) null else {
            { TextButton(onDismiss, enabled = !busy) { Text(stringResource(R.string.common_cancel)) } }
        },
    )
}
