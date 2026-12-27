package dev.rei.android.ui.components.chat

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.RadioButton
import androidx.compose.material3.RadioButtonDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.rei.android.R
import dev.rei.android.data.AttachmentRef
import dev.rei.android.data.ChatProfile
import dev.rei.android.data.ModelCatalog
import dev.rei.android.data.ReiApi
import dev.rei.android.data.ReiApiException
import dev.rei.android.data.SkillOption
import dev.rei.android.ui.components.PillField
import dev.rei.android.ui.components.ReiSheet
import dev.rei.android.ui.components.SettingsChevron
import dev.rei.android.ui.components.SettingsRow
import dev.rei.android.ui.icons.ReiIcons
import dev.rei.android.ui.theme.ReiShapes
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay

/** The one attachment sheet behind the composer's `+`: device files, photos, the Library and skills. */
@Composable
fun AttachmentSheet(
    onDismiss: () -> Unit,
    onDeviceFiles: () -> Unit,
    onPhotos: () -> Unit,
    onLibrary: () -> Unit,
    onSlashCommands: () -> Unit,
    attachmentsFull: Boolean = false,
    onContext: (() -> Unit)? = null,
    hasLocation: Boolean = false,
    onLocation: (() -> Unit)? = null,
) {
    val fileLimitSummary = if (attachmentsFull) stringResource(R.string.composer_attach_limit, AttachmentRef.MaxCount) else null
    val rowAlpha = Modifier.alpha(if (attachmentsFull) 0.5f else 1f)
    ReiSheet(onDismiss = onDismiss, title = stringResource(R.string.composer_attach_title)) {
        SettingsRow(stringResource(R.string.composer_attach_files), modifier = rowAlpha, icon = ReiIcons.File, summary = fileLimitSummary, onClick = if (attachmentsFull) null else onDeviceFiles)
        SettingsRow(stringResource(R.string.composer_attach_photos), modifier = rowAlpha, icon = ReiIcons.Image, summary = fileLimitSummary, onClick = if (attachmentsFull) null else onPhotos)
        SettingsRow(stringResource(R.string.composer_attach_library), modifier = rowAlpha, icon = ReiIcons.Library, summary = fileLimitSummary, onClick = if (attachmentsFull) null else onLibrary)
        if (onLocation != null) {
            SettingsRow(
                stringResource(if (hasLocation) R.string.location_refresh else R.string.location_attach),
                icon = ReiIcons.MapPin,
                summary = stringResource(R.string.location_attach_summary),
                onClick = onLocation,
            )
        }
        SettingsRow(stringResource(R.string.composer_attach_skills), icon = ReiIcons.Terminal, onClick = onSlashCommands, summary = stringResource(R.string.composer_attach_skills_summary))
        if (onContext != null) SettingsRow(stringResource(R.string.composer_add_context), icon = ReiIcons.Chat, onClick = onContext)
    }
}

