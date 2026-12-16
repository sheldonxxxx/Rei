package dev.rei.android.feature.agents

import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.Checkbox
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import dev.rei.android.R
import dev.rei.android.data.ReiApi
import dev.rei.android.feature.settings.Choice
import dev.rei.android.feature.settings.ChoiceRow
import dev.rei.android.feature.settings.connectorList
import dev.rei.android.feature.settings.rememberResource
import dev.rei.android.ui.UiText
import dev.rei.android.ui.components.SettingsChevron
import dev.rei.android.ui.components.SettingsGroup
import dev.rei.android.ui.components.SettingsRow
import dev.rei.android.ui.components.SettingsSwitchRow
import dev.rei.android.ui.components.StatusBanner
import dev.rei.android.ui.components.StatusKind
import dev.rei.android.ui.icons.ReiIcons

private fun choices(vararg options: Pair<String, Int>) =
    options.map { (wire, label) -> Choice(wire, UiText.Resource(label)) }

private val dataOptions = choices(
    "off" to R.string.agents_access_off, "read" to R.string.agents_access_read, "read_write" to R.string.agents_access_write,
)
private val networkOptions = choices(
    "block" to R.string.agents_network_block, "whitelist" to R.string.agents_network_whitelist, "any" to R.string.agents_network_any,
)
private val triggerOptions = choices(
    "off" to R.string.agents_access_off, "own" to R.string.agents_triggers_own, "all" to R.string.agents_triggers_all,
)
private val delegationOptions = choices(
    "off" to R.string.agents_access_off, "own" to R.string.agents_workers_own, "all" to R.string.agents_workers_all,
)
private val historyOptions = choices(
    "off" to R.string.agents_access_off, "own" to R.string.agents_history_own, "all" to R.string.agents_history_all,
)

@Composable
internal fun AgentSectionLinks(access: AgentAccess, enabled: Boolean, open: (AgentSettingsSection) -> Unit) {
    val tools = AgentCapability.entries.filter { it.toggle || it == AgentCapability.Library }
    val toolCount = tools.count { if (it.toggle) access[it] == "true" else access[it] != "off" }
    val knowledge = when {
        access[AgentCapability.Knowledge] == "off" -> stringResource(R.string.agents_summary_knowledge_off)
        else -> stringResource(
            R.string.agents_summary_knowledge_scope,
            stringResource(if (access[AgentCapability.Knowledge] == "read") R.string.agents_access_read else R.string.agents_access_write),
            stringResource(when {
                access.knowledgeFolders == null -> R.string.agents_all_folders
                access.knowledgeFolders.isEmpty() -> R.string.agents_summary_no_folders
                else -> R.string.agents_selected_folders
            }),
        )
    }
    val spaces = when {
        access[AgentCapability.Spaces] == "off" -> stringResource(R.string.agents_summary_spaces_off)
        else -> stringResource(
            R.string.agents_summary_spaces_scope,
            stringResource(if (access[AgentCapability.Spaces] == "read") R.string.agents_access_read else R.string.agents_access_write),
            stringResource(when {
                access.spaceIds == null -> R.string.agents_all_spaces
                access.spaceIds.isEmpty() -> R.string.agents_summary_no_spaces
                else -> R.string.agents_selected_spaces
            }),
        )
    }
    val context = knowledge + "\n" + spaces
    val automation = triggerOptions.firstOrNull { it.value == access[AgentCapability.Triggers] }?.label?.asString().orEmpty()
    val connectors = connectorScopeSummary(access.connectors)
    SettingsGroup(title = stringResource(R.string.agents_access_group)) {
        SettingsRow(
            stringResource(R.string.agents_tools),
            icon = ReiIcons.Wrench, summary = stringResource(R.string.agents_tools_summary, toolCount, tools.size),
            onClick = if (enabled) ({ open(AgentSettingsSection.Tools) }) else null,
            dividerBelow = true, trailing = { SettingsChevron() },
        )
        SettingsRow(
            stringResource(R.string.agents_context_data), icon = ReiIcons.Memory, summary = context,
            onClick = if (enabled) ({ open(AgentSettingsSection.Context) }) else null,
            dividerBelow = true, trailing = { SettingsChevron() },
        )
        SettingsRow(
            stringResource(R.string.agents_automation), icon = ReiIcons.Clock, summary = automation,
            onClick = if (enabled) ({ open(AgentSettingsSection.Automation) }) else null,
            dividerBelow = true, trailing = { SettingsChevron() },
        )
        SettingsRow(
            stringResource(R.string.agents_connectors), icon = ReiIcons.Globe, summary = connectors,
            onClick = if (enabled) ({ open(AgentSettingsSection.Connectors) }) else null,
            trailing = { SettingsChevron() },
        )
    }
}

