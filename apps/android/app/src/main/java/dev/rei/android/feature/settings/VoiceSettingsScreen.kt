package dev.rei.android.feature.settings

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import dev.rei.android.R
import dev.rei.android.data.AppBehaviorStore
import dev.rei.android.data.ReiApi
import dev.rei.android.feature.chat.LocalVoiceAvailability
import dev.rei.android.feature.chat.LocalVoiceEngine
import dev.rei.android.feature.chat.VoiceSettingsModel
import dev.rei.android.feature.chat.parseVoiceSettings
import dev.rei.android.feature.chat.voiceSettingsBody
import dev.rei.android.ui.UiText
import dev.rei.android.ui.components.ReiIconButton
import dev.rei.android.ui.components.ReiTextField
import dev.rei.android.ui.components.SettingsGroup
import dev.rei.android.ui.components.SettingsRow
import dev.rei.android.ui.components.SettingsSwitchRow
import dev.rei.android.ui.icons.ReiIcons
import dev.rei.android.ui.theme.ReiShapes
import dev.rei.android.ui.theme.ReiTheme

/** Settings -> Providers -> Voice input: per-device on-device STT toggle and synced dictation defaults. */
@Composable
internal fun VoiceSettingsScreen(api: ReiApi, onBack: () -> Unit) {
    val context = LocalContext.current
    val behaviorStore = remember(context) { AppBehaviorStore.get(context) }
    val behavior by behaviorStore.state.collectAsStateWithLifecycle()
    val availability = remember(context) { LocalVoiceEngine.availability(context) }

    val writes = rememberWrites()
    val loaded = rememberResource("providers.voice", api) {
        parseVoiceSettings(api.request("GET", listOf("api", "settings", "voice")))
    }
    var edited by rememberSettingsState<VoiceSettingsModel?>("providers.voice.edited") { null }
    var newTerm by rememberSettingsState("providers.voice.newTerm") { "" }
    var saved by remember { mutableStateOf(false) }

    val current = edited ?: loaded.value
    fun update(next: VoiceSettingsModel) {
        edited = next
        saved = false
    }
    fun addTerm(model: VoiceSettingsModel) {
        val trimmed = newTerm.trim().take(64)
        if (trimmed.isEmpty()) return
        newTerm = ""
        if (model.vocabulary.any { it.equals(trimmed, ignoreCase = true) }) return
        update(model.copy(vocabulary = model.vocabulary + trimmed))
    }

    SubScreen(
        stringResource(R.string.settings_providers_section_voice),
        onBack,
        busy = writes.busy || loaded.loading,
        error = writes.error ?: loaded.error,
        onRetry = loaded::reload,
    ) {
        SettingsGroup(title = stringResource(R.string.settings_voice_device_group)) {
            SettingsSwitchRow(
                title = stringResource(R.string.settings_voice_local_toggle),
                checked = behavior.useLocalVoice,
                onCheckedChange = behaviorStore::setUseLocalVoice,
                icon = ReiIcons.Mic,
                summary = stringResource(availability.messageRes),
                enabled = availability == LocalVoiceAvailability.Available || behavior.useLocalVoice,
            )
        }

        if (current != null) {
            val busy = writes.busy
            val serverModels = loaded.value?.models.orEmpty()
            val knownIds = serverModels.mapTo(HashSet()) { it.id }
            val liveLabel = stringResource(R.string.settings_voice_model_live)
            val batchLabel = stringResource(R.string.settings_voice_model_batch)
            val modelChoices = buildList {
                add(Choice("", UiText.Resource(R.string.settings_voice_model_auto)))
                val selectedId = current.voiceModel.orEmpty()
                if (selectedId.isNotEmpty() && selectedId !in knownIds) {
                    add(Choice(selectedId, UiText.Resource(R.string.settings_voice_model_missing, selectedId)))
                }
                for (item in serverModels) {
                    val kind = if (item.streaming) liveLabel else batchLabel
                    add(Choice(item.id, "${item.providerName} · ${item.model} ($kind)"))
                }
            }

            FormGroup(
                title = stringResource(R.string.settings_voice_defaults_group),
                note = stringResource(R.string.settings_voice_defaults_note),
            ) {
                ChoiceRow(
                    title = stringResource(R.string.settings_voice_model),
                    selected = current.voiceModel.orEmpty(),
                    choices = modelChoices,
                    onSelect = { id -> update(current.copy(voiceModel = id.ifEmpty { null })) },
                    enabled = !busy,
                    dividerBelow = true,
                )
                if (serverModels.isEmpty()) {
                    SettingsRow(stringResource(R.string.settings_voice_no_models))
                }
                ChoiceRow(
                    title = stringResource(R.string.settings_voice_style),
                    selected = current.mode,
                    choices = listOf(
                        Choice("smart", UiText.Resource(R.string.settings_voice_style_smart)),
                        Choice("verbatim", UiText.Resource(R.string.settings_voice_style_verbatim)),
                    ),
                    onSelect = { mode -> update(current.copy(mode = mode)) },
                    enabled = !busy,
                    dividerBelow = true,
                )
                ReiTextField(
                    value = current.language,
                    onValueChange = { update(current.copy(language = it)) },
                    label = stringResource(R.string.settings_voice_language),
                    placeholder = stringResource(R.string.settings_voice_language_placeholder),
                    enabled = !busy,
                )
                Text(stringResource(R.string.settings_voice_glossary), style = MaterialTheme.typography.labelLarge)
                if (current.vocabulary.isNotEmpty()) {
                    FlowRow(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        current.vocabulary.forEach { term ->
                            Surface(
                                shape = ReiShapes.Pill,
                                color = ReiTheme.colors.muted,
                                border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                            ) {
                                Row(
                                    modifier = Modifier.padding(start = 12.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                                ) {
                                    Text(term, style = MaterialTheme.typography.labelLarge)
                                    ReiIconButton(
                                        ReiIcons.Close,
                                        stringResource(R.string.settings_voice_glossary_remove_cd, term),
                                        { update(current.copy(vocabulary = current.vocabulary - term)) },
                                        enabled = !busy,
                                        iconSize = 16.dp,
                                    )
                                }
                            }
                        }
                    }
                }
                ReiTextField(
                    value = newTerm,
                    onValueChange = { newTerm = it },
                    label = stringResource(R.string.settings_voice_glossary_hint),
                    enabled = !busy,
                )
                FormButton(
                    stringResource(R.string.settings_voice_glossary_add),
                    primary = false,
                    enabled = !busy && newTerm.isNotBlank(),
                    onClick = { addTerm(current) },
                )
                SettingsSwitchRow(
                    title = stringResource(R.string.settings_voice_auto_send),
                    checked = current.autoSend,
                    onCheckedChange = { update(current.copy(autoSend = it)) },
                    enabled = !busy,
                )
                if (saved) {
                    Text(
                        stringResource(R.string.settings_voice_saved),
                        color = MaterialTheme.colorScheme.primary,
                        style = MaterialTheme.typography.bodyMedium,
                    )
                }
                FormButton(
                    stringResource(R.string.common_save),
                    enabled = !busy && edited != null,
                    onClick = {
                        saved = false
                        writes.run({ saved = true }) {
                            val body = voiceSettingsBody(
                                voiceModel = current.voiceModel,
                                mode = current.mode,
                                language = current.language,
                                vocabulary = current.vocabulary,
                                autoSend = current.autoSend,
                            )
                            val updated = parseVoiceSettings(
                                api.request("PUT", listOf("api", "settings", "voice"), body),
                            )
                            loaded.set(updated)
                            edited = null
                        }
                    },
                )
            }
        }
    }
}
