package dev.rei.android.feature.chat

import androidx.annotation.StringRes
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import dev.rei.android.R
import dev.rei.android.data.KnowledgeNode
import dev.rei.android.data.ReiApi
import dev.rei.android.data.SpaceSummary
import dev.rei.android.data.knowledgeTree
import dev.rei.android.data.objects
import dev.rei.android.data.optionalString
import dev.rei.android.data.session
import dev.rei.android.data.spaces
import dev.rei.android.data.suspendRunCatching
import dev.rei.android.feature.agents.AgentAccess
import dev.rei.android.feature.agents.AgentCapability
import dev.rei.android.feature.agents.KnowledgeScopeTree
import dev.rei.android.feature.agents.agentAccess
import dev.rei.android.feature.settings.connectorList
import dev.rei.android.ui.components.ReiSheet
import dev.rei.android.ui.components.ReiTextField
import dev.rei.android.ui.components.SettingsRow
import dev.rei.android.ui.components.StatusBanner
import dev.rei.android.ui.components.StatusKind
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope

enum class ContextKind(val wire: String, @StringRes val label: Int) {
    Knowledge("page", R.string.composer_context_knowledge),
    Chat("chat", R.string.composer_context_chats),
    Connector("connector", R.string.composer_context_connectors),
    Space("space", R.string.composer_context_spaces),
}

data class ContextChoice(val kind: ContextKind, val id: String, val title: String, val detail: String = "", val available: Boolean = true)

internal data class ComposerContext(val choices: List<ContextChoice>, val unavailable: Set<ContextKind>)

internal suspend fun ReiApi.contextAgentAccess(): Map<String, AgentAccess> =
    request("GET", listOf("api", "agents")).objects("agents").mapNotNull { agent ->
        agent.optionalString("id")?.let { it to agent.agentAccess() }
    }.toMap()

internal class ContextKnowledgeScope(nodes: List<KnowledgeNode>) {
    private val tree = KnowledgeScopeTree(nodes)

    fun canRead(access: AgentAccess, id: String): Boolean =
        access[AgentCapability.Knowledge] != "off" && tree.byId[id] != null &&
            (access.knowledgeFolders?.let { roots -> id in roots || tree.inheritedFrom(id, roots) != null } != false)
}

/** Active Spaces the agent may use as context; null scope means every Space, empty scope means none. */
internal fun contextSpaceChoices(spaces: List<SpaceSummary>, access: AgentAccess): List<ContextChoice> {
    if (access[AgentCapability.Spaces] == "off") return emptyList()
    val allowed = access.spaceIds
    return spaces.filter { allowed == null || it.id in allowed }
        .map { ContextChoice(ContextKind.Space, it.id, it.title, it.description) }
}

internal suspend fun ReiApi.composerContext(agentId: String, chatId: String): ComposerContext = coroutineScope {
    val access = requireNotNull(contextAgentAccess()[agentId])
    val pages = async {
        if (access[AgentCapability.Knowledge] == "off") Result.success(emptyList())
        else suspendRunCatching {
            val tree = knowledgeTree()
            val scope = ContextKnowledgeScope(tree)
            tree.filter { scope.canRead(access, it.id) }.map { ContextChoice(ContextKind.Knowledge, it.id, it.title, it.description) }
        }
    }
    val chats = async {
        val visibility = access[AgentCapability.ChatHistory]
        if (visibility == "off") Result.success(emptyList())
        else suspendRunCatching {
            request("GET", listOf("api", "sessions")).objects("sessions").map { it.session() }
                .filter { it.id != chatId && (visibility != "own" || it.agentId == agentId) }
                .map { ContextChoice(ContextKind.Chat, it.id, it.title) }
        }
    }
    val connectors = async {
        suspendRunCatching {
            connectorList(request("GET", listOf("api", "connectors")))
                .filter { access.connectors?.contains(it.id) != false }
                .map { ContextChoice(ContextKind.Connector, it.id, it.name, available = it.status == "connected" && it.pluginEnabled) }
        }
    }
    val spaceChoices = async {
        if (access[AgentCapability.Spaces] == "off") Result.success(emptyList())
        else suspendRunCatching { contextSpaceChoices(spaces("active").spaces, access) }
    }
    val sources = mapOf(
        ContextKind.Knowledge to pages.await(), ContextKind.Chat to chats.await(),
        ContextKind.Connector to connectors.await(), ContextKind.Space to spaceChoices.await(),
    )
    ComposerContext(sources.values.flatMap { it.getOrDefault(emptyList()) }, sources.filterValues { it.isFailure }.keys)
}

internal fun List<ContextChoice>.matchingContext(query: String, kind: ContextKind? = null): List<ContextChoice> =
    filter { (kind == null || it.kind == kind) && (it.title.contains(query, true) || it.detail.contains(query, true)) }

@Composable
internal fun ContextPicker(
    choices: List<ContextChoice>, unavailable: Set<ContextKind>, loading: Boolean, error: String?,
    onRetry: () -> Unit, onChoose: (ContextChoice) -> Unit, onClose: () -> Unit,
) {
    var kind by rememberSaveable { mutableStateOf(ContextKind.Knowledge) }
    var query by rememberSaveable { mutableStateOf("") }
    ReiSheet(onDismiss = onClose, title = stringResource(R.string.composer_add_context)) {
        Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                ContextKind.entries.forEach { option ->
                    FilterChip(kind == option, onClick = { kind = option }, label = { Text(stringResource(option.label)) })
                }
            }
            ReiTextField(query, { query = it }, stringResource(R.string.composer_search_context))
            val matches = choices.matchingContext(query.trim(), kind)
            val problem = error ?: stringResource(R.string.composer_context_unavailable).takeIf { kind in unavailable }
            if (problem != null) StatusBanner(problem, kind = StatusKind.Error,
                actionLabel = stringResource(R.string.common_try_again), onAction = onRetry)
            if (loading) Text(stringResource(R.string.composer_context_loading))
            else if (matches.isEmpty() && problem == null) Text(stringResource(R.string.composer_no_context))
            LazyColumn(Modifier.heightIn(max = 370.dp)) {
                items(matches, key = { it.id }) { match ->
                    SettingsRow(
                        match.title,
                        summary = if (!match.available) stringResource(R.string.composer_reference_unavailable) else match.detail.ifBlank { null },
                        onClick = if (match.available) ({ onChoose(match) }) else null,
                    )
                }
            }
        }
    }
}
