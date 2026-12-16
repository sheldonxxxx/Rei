package dev.rei.android.feature.agents

import android.content.ContentResolver
import android.graphics.Bitmap
import android.graphics.ImageDecoder
import android.net.Uri
import android.os.Build
import android.util.Base64
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.core.net.toUri
import dev.rei.android.R
import dev.rei.android.data.ChatAgent
import dev.rei.android.data.ReiApi
import dev.rei.android.data.ReiApiException
import dev.rei.android.feature.settings.FormButton
import dev.rei.android.feature.settings.FormGroup
import dev.rei.android.feature.settings.SubScreen
import dev.rei.android.feature.settings.dateTime
import dev.rei.android.feature.settings.rememberResource
import dev.rei.android.feature.settings.rememberSettingsState
import dev.rei.android.feature.settings.rememberWrites
import dev.rei.android.ui.UiText
import dev.rei.android.ui.components.AgentAvatar
import dev.rei.android.ui.components.ConfirmDialog
import dev.rei.android.ui.components.ReiSheet
import dev.rei.android.ui.components.ReiTextField
import dev.rei.android.ui.components.SettingsChevron
import dev.rei.android.ui.components.SettingsRow
import dev.rei.android.ui.components.StatusBanner
import dev.rei.android.ui.components.StatusKind
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import java.io.ByteArrayOutputStream