@Composable
internal fun AgentTools(access: AgentAccess, enabled: Boolean, update: (AgentAccess) -> Unit) {
    val sandboxOn = access[AgentCapability.Sandbox] == "true"
    SettingsGroup {
        CapabilitySwitch(AgentCapability.Sandbox, R.string.agents_tool_sandbox,
            if (sandboxOn) R.string.agents_tool_sandbox_help else R.string.agents_tool_sandbox_off,
            access, enabled, update, dividerBelow = true)
        if (sandboxOn) ChoiceRow(
            stringResource(R.string.agents_network), access.networkMode, networkOptions,
            { update(access.copy(networkMode = it)) },
            summary = stringResource(when (access.networkMode) {
                "any" -> R.string.agents_network_any_help
                "whitelist" -> R.string.agents_network_whitelist_help
                else -> R.string.agents_network_block_help
            }), enabled = enabled, dividerBelow = true,
        )
        CapabilitySwitch(AgentCapability.Web, R.string.agents_tool_web, R.string.agents_tool_web_help,
            access, enabled, update, dividerBelow = true)
        CapabilitySwitch(AgentCapability.Browser, R.string.agents_tool_browser, R.string.agents_tool_browser_help,
            access, enabled, update, dividerBelow = true)
        CapabilityChoice(AgentCapability.Library, R.string.agents_tool_library, dataOptions,
            when (access[AgentCapability.Library]) {
                "off" -> R.string.agents_library_off_help
                "read" -> R.string.agents_library_read_help
                else -> R.string.agents_library_write_help
            }, access, enabled, update, dividerBelow = true)
        CapabilitySwitch(AgentCapability.Images, R.string.agents_tool_images, R.string.agents_tool_images_help,
            access, enabled, update)
    }
}

