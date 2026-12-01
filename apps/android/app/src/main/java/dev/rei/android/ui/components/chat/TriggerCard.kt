package dev.rei.android.ui.components.chat

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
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
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.unit.dp
import dev.rei.android.R
import dev.rei.android.data.ReiApi
import dev.rei.android.data.TriggerMessage
import dev.rei.android.ui.components.markdown.ReiMarkdown
import dev.rei.android.ui.icons.ReiIcons
import dev.rei.android.ui.theme.ReiShapes

private enum class TriggerAction { Trigger, Run }

/** A Home chat result with a native trigger link and a separate route into the run's conversation. */
@Composable
internal fun TriggerCard(
    trigger: TriggerMessage,
    startsReply: Boolean,
    api: ReiApi?,
    onOpenTrigger: (String) -> Unit,
    onOpenRun: (String) -> Unit,
    highlighted: Boolean = false,
    active: Boolean = true,
) {
    val colors = MaterialTheme.colorScheme
    val reminder = !startsReply && trigger.kind == TriggerMessage.Kind.Notify
    val background = when {
        startsReply -> colors.surfaceContainerLow
        trigger.kind == TriggerMessage.Kind.Failed -> colors.errorContainer
        trigger.kind == TriggerMessage.Kind.Paused -> colors.tertiaryContainer
        else -> colors.surfaceContainerLow
    }
    val foreground = when {
        startsReply -> colors.onSurface
        trigger.kind == TriggerMessage.Kind.Failed -> colors.onErrorContainer
        trigger.kind == TriggerMessage.Kind.Paused -> colors.onTertiaryContainer
        else -> colors.onSurface
    }
    val status = when {
        startsReply -> R.string.chat_trigger_background_result
        trigger.kind == TriggerMessage.Kind.Failed -> R.string.chat_trigger_failed
        trigger.kind == TriggerMessage.Kind.Paused -> R.string.chat_trigger_paused
        else -> null
    }
    val icon = when {
        reminder -> ReiIcons.Bell
        !startsReply && trigger.kind == TriggerMessage.Kind.Failed -> ReiIcons.Alert
        else -> ReiIcons.Clock
    }
    val name = trigger.name.ifBlank { stringResource(R.string.settings_triggers_single) }
    val titleFocus = remember { FocusRequester() }
    val runFocus = remember { FocusRequester() }
    var titleFocused by remember { mutableStateOf(false) }
    var runFocused by remember { mutableStateOf(false) }
    var restoreFocus by rememberSaveable { mutableStateOf<TriggerAction?>(null) }
    LaunchedEffect(active) {
        if (active) {
            when (restoreFocus) {
                TriggerAction.Trigger -> titleFocus.requestFocus()
                TriggerAction.Run -> if (trigger.sessionId != null) runFocus.requestFocus() else titleFocus.requestFocus()
                null -> Unit
            }
            restoreFocus = null
        }
    }
    Surface(
        modifier = Modifier.fillMaxWidth(),
        shape = ReiShapes.Card,
        color = lerp(background, colors.tertiaryContainer, rememberFlash(highlighted)),
        contentColor = foreground,
    ) {
        Column(Modifier.padding(horizontal = 12.dp, vertical = if (reminder) 0.dp else 4.dp)) {
            Row(
                Modifier.fillMaxWidth()
                    .focusRequester(titleFocus)
                    .onFocusChanged { titleFocused = it.isFocused }
                    .clickable(
                        role = Role.Button,
                        onClickLabel = stringResource(R.string.chat_trigger_view, name),
                        onClick = {
                            if (titleFocused) restoreFocus = TriggerAction.Trigger
                            onOpenTrigger(trigger.triggerId)
                        },
                    )
                    .heightIn(min = 48.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(icon, contentDescription = null, modifier = Modifier.size(16.dp))
                Column(Modifier.padding(vertical = 4.dp)) {
                    Text(name, style = MaterialTheme.typography.titleSmall, textDecoration = TextDecoration.Underline)
                    if (reminder && trigger.text.isNotBlank()) Text(trigger.text, style = MaterialTheme.typography.bodyMedium)
                    if (status != null) Text(stringResource(status), style = MaterialTheme.typography.labelMedium)
                }
            }
            if (!startsReply && !reminder && trigger.text.isNotBlank()) {
                if (trigger.kind == TriggerMessage.Kind.Report) ReiMarkdown(trigger.text, api)
                else Text(trigger.text, style = MaterialTheme.typography.bodyMedium)
            }
            val source = trigger.sessionId
            if (source != null) {
                TextButton(
                    onClick = {
                        if (runFocused) restoreFocus = TriggerAction.Run
                        onOpenRun(source)
                    },
                    modifier = Modifier.heightIn(min = 48.dp).focusRequester(runFocus).onFocusChanged { runFocused = it.isFocused },
                ) {
                    Text(stringResource(R.string.chat_trigger_open_run))
                }
            }
        }
    }
}