@Composable
internal fun AgentSettingsScreen(
    api: ReiApi, agentId: String, currentAgent: ChatAgent?, onBack: () -> Unit,
    onOpenTriggers: (agentName: String) -> Unit,
) {
    val resource = rememberResource("agent.identity", api to agentId) { api.agentIdentity(agentId) }
    val details = resource.value
    val saved = details?.identity
    var draft by rememberSettingsState<AgentIdentity?>("agent.identity.draft") { null }
    var accessDraft by rememberSettingsState<AgentAccess?>("agent.access.draft") { null }
    var fieldError by rememberSettingsState<Pair<AgentSettingsSection, UiText>?>("agent.access.error") { null }
    var section by rememberSaveable { mutableStateOf(AgentSettingsSection.Identity) }
    var foldersOpen by rememberSaveable { mutableStateOf(false) }
    var spacesOpen by rememberSaveable { mutableStateOf(false) }
    val sections = rememberSaveableStateHolder()
    var savedSuccessfully by rememberSettingsState("agent.identity.saved") { false }
    var photoUri by rememberSettingsState<String?>("agent.identity.photo") { null }
    var avatarError by rememberSettingsState<UiText?>("agent.identity.avatarError") { null }
    var editAvatar by rememberSaveable { mutableStateOf(false) }
    var historyOpen by rememberSaveable { mutableStateOf(false) }
    var discard by rememberSaveable { mutableStateOf(false) }
    val writes = rememberWrites()
    val busy = writes.busy || photoUri != null
    val context = LocalContext.current
    val submitPosition = remember { BringIntoViewRequester() }
    val fieldErrorPosition = remember { BringIntoViewRequester() }
    LaunchedEffect(details) {
        if (details != null) {
            if (draft == null) draft = details.identity
            if (accessDraft == null) accessDraft = details.access
        }
    }
    LaunchedEffect(savedSuccessfully) { if (savedSuccessfully) onBack() }
    LaunchedEffect(writes.error) { if (writes.error != null) submitPosition.bringIntoView() }

    fun clearError() {
        fieldError = null
        writes.error = null
    }
    fun update(next: AgentIdentity) {
        draft = next
        clearError()
    }
    fun updateAccess(next: AgentAccess) {
        accessDraft = next
        clearError()
    }
    val photoPicker = rememberLauncherForActivityResult(ActivityResultContracts.PickVisualMedia()) { uri ->
        if (uri != null) {
            avatarError = null
            photoUri = uri.toString()
        }
    }
    LaunchedEffect(photoUri) {
        val uri = photoUri?.toUri() ?: return@LaunchedEffect
        try {
            val avatar = withContext(Dispatchers.IO) { prepareAvatar(context.contentResolver, uri) }
            draft?.let { update(it.copy(avatar = avatar)) }
            editAvatar = false
            photoUri = null
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            avatarError = UiText.Resource(R.string.agents_photo_error)
            photoUri = null
        }
    }

    val identity = draft
    val access = accessDraft
    val dirty = identity != null && access != null && details != null && (identity != saved || access != details.access)
    fun goBack() {
        if (busy) return
        when {
            section != AgentSettingsSection.Identity -> section = AgentSettingsSection.Identity
            dirty -> discard = true
            else -> onBack()
        }
    }
    BackHandler(enabled = section != AgentSettingsSection.Identity || dirty || busy, onBack = ::goBack)

    val title = if (section == AgentSettingsSection.Identity) {
        (saved?.name ?: currentAgent?.name)?.let { stringResource(R.string.agents_settings_title, it) }
            ?: stringResource(R.string.agents_settings)
    } else stringResource(section.label)
    sections.SaveableStateProvider(section.name) {
        SubScreen(
            title, ::goBack, modifier = Modifier.imePadding(), busy = resource.loading || busy,
            error = if (identity == null) resource.error else null,
            onRetry = if (identity == null) resource::reload else null,
        ) {
            if (identity != null && details != null && saved != null && access != null) {
                fieldError?.takeIf { it.first == section }?.second?.let { error ->
                    StatusBanner(error.asString(), Modifier.bringIntoViewRequester(fieldErrorPosition), kind = StatusKind.Error)
                    LaunchedEffect(section, error) { fieldErrorPosition.bringIntoView() }
                }
                val nameError = when {
                    identity.name.isBlank() -> stringResource(R.string.agents_name_required)
                    identity.name.trim().length > AgentNameMax -> stringResource(R.string.agents_name_limit, AgentNameMax)
                    else -> null
                }
                val instructionsError = if (identity.instructions.trim().length > details.instructionsLimit) {
                    stringResource(R.string.agents_instructions_limit, details.instructionsLimit)
                } else null

                when (section) {
                    AgentSettingsSection.Identity -> {
                        FormGroup {
                            ReiTextField(
                                identity.name, { update(identity.copy(name = it)) }, stringResource(R.string.agents_name_label),
                                enabled = !busy, error = nameError,
                            )
                        }
                        FormGroup(title = stringResource(R.string.agents_avatar)) {
                            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                                AgentAvatar(identity.avatar, size = 52.dp, name = identity.name)
                                TextButton(onClick = { avatarError = null; editAvatar = true }, enabled = !busy) {
                                    Text(stringResource(R.string.agents_change_avatar))
                                }
                            }
                            if (!editAvatar) avatarError?.let { Text(it.asString(), color = MaterialTheme.colorScheme.error) }
                        }

                        FormGroup {
                            ReiTextField(
                                identity.instructions, { update(identity.copy(instructions = it)) },
                                stringResource(R.string.agents_instructions),
                                enabled = !busy, singleLine = false, minLines = 5, error = instructionsError,
                                supportingText = stringResource(R.string.agents_instructions_help),
                            )
                            val revisions = details.history
                            SettingsRow(
                                title = stringResource(R.string.agents_instruction_history),
                                summary = if (revisions.isEmpty()) stringResource(R.string.agents_no_revisions)
                                else pluralStringResource(R.plurals.agents_revision_count, revisions.size, revisions.size),
                                onClick = if (!busy && revisions.isNotEmpty()) ({ historyOpen = true }) else null,
                                trailing = if (revisions.isNotEmpty()) ({ SettingsChevron() }) else null,
                            )
                        }
                        AgentSectionLinks(access, enabled = !busy) { section = it }
                    }
                    AgentSettingsSection.Tools -> AgentTools(access, !busy, ::updateAccess)
                    AgentSettingsSection.Context -> AgentContextData(
                        access, !busy, ::updateAccess,
                        openFolders = { foldersOpen = true }, openSpaces = { spacesOpen = true },
                    )
                    AgentSettingsSection.Automation -> AgentAutomation(access, !busy, ::updateAccess) { onOpenTriggers(saved.name) }
                    AgentSettingsSection.Connectors -> AgentConnectors(api, access, !busy, ::updateAccess)
                }

                writes.error?.let { StatusBanner(it.asString(), kind = StatusKind.Error) }
                val patch = JsonObject(identity.patchFrom(saved) + access.patchFrom(details.access))
                FormButton(
                    stringResource(R.string.agents_save_changes),
                    modifier = Modifier.bringIntoViewRequester(submitPosition),
                    enabled = dirty && !busy && !savedSuccessfully &&
                        (section != AgentSettingsSection.Identity || (nameError == null && instructionsError == null)),
                    onClick = {
                        val invalidIdentity = nameError ?: instructionsError
                        if (invalidIdentity != null) {
                            section = AgentSettingsSection.Identity
                            fieldError = AgentSettingsSection.Identity to UiText.Literal(invalidIdentity)
                        } else {
                            fieldError = null
                            writes.run {
                                try {
                                    if (patch.isNotEmpty()) api.request("PATCH", listOf("api", "agents", agentId), patch)
                                    savedSuccessfully = true
                                } catch (failure: ReiApiException) {
                                    val rejected = failure.agentSettingsSection() ?: throw failure
                                    section = rejected
                                    val message = when {
                                        failure.isUnavailableKnowledgeFolder() -> UiText.Resource(R.string.agents_folder_save_conflict)
                                        failure.isUnavailableSpace() -> UiText.Resource(R.string.agents_space_save_conflict)
                                        else -> failure.uiText
                                    }
                                    fieldError = rejected to message
                                }
                            }
                        }
                    },
                )
            }
        }
    }

    val selectedFolders = access?.knowledgeFolders
    if (foldersOpen && selectedFolders != null) {
        KnowledgeScopePicker(api, selectedFolders, update = { updateAccess(access.copy(knowledgeFolders = it)) },
            onDone = { foldersOpen = false })
    }
    val selectedSpaces = access?.spaceIds
    if (spacesOpen && selectedSpaces != null) {
        SpaceScopePicker(api, selectedSpaces, update = { updateAccess(access.copy(spaceIds = it)) },
            onDone = { spacesOpen = false })
    }
    if (editAvatar && identity != null) {
        EditAgentAvatar(identity, busy, avatarError, onDismiss = { if (!busy) editAvatar = false },
            onSelect = {
                update(identity.copy(avatar = it))
                avatarError = null
                editAvatar = false
            },
            onPickPhoto = { photoPicker.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)) },
        )
    }
    if (historyOpen && identity != null && details != null) {
        InstructionHistory(details.history, onDismiss = { historyOpen = false }, onRestore = { text ->
            update(identity.copy(instructions = text))
            historyOpen = false
        })
    }
    if (discard) {
        ConfirmDialog(
            title = stringResource(R.string.agents_discard_title),
            text = stringResource(R.string.agents_discard_body),
            confirmLabel = stringResource(R.string.agents_discard_changes),
            dismissLabel = stringResource(R.string.agents_keep_editing),
            onConfirm = onBack,
            onDismiss = { discard = false },
        )
    }
}

