package dev.rei.android.feature.spaces

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.foundation.text.KeyboardOptions
import dev.rei.android.R
import dev.rei.android.data.SpaceBlueprintSummary
import dev.rei.android.data.SpaceViewKind
import dev.rei.android.ui.components.AgentAvatar
import dev.rei.android.ui.components.ReiSheet
import dev.rei.android.ui.components.ReiTextField
import dev.rei.android.ui.components.StatusBanner
import dev.rei.android.ui.components.StatusKind
import dev.rei.android.ui.theme.ReiShapes
import dev.rei.android.ui.theme.ReiTheme

/**
 * Modal sheet for creating a Space: Title (required, auto-focused), Description, comma-separated Tags, the paired
 * agent, and a starter (Blank A2UI, Blank Canvas, or a server blueprint). [onCreate] is guarded against duplicate
 * submits both here and in [SpacesViewModel]; the sheet stays open with inline errors until creation succeeds.
 */
@Composable
fun NewSpaceSheet(
    state: NewSpaceUiState,
    onDismiss: () -> Unit,
    onTitle: (String) -> Unit,
    onDescription: (String) -> Unit,
    onTags: (String) -> Unit,
    onSelectAgent: (String?) -> Unit,
    onSelectStarter: (SpaceStarter) -> Unit,
    onRetryBlueprints: () -> Unit,
    onCreate: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val titleFocus = remember { FocusRequester() }
    LaunchedEffect(Unit) { titleFocus.requestFocus() }
    ReiSheet(
        onDismiss = { if (!state.creating) onDismiss() },
        modifier = modifier,
        title = stringResource(R.string.spaces_create_title),
    ) {
        Column(
            Modifier.verticalScroll(rememberScrollState()).padding(horizontal = 24.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            ReiTextField(
                value = state.title,
                onValueChange = onTitle,
                label = stringResource(R.string.spaces_create_title_label),
                modifier = Modifier.focusRequester(titleFocus),
                enabled = !state.creating,
                error = state.titleError?.asString(),
                placeholder = stringResource(R.string.spaces_create_title_placeholder),
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Next),
            )
            ReiTextField(
                value = state.description,
                onValueChange = onDescription,
                label = stringResource(R.string.spaces_create_description_label),
                enabled = !state.creating,
                placeholder = stringResource(R.string.spaces_create_description_placeholder),
                singleLine = false,
                minLines = 2,
                maxLines = 4,
            )
            ReiTextField(
                value = state.tagsInput,
                onValueChange = onTags,
                label = stringResource(R.string.spaces_create_tags_label),
                enabled = !state.creating,
                placeholder = stringResource(R.string.spaces_create_tags_placeholder),
                supportingText = stringResource(R.string.spaces_create_tags_hint),
            )
            AgentPicker(state = state, onSelectAgent = onSelectAgent)
            StarterPicker(state = state, onSelectStarter = onSelectStarter, onRetryBlueprints = onRetryBlueprints)
            state.error?.let { message -> StatusBanner(message.asString(), kind = StatusKind.Error) }
            Button(
                onClick = onCreate,
                modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
                enabled = !state.creating,
                shape = ReiShapes.Pill,
            ) {
                Text(
                    stringResource(
                        if (state.creating) R.string.spaces_create_submitting else R.string.spaces_create_submit,
                    ),
                )
            }
            OutlinedButton(
                onClick = onDismiss,
                modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
                enabled = !state.creating,
                shape = ReiShapes.Pill,
            ) {
                Text(stringResource(R.string.common_cancel))
            }
        }
    }
}