@Composable
internal fun AgentContextData(
    access: AgentAccess,
    enabled: Boolean,
    update: (AgentAccess) -> Unit,
    openFolders: () -> Unit,
    openSpaces: () -> Unit,
) {
    val knowledgeEnabled = access[AgentCapability.Knowledge] != "off"
    SettingsGroup {
        CapabilityChoice(AgentCapability.Knowledge, R.string.agents_knowledge_access, dataOptions,
            when (access[AgentCapability.Knowledge]) {
                "off" -> R.string.agents_knowledge_off_help
                "read" -> R.string.agents_knowledge_read_help
                else -> R.string.agents_knowledge_write_help
            }, access, enabled, update, dividerBelow = knowledgeEnabled)
        if (knowledgeEnabled) {
            val folders = access.knowledgeFolders
            ChoiceRow(
                stringResource(R.string.agents_knowledge_scope), if (folders == null) "all" else "selected",
                choices("all" to R.string.agents_all_knowledge, "selected" to R.string.agents_selected_folders),
                { update(access.copy(knowledgeFolders = if (it == "all") null else emptySet())) },
                summary = stringResource(if (folders == null) R.string.agents_all_knowledge_help else R.string.agents_selected_knowledge_help),
                enabled = enabled, dividerBelow = folders != null,
            )
            if (folders != null) {
                SettingsRow(
                    stringResource(R.string.agents_choose_folders), icon = ReiIcons.Folder,
                    summary = if (folders.isEmpty()) stringResource(R.string.agents_empty_knowledge_selection)
                    else pluralStringResource(R.plurals.agents_folders_selected, folders.size, folders.size),
                    onClick = openFolders.takeIf { enabled }, trailing = { SettingsChevron() },
                )
            }
        }
    }
    val spacesEnabled = access[AgentCapability.Spaces] != "off"
    SettingsGroup {
        CapabilityChoice(AgentCapability.Spaces, R.string.agents_spaces_access, dataOptions,
            when (access[AgentCapability.Spaces]) {
                "off" -> R.string.agents_spaces_off_help
                "read" -> R.string.agents_spaces_read_help
                else -> R.string.agents_spaces_write_help
            }, access, enabled, update, dividerBelow = spacesEnabled)
        if (spacesEnabled) {
            val spaces = access.spaceIds
            ChoiceRow(
                stringResource(R.string.agents_spaces_scope), if (spaces == null) "all" else "selected",
                choices("all" to R.string.agents_all_spaces, "selected" to R.string.agents_selected_spaces),
                { update(access.copy(spaceIds = if (it == "all") null else emptySet())) },
                summary = stringResource(if (spaces == null) R.string.agents_all_spaces_help else R.string.agents_selected_spaces_help),
                enabled = enabled, dividerBelow = spaces != null,
            )
            if (spaces != null) {
                SettingsRow(
                    stringResource(R.string.agents_choose_spaces), icon = ReiIcons.Spaces,
                    summary = if (spaces.isEmpty()) stringResource(R.string.agents_empty_space_selection)
                    else pluralStringResource(R.plurals.agents_spaces_selected, spaces.size, spaces.size),
                    onClick = openSpaces.takeIf { enabled }, trailing = { SettingsChevron() },
                )
            }
        }
    }
    SettingsGroup {
        CapabilityChoice(AgentCapability.Memory, R.string.agents_memory_access, dataOptions,
            when (access[AgentCapability.Memory]) {
                "off" -> R.string.agents_memory_off_help
                "read" -> R.string.agents_memory_read_help
                else -> R.string.agents_memory_write_help
            }, access, enabled, update, dividerBelow = true)
        CapabilityChoice(AgentCapability.ChatHistory, R.string.agents_chat_history, historyOptions,
            when (access[AgentCapability.ChatHistory]) {
                "off" -> R.string.agents_history_off_help
                "own" -> R.string.agents_history_own_help
                else -> R.string.agents_history_all_help
            }, access, enabled, update)
    }
}

@Composable
internal fun AgentAutomation(access: AgentAccess, enabled: Boolean, update: (AgentAccess) -> Unit, openTriggers: () -> Unit) {
    SettingsGroup {
        CapabilityChoice(AgentCapability.Triggers, R.string.agents_trigger_access, triggerOptions,
            when (access[AgentCapability.Triggers]) {
                "off" -> R.string.agents_trigger_off_help
                "all" -> R.string.agents_trigger_all_help
                else -> R.string.agents_trigger_own_help
            }, access, enabled, update, dividerBelow = true)
        CapabilityChoice(AgentCapability.Delegation, R.string.agents_worker_access, delegationOptions,
            when (access[AgentCapability.Delegation]) {
                "off" -> R.string.agents_workers_off_help
                "own" -> R.string.agents_workers_own_help
                else -> R.string.agents_workers_all_help
            }, access, enabled, update)
    }
    SettingsGroup {
        SettingsRow(
            stringResource(R.string.activity_manage_triggers), icon = ReiIcons.Clock,
            summary = stringResource(R.string.agents_manage_triggers_help),
            onClick = openTriggers.takeIf { enabled }, trailing = { SettingsChevron() },
        )
    }
}