@Composable
private fun EditAgentAvatar(
    identity: AgentIdentity,
    busy: Boolean,
    error: UiText?,
    onDismiss: () -> Unit,
    onSelect: (String) -> Unit,
    onPickPhoto: () -> Unit,
) {
    var text by rememberSaveable {
        mutableStateOf(identity.avatar.takeUnless { it.startsWith("bot:") || it.startsWith("data:") }.orEmpty())
    }
    val valid = validAvatarText(text)
    ReiSheet(onDismiss = onDismiss, title = stringResource(R.string.agents_change_avatar)) {
        Column(
            Modifier.verticalScroll(rememberScrollState()).padding(horizontal = 24.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            AgentBotPicker(identity.avatar, enabled = !busy, onSelect = onSelect)
            ReiTextField(
                text, { text = it }, stringResource(R.string.agents_initials_or_emoji),
                supportingText = stringResource(R.string.agents_avatar_text_limit), enabled = !busy,
            )
            FormButton(stringResource(R.string.agents_use_text), { onSelect(text.trim()) }, enabled = valid && !busy, primary = false)
            FormButton(
                stringResource(if (busy) R.string.agents_reading_photo else R.string.agents_choose_photo),
                onPickPhoto, enabled = !busy, primary = false,
            )
            error?.let { Text(it.asString(), color = MaterialTheme.colorScheme.error) }
        }
    }
}

@Composable
private fun InstructionHistory(history: List<InstructionRevision>, onDismiss: () -> Unit, onRestore: (String) -> Unit) {
    var selected by rememberSaveable { mutableIntStateOf(-1) }
    val version = history.getOrNull(selected)
    ReiSheet(onDismiss = onDismiss, title = stringResource(
        if (version == null) R.string.agents_instruction_history else R.string.agents_instruction_preview,
    )) {
        Column(
            Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            if (version == null) {
                Column(Modifier.heightIn(max = 480.dp).verticalScroll(rememberScrollState())) {
                    history.forEachIndexed { index, item ->
                        SettingsRow(
                            title = revisionLabel(item),
                            summary = item.text.take(120).ifBlank { stringResource(R.string.agents_empty_instructions) },
                            onClick = { selected = index }, trailing = { SettingsChevron() },
                        )
                    }
                }
            } else {
                Text(revisionLabel(version), style = MaterialTheme.typography.labelLarge)
                SelectionContainer {
                    Text(
                        version.text.ifBlank { stringResource(R.string.agents_empty_instructions) },
                        Modifier.fillMaxWidth().heightIn(max = 240.dp).verticalScroll(rememberScrollState()),
                    )
                }
                FormButton(stringResource(R.string.agents_restore_draft), { onRestore(version.text) })
                TextButton(onClick = { selected = -1 }) { Text(stringResource(R.string.agents_earlier_versions)) }
            }
        }
    }
}

@Composable
private fun revisionLabel(revision: InstructionRevision): String = stringResource(
    R.string.agents_revision_label, dateTime(revision.at).orEmpty(),
    stringResource(if (revision.author == "agent") R.string.agents_revision_agent else R.string.agents_revision_you),
)

private const val AvatarSize = 128
private const val AvatarImageMax = 65_536

/** Decode only a bounded, oriented thumbnail, then crop and encode it inside the server's limit. */
@Suppress("DEPRECATION")
private fun prepareAvatar(resolver: ContentResolver, uri: Uri): String {
    val bitmap = ImageDecoder.decodeBitmap(ImageDecoder.createSource(resolver, uri)) { decoder, info, _ ->
        val width = info.size.width
        val height = info.size.height
        val scale = minOf(1.0, 1024.0 / maxOf(width, height))
        decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
        decoder.setTargetSize((width * scale).toInt().coerceAtLeast(1), (height * scale).toInt().coerceAtLeast(1))
    }
    val side = minOf(bitmap.width, bitmap.height)
    val cropped = Bitmap.createBitmap(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side)
    val scaled = Bitmap.createScaledBitmap(cropped, AvatarSize, AvatarSize, true)
    val format = if (Build.VERSION.SDK_INT >= 30) Bitmap.CompressFormat.WEBP_LOSSY else Bitmap.CompressFormat.WEBP
    for (quality in listOf(90, 72, 54, 36)) {
        val bytes = ByteArrayOutputStream()
        if (!scaled.compress(format, quality, bytes)) continue
        val data = "data:image/webp;base64," + Base64.encodeToString(bytes.toByteArray(), Base64.NO_WRAP)
        if (data.length <= AvatarImageMax) return data
    }
    error("Avatar image could not be encoded.")
}