@Composable
private fun AgentPicker(state: NewSpaceUiState, onSelectAgent: (String?) -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(
            stringResource(R.string.spaces_create_agent_label),
            style = MaterialTheme.typography.labelLarge,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        if (state.agents.isEmpty()) {
            Text(
                stringResource(R.string.spaces_create_agent_empty),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        } else {
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                state.agents.forEach { agent ->
                    FilterChip(
                        selected = state.pairedAgentId == agent.id,
                        onClick = { onSelectAgent(agent.id) },
                        label = { Text(agent.name, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                        enabled = !state.creating,
                        leadingIcon = { AgentAvatar(agent.avatar, size = 24.dp) },
                    )
                }
            }
        }
    }
}

@Composable
private fun StarterPicker(
    state: NewSpaceUiState,
    onSelectStarter: (SpaceStarter) -> Unit,
    onRetryBlueprints: () -> Unit,
) {
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(
            stringResource(R.string.spaces_create_starter_label),
            style = MaterialTheme.typography.labelLarge,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        StarterOption(
            name = stringResource(R.string.spaces_create_starter_blank_a2ui),
            description = stringResource(R.string.spaces_create_starter_blank_a2ui_desc),
            selected = state.starter == SpaceStarter.BlankA2ui,
            enabled = !state.creating,
            onClick = { onSelectStarter(SpaceStarter.BlankA2ui) },
        )
        StarterOption(
            name = stringResource(R.string.spaces_create_starter_blank_canvas),
            description = stringResource(R.string.spaces_create_starter_blank_canvas_desc),
            canvas = true,
            selected = state.starter == SpaceStarter.BlankCanvas,
            enabled = !state.creating,
            onClick = { onSelectStarter(SpaceStarter.BlankCanvas) },
        )
        if (state.blueprintsLoading) {
            Row(
                Modifier.fillMaxWidth().heightIn(min = 48.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
                Text(
                    stringResource(R.string.spaces_create_blueprints_loading),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
        state.blueprintsError?.let { message ->
            Row(
                Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    message.asString(),
                    Modifier.weight(1f),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.error,
                )
                TextButton(
                    onClick = onRetryBlueprints,
                    modifier = Modifier.heightIn(min = 48.dp),
                    enabled = !state.creating,
                ) {
                    Text(stringResource(R.string.common_try_again))
                }
            }
        }
        state.blueprints.forEach { blueprint ->
            StarterOption(
                name = blueprint.name,
                description = blueprint.description,
                sourceLabel = blueprintSourceLabel(blueprint),
                canvas = blueprint.viewKind == SpaceViewKind.Canvas,
                selected = state.starter == SpaceStarter.Blueprint(blueprint.id),
                enabled = !state.creating,
                onClick = { onSelectStarter(SpaceStarter.Blueprint(blueprint.id)) },
            )
        }
    }
}

@Composable
private fun blueprintSourceLabel(blueprint: SpaceBlueprintSummary): String =
    stringResource(
        if (blueprint.source == "skill") R.string.spaces_create_starter_skill else R.string.spaces_create_starter_builtin,
    )

@Composable
private fun StarterOption(
    name: String,
    description: String,
    selected: Boolean,
    enabled: Boolean,
    onClick: () -> Unit,
    sourceLabel: String? = null,
    canvas: Boolean = false,
) {
    val colors = MaterialTheme.colorScheme
    Surface(
        modifier = Modifier.fillMaxWidth(),
        shape = ReiShapes.Card,
        color = if (selected) colors.secondaryContainer else ReiTheme.colors.card,
        border = BorderStroke(
            if (selected) 2.dp else 1.dp,
            if (selected) colors.primary else colors.outlineVariant,
        ),
    ) {
        Row(
            Modifier
                .fillMaxWidth()
                .heightIn(min = 48.dp)
                .selectable(selected = selected, enabled = enabled, role = Role.RadioButton, onClick = onClick)
                .padding(horizontal = 12.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            RadioButton(selected = selected, onClick = null, enabled = enabled)
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Text(
                        name,
                        style = MaterialTheme.typography.titleSmall,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                    if (sourceLabel != null) SpaceBadge(sourceLabel)
                    if (canvas) SpaceBadge(stringResource(R.string.spaces_create_starter_canvas))
                }
                if (description.isNotBlank()) {
                    Text(
                        description,
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.onSurfaceVariant,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }
    }
}