@Composable
internal fun AgentConnectors(api: ReiApi, access: AgentAccess, enabled: Boolean, update: (AgentAccess) -> Unit) {
    val selected = access.connectors
    SettingsGroup {
        ChoiceRow(
            stringResource(R.string.agents_usable_connectors), if (selected == null) "all" else "selected",
            choices("all" to R.string.agents_all_connectors, "selected" to R.string.agents_selected_connectors),
            { update(access.copy(connectors = if (it == "all") null else emptySet())) },
            summary = stringResource(if (selected == null) R.string.agents_all_connectors_help else R.string.agents_selected_connectors_help),
            enabled = enabled,
        )
    }
    if (selected == null) return
    val catalog = rememberResource("agent.access.connectors", api) { connectorList(api.request("GET", listOf("api", "connectors"))) }
    val connectors = catalog.value
    val error = catalog.error
    when {
        error != null -> StatusBanner(
            error.asString(), kind = StatusKind.Error, actionLabel = stringResource(R.string.common_try_again),
            onAction = catalog::reload,
        )
        connectors == null -> Text(stringResource(R.string.agents_loading_connectors))
        else -> {
            val missing = selected - connectors.map { it.id }.toSet()
            if (connectors.isEmpty()) Text(stringResource(R.string.agents_no_connectors))
            if (connectors.isNotEmpty() || missing.isNotEmpty()) SettingsGroup {
                connectors.forEach { connector ->
                    ScopeCheckboxRow(
                        connector.name, connector.id in selected, enabled,
                        summary = if (connector.status != "connected" || !connector.pluginEnabled)
                            stringResource(R.string.agents_connector_unavailable) else null,
                        change = { checked -> update(access.copy(connectors = if (checked) selected + connector.id else selected - connector.id)) },
                    )
                }
                missing.forEach { id ->
                    ScopeCheckboxRow(
                        stringResource(R.string.agents_missing_connector), true, enabled, id,
                        change = { update(access.copy(connectors = selected - id)) },
                    )
                }
            }
        }
    }
}

@Composable
private fun connectorScopeSummary(scope: Set<String>?): String = when {
    scope == null -> stringResource(R.string.agents_all_connectors)
    scope.isEmpty() -> stringResource(R.string.agents_empty_connectors_selection)
    else -> pluralStringResource(R.plurals.agents_connectors_selected, scope.size, scope.size)
}

@Composable
private fun CapabilitySwitch(
    capability: AgentCapability, label: Int, help: Int, access: AgentAccess, enabled: Boolean,
    update: (AgentAccess) -> Unit, dividerBelow: Boolean = false,
) {
    SettingsSwitchRow(
        stringResource(label), access[capability] == "true", { update(access.update(capability, it.toString())) },
        summary = stringResource(help), enabled = enabled, dividerBelow = dividerBelow,
    )
}

@Composable
private fun CapabilityChoice(
    capability: AgentCapability, label: Int, options: List<Choice>, help: Int, access: AgentAccess, enabled: Boolean,
    update: (AgentAccess) -> Unit, dividerBelow: Boolean = false,
) {
    ChoiceRow(
        stringResource(label), access[capability], options, { update(access.update(capability, it)) },
        summary = stringResource(help), enabled = enabled, dividerBelow = dividerBelow,
    )
}

@Composable
internal fun ScopeCheckboxRow(
    title: String, checked: Boolean, enabled: Boolean, summary: String?, change: (Boolean) -> Unit,
    modifier: Modifier = Modifier,
) {
    SettingsRow(title, modifier = modifier.toggleable(checked, enabled = enabled, role = Role.Checkbox, onValueChange = change),
        summary = summary, trailing = {
            Checkbox(checked, onCheckedChange = null, enabled = enabled, modifier = Modifier.clearAndSetSemantics {})
        })
}
