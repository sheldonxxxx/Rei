package dev.rei.android.feature.chat

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.Checkbox
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import dev.rei.android.R
import dev.rei.android.data.HomeChatScope
import dev.rei.android.data.Session
import dev.rei.android.ui.UiText
import dev.rei.android.ui.components.ConfirmDialog

internal data class HomeClearPrompt(
    val home: Session,
    val agentName: String,
    val scope: HomeChatScope? = null,
    val loading: Boolean = true,
    val clearing: Boolean = false,
    val error: UiText? = null,
)

@Composable
internal fun ClearHomeDialog(
    prompt: HomeClearPrompt,
    onLoadScope: () -> Unit,
    onConfirm: (withBranches: Boolean) -> Unit,
    onDismiss: () -> Unit,
) {
    val scope = prompt.scope
    val offerBranches = scope?.forks?.isNotEmpty() == true
    var withBranches by rememberSaveable(prompt.home.id) { mutableStateOf(false) }
    ConfirmDialog(
        title = stringResource(R.string.chat_clear_home_title),
        text = stringResource(R.string.chat_clear_home_body, prompt.agentName),
        confirmLabel = stringResource(when {
            prompt.clearing -> R.string.chat_clearing_home
            !prompt.loading && scope == null -> R.string.common_try_again
            else -> R.string.chat_clear_home
        }),
        onConfirm = { if (scope == null) onLoadScope() else onConfirm(offerBranches && withBranches) },
        onDismiss = onDismiss,
        destructive = scope != null,
        busy = prompt.clearing,
        confirmEnabled = !prompt.loading,
        error = prompt.error?.asString(),
    ) {
        if (prompt.loading) Text(stringResource(R.string.chat_clear_home_checking))
        if (scope?.hasSpawned == true) Text(stringResource(R.string.chat_clear_home_spawned))
        if (offerBranches) {
            Row(
                Modifier.fillMaxWidth().heightIn(min = 48.dp)
                    .toggleable(withBranches, enabled = !prompt.clearing, role = Role.Checkbox) { withBranches = it }
                    .padding(vertical = 4.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Checkbox(withBranches, onCheckedChange = null, enabled = !prompt.clearing)
                Column {
                    Text(stringResource(R.string.chat_clear_home_branches), style = MaterialTheme.typography.bodyMedium)
                    Text(stringResource(R.string.chat_clear_home_branch_scope), style = MaterialTheme.typography.bodySmall)
                }
            }
        }
    }
}
