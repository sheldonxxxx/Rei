package dev.rei.android.feature.settings

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import dev.rei.android.R
import dev.rei.android.data.ReiApi
import dev.rei.android.data.api.BehaviorSettingsResponse
import dev.rei.android.data.api.ContextSettings
import dev.rei.android.data.api.ModelDeadlines
import dev.rei.android.data.api.ModelSettings
import dev.rei.android.data.decodeApi
import dev.rei.android.ui.UiText
import dev.rei.android.ui.components.SettingsSwitchRow
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** Everything the page loads: the three settings documents the draft is made from. */
private data class RuntimeData(val context: ContextSettings, val behavior: BehaviorSettingsResponse, val deadlines: ModelDeadlines) {
    val sections get() = runtimeSections(context, behavior)
    fun draft() = runtimeDraft(context, behavior, deadlines)
}

private suspend fun loadRuntime(api: ReiApi) = RuntimeData(
    context = api.request("GET", listOf("api", "settings", "context")).decodeApi<ContextSettings>(),
    behavior = api.request("GET", listOf("api", "settings", "behavior")).decodeApi<BehaviorSettingsResponse>(),
    deadlines = api.request("GET", listOf("api", "settings", "models")).decodeApi<ModelSettings>().deadlines,
)

/**
 * Runtime: summaries and memory, run limits, retries and timeouts, and tool search. One draft spans the three tabs and
 * saves together; reset restores every default.
 */
@Composable
fun RuntimeScreen(api: ReiApi, onBack: () -> Unit) {
    val writes = rememberWrites()
    val data = rememberResource("runtime", api) { loadRuntime(api) }
    var tab by rememberSaveable { mutableStateOf(RuntimeTab.Context) }
    var edited by rememberSettingsState<RuntimeDraft?>("runtime.edited") { null }
    var problem by remember { mutableStateOf<UiText?>(null) }
    var saved by remember { mutableStateOf(false) }
    val loaded = data.value
    SubScreen(stringResource(R.string.settings_page_runtime), onBack, busy = writes.busy || data.loading, error = problem ?: writes.error ?: data.error, onRetry = data::reload) {
        val current = edited ?: remember(loaded) { loaded?.draft() }
        if (loaded != null && current != null) {
            Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                RuntimeTab.entries.forEach { FilterChip(tab == it, { tab = it }, { Text(stringResource(it.labelRes)) }) }
            }
            loaded.sections.filter { it.tab == tab }.forEach { section ->
                FormGroup(title = section.title.asString(), note = section.blurb.asString()) {
                    section.switches.forEach { (flag, label) ->
                        SettingsSwitchRow(
                            label.asString(), current.flags[flag] ?: DefaultFlags.getValue(flag),
                            { on -> edited = current.copy(flags = current.flags + (flag to on)); saved = false },
                            enabled = !writes.busy,
                        )
                    }
                    section.fields.forEach { field ->
                        NumberField(
                            current.texts[field.key].orEmpty(),
                            { text -> edited = current.copy(texts = current.texts + (field.key to text)); saved = false },
                            field.label.asString(),
                            supportingText = stringResource(R.string.settings_runtime_field_help_default, field.help.asString(), field.defaultText.asString()),
                            enabled = !writes.busy,
                            allowNegative = field.min < 0,
                        )
                    }
                }
            }
            FormGroup(note = if (saved) stringResource(R.string.settings_runtime_saved) else null) {
                FormButton(stringResource(R.string.settings_runtime_save), enabled = !writes.busy, onClick = {
                    when (val save = runtimeSave(loaded.sections, current, loaded.deadlines)) {
                        is RuntimeSave.Invalid -> { tab = save.tab; problem = save.message }
                        is RuntimeSave.Ready -> {
                            problem = null
                            writes.run({ saved = true }) {
                                api.request("PUT", listOf("api", "settings", "context"), save.context)
                                api.request("PUT", listOf("api", "settings", "behavior"), save.behavior)
                                if (save.timeouts != null) api.request("PUT", listOf("api", "settings", "models"), buildJsonObject { put("deadlines", save.timeouts) })
                                if (data.refresh()) edited = null
                            }
                        }
                    }
                })
                FormButton(stringResource(R.string.settings_runtime_reset), primary = false, enabled = !writes.busy, onClick = {
                    problem = null
                    writes.run({ saved = true }) {
                        api.request("PUT", listOf("api", "settings", "context"), buildJsonObject { put("compaction", JsonNull); put("home", JsonNull) })
                        api.request("PUT", listOf("api", "settings", "behavior"), runtimeResetBehavior(loaded.behavior))
                        api.request("PUT", listOf("api", "settings", "models"), buildJsonObject { put("deadlines", runtimeResetDeadlines()) })
                        edited = null
                        data.refresh()
                    }
                })
            }
        }
    }
}