/** Files already in the Library, searchable, attached by reference (no upload). */
@Composable
fun LibraryAttachmentSheet(api: ReiApi, onDismiss: () -> Unit, onSelect: (AttachmentRef) -> Unit) {
    val resources = LocalResources.current
    var query by remember { mutableStateOf("") }
    var files by remember { mutableStateOf(emptyList<AttachmentRef>()) }
    var next by remember { mutableStateOf<String?>(null) }
    var paging by remember { mutableStateOf(false) }
    var loading by remember { mutableStateOf(true) }
    var error by remember { mutableStateOf<String?>(null) }
    var reload by remember { mutableIntStateOf(0) }

    LaunchedEffect(query, reload, paging) {
        loading = true
        error = null
        if (!paging) {
            files = emptyList()
            next = null
            delay(200)
        }
        try {
            val page = api.libraryFiles(query, next)
            files = (files + page.files).distinctBy { it.versionId }
            next = page.nextCursor
        } catch (failure: CancellationException) {
            throw failure
        } catch (failure: Exception) {
            error = (failure as? ReiApiException)?.message ?: resources.getString(R.string.composer_library_load_failed)
        } finally {
            loading = false
        }
    }

    ReiSheet(onDismiss = onDismiss, title = stringResource(R.string.composer_library_title)) {
        Column(Modifier.padding(horizontal = 16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            val searchFiles = stringResource(R.string.composer_library_search)
            PillField(query, { query = it; paging = false }, searchFiles, description = searchFiles, leadingIcon = ReiIcons.Search)
            LazyColumn(Modifier.heightIn(max = 360.dp)) {
                items(files, key = { it.versionId }) { file ->
                    SettingsRow(file.name, icon = ReiIcons.File, onClick = { onSelect(file) })
                }
                item {
                    when {
                        loading -> Box(Modifier.fillMaxWidth().padding(16.dp), contentAlignment = Alignment.Center) { CircularProgressIndicator(Modifier.size(24.dp)) }
                        error != null -> Column(Modifier.padding(8.dp)) {
                            Text(error.orEmpty(), color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodyMedium)
                            TextButton(onClick = { reload++ }) { Text(stringResource(R.string.common_try_again)) }
                        }
                        files.isEmpty() -> Text(stringResource(R.string.composer_library_empty), Modifier.padding(16.dp), color = MaterialTheme.colorScheme.onSurfaceVariant)
                        next != null -> TextButton(onClick = { paging = true; reload++ }) { Text(stringResource(R.string.common_load_more)) }
                    }
                }
            }
        }
    }
}

/** What `/` offers: the skills this chat's agent can run. Choosing one adds a chip; the next message carries it. */
@Composable
fun SkillSheet(skills: List<SkillOption>, loaded: Boolean, onDismiss: () -> Unit, onSelect: (SkillOption) -> Unit) {
    ReiSheet(onDismiss = onDismiss, title = stringResource(R.string.composer_skills_title)) {
        if (!loaded) {
            Box(Modifier.fillMaxWidth().padding(24.dp), contentAlignment = Alignment.Center) { CircularProgressIndicator(Modifier.size(24.dp)) }
        } else if (skills.isEmpty()) {
            Text(stringResource(R.string.composer_skills_empty), Modifier.padding(horizontal = 24.dp, vertical = 16.dp), color = MaterialTheme.colorScheme.onSurfaceVariant)
        } else {
            LazyColumn(Modifier.heightIn(max = 420.dp)) {
                items(skills, key = { it.id }) { skill ->
                    SettingsRow("/${skill.name}", icon = ReiIcons.Sparkle, onClick = { onSelect(skill) }, summary = skill.description.ifBlank { null })
                }
            }
        }
    }
}

/**
 * Model, Home chat model and reasoning effort together, as their one chip shows them. Effort comes first: it changes
 * more often and is short. The Home chat model starts with "Same as agent model" (null).
 */
@Composable
fun ModelSheet(
    catalog: ModelCatalog,
    current: String,
    homeCurrent: String?,
    onDismiss: () -> Unit,
    onSelect: (String) -> Unit,
    onSelectHome: (String?) -> Unit,
    levels: List<String> = emptyList(),
    effort: String = "off",
    onEffort: (String) -> Unit = {},
) {
    val choosable = levels.size > 1
    ReiSheet(onDismiss = onDismiss, title = stringResource(if (choosable) R.string.composer_model_effort_title else R.string.composer_model_title)) {
        if (choosable) {
            Text(
                stringResource(R.string.composer_effort_title),
                Modifier.padding(horizontal = 24.dp),
                style = MaterialTheme.typography.labelLarge,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            FlowRow(
                Modifier.padding(horizontal = 24.dp).padding(bottom = 8.dp).selectableGroup(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                levels.forEach { level ->
                    FilterChip(selected = effort == level, onClick = { onEffort(level) }, label = { Text(effortLabel(level)) }, shape = ReiShapes.Pill)
                }
            }
            HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
        }
        Column(Modifier.heightIn(max = 480.dp).selectableGroup()) {
            LazyColumn {
                item(key = "model-title") { SheetSectionLabel(stringResource(R.string.composer_model_title)) }
                items(catalog.models, key = { "model:$it" }) { model ->
                    Choice(catalog.label(model), selected = current == model, onClick = { onSelect(model) })
                }
                item(key = "home-title") {
                    SheetSectionLabel(stringResource(R.string.composer_home_model_title), hint = stringResource(R.string.composer_home_model_hint))
                }
                item(key = "home-same") {
                    Choice(stringResource(R.string.composer_home_model_same), selected = homeCurrent == null, onClick = { onSelectHome(null) })
                }
                items(catalog.models, key = { "home:$it" }) { model ->
                    Choice(catalog.label(model), selected = homeCurrent == model, onClick = { onSelectHome(model) })
                }
            }
        }
    }
}

/**
 * Choose how freely this chat's agent may act: the three levels as radio rows with the web's descriptions. Choosing one
 * saves it ([onSelect]); the caller closes the sheet once that works, so on an error the sheet stays and shows [error].
 * The agent's own default is set on the web, so the last row opens it there.
 */
@Composable
fun PermissionsSheet(
    current: ChatProfile,
    saving: Boolean,
    error: String?,
    onDismiss: () -> Unit,
    onSelect: (ChatProfile) -> Unit,
    onOpenSettings: () -> Unit,
) {
    ReiSheet(onDismiss = onDismiss, title = stringResource(R.string.composer_permissions_title)) {
        Column(Modifier.selectableGroup()) {
            Text(
                stringResource(R.string.composer_permissions_this_chat),
                Modifier.padding(horizontal = 24.dp).padding(bottom = 4.dp),
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            ChatProfile.entries.forEach { level ->
                PermissionChoice(level, selected = level == current, enabled = !saving, onClick = { onSelect(level) })
            }
        }
        if (error != null) {
            Text(
                error,
                Modifier.fillMaxWidth().padding(horizontal = 24.dp, vertical = 8.dp).semantics { liveRegion = LiveRegionMode.Polite },
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.error,
            )
        }
        HorizontalDivider(Modifier.padding(top = 8.dp), color = MaterialTheme.colorScheme.outlineVariant)
        SettingsRow(
            stringResource(R.string.composer_permissions_settings),
            // Rows carry 16dp of their own; 8dp more lines the text up with the levels above.
            modifier = Modifier.padding(horizontal = 8.dp),
            icon = ReiIcons.Shield,
            summary = stringResource(R.string.composer_permissions_settings_summary),
            onClick = onOpenSettings,
            trailing = { SettingsChevron() },
        )
    }
}

@Composable
private fun PermissionChoice(level: ChatProfile, selected: Boolean, enabled: Boolean, onClick: () -> Unit) {
    Row(
        Modifier
            .fillMaxWidth()
            .heightIn(min = 56.dp)
            .selectable(selected = selected, enabled = enabled, role = Role.RadioButton, onClick = onClick)
            .padding(horizontal = 24.dp, vertical = 8.dp),
        verticalAlignment = Alignment.Top,
        horizontalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        RadioButton(
            selected = selected,
            onClick = null,
            enabled = enabled,
            colors = RadioButtonDefaults.colors(unselectedColor = MaterialTheme.colorScheme.outline),
        )
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(stringResource(level.labelRes), style = MaterialTheme.typography.bodyLarge)
            Text(stringResource(level.descriptionRes), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

/** Render the wire value used when the model inherits its reasoning effort. */
@Composable
fun effortLabel(level: String): String = when (level) {
    "xhigh" -> stringResource(R.string.composer_effort_extra_high)
    "off", "" -> stringResource(R.string.composer_effort_default)
    else -> level.replaceFirstChar(Char::uppercase)
}

/** A small heading over a group of choices in a sheet, with an optional line of help under it. */
@Composable
private fun SheetSectionLabel(label: String, hint: String? = null) {
    Column(Modifier.fillMaxWidth().padding(horizontal = 24.dp).padding(top = 12.dp, bottom = 4.dp)) {
        Text(label, style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onSurfaceVariant)
        if (hint != null) Text(hint, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

@Composable
private fun Choice(label: String, selected: Boolean, onClick: () -> Unit, icon: ImageVector? = null) {
    Row(
        Modifier
            .fillMaxWidth()
            .heightIn(min = 56.dp)
            .clickable(role = Role.RadioButton, onClick = onClick)
            .semantics { this.selected = selected }
            .padding(horizontal = 24.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        Text(label, Modifier.weight(1f), style = MaterialTheme.typography.bodyLarge, maxLines = 2, overflow = TextOverflow.Ellipsis)
        if (selected) Icon(icon ?: ReiIcons.Check, contentDescription = null, tint = MaterialTheme.colorScheme.primary)
    }
}
