package dev.rei.android.feature.knowledge

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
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
import dev.rei.android.data.ChatAgent
import dev.rei.android.data.KnowledgePageData
import dev.rei.android.data.ReiApi
import dev.rei.android.data.knowledgeTree
import dev.rei.android.feature.chat.ContextKnowledgeScope
import dev.rei.android.feature.chat.contextAgentAccess
import dev.rei.android.feature.settings.rememberResource
import dev.rei.android.ui.components.ReiSheet
import dev.rei.android.ui.components.ReiTextField
import dev.rei.android.ui.components.StatusBanner
import dev.rei.android.ui.components.StatusKind
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope

@Composable
internal fun AskKnowledgeSheet(
    api: ReiApi, page: KnowledgePageData, agents: List<ChatAgent>, activeAgentId: String?, vm: KnowledgePageViewModel,
    onOpened: (String) -> Unit, onClose: () -> Unit,
) {
    var selectedId by rememberSaveable(page.id) { mutableStateOf(vm.pendingAskAgent ?: activeAgentId) }
    var question by rememberSaveable(page.id) { mutableStateOf(vm.pendingAskQuestion) }
    var agentMenu by remember { mutableStateOf(false) }
    val selected = agents.firstOrNull { it.id == selectedId } ?: agents.firstOrNull()
    val resource = rememberResource("knowledge.ask.access", api to page.id) {
        coroutineScope {
            val tree = async { ContextKnowledgeScope(api.knowledgeTree()) }
            val access = async { api.contextAgentAccess() }
            val scope = tree.await()
            access.await().mapValues { scope.canRead(it.value, page.id) }
        }
    }
    androidx.compose.runtime.LaunchedEffect(page.id) {
        if (resource.value != null && !resource.loading) resource.reload()
    }
    val writes = rememberKnowledgeWrite()
    val retry = vm.pendingAskAgent != null
    val allowed = selected?.let { resource.value?.get(it.id) == true } == true
    val close = { if (!writes.busy) onClose() }
    ReiSheet(onDismiss = close, title = stringResource(R.string.knowledge_ask)) {
        Column(
            Modifier.fillMaxWidth().heightIn(max = 540.dp).verticalScroll(rememberScrollState()).padding(horizontal = 20.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(stringResource(R.string.knowledge_ask_reference, page.title))
            androidx.compose.foundation.layout.Box {
                OutlinedButton({ agentMenu = true }, enabled = !writes.busy && !retry && agents.isNotEmpty()) {
                    Text(selected?.name?.let { stringResource(R.string.knowledge_ask_agent, it) }
                        ?: stringResource(R.string.knowledge_ask_choose_agent))
                }
                DropdownMenu(agentMenu, onDismissRequest = { agentMenu = false }) {
                    agents.forEach { agent ->
                        DropdownMenuItem(
                            text = { Text(agent.name) },
                            onClick = { selectedId = agent.id; agentMenu = false; writes.error = null },
                        )
                    }
                }
            }
            val problem = resource.error
            if (resource.loading) Text(stringResource(R.string.knowledge_ask_checking))
            else if (problem != null) StatusBanner(problem.asString(), kind = StatusKind.Error,
                actionLabel = stringResource(R.string.common_try_again), onAction = resource::reload)
            else if (!allowed && !retry) StatusBanner(stringResource(R.string.knowledge_ask_no_access), kind = StatusKind.Attention)
            writes.error?.let { StatusBanner(it.asString(), kind = StatusKind.Error) }
            ReiTextField(question, { question = it }, stringResource(R.string.knowledge_ask_question),
                singleLine = false, minLines = 3, maxLines = 7, enabled = !writes.busy && !retry)
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(
                    onClick = {
                        val agent = selected ?: return@Button
                        writes.run { onOpened(vm.askAboutPage(page, agent.id, question)) }
                    },
                    enabled = !writes.busy && selected != null && question.isNotBlank() && (allowed || retry),
                ) {
                    Text(stringResource(when {
                        writes.busy -> R.string.knowledge_ask_sending
                        retry -> R.string.knowledge_ask_retry
                        else -> R.string.knowledge_ask_send
                    }))
                }
                TextButton(close, enabled = !writes.busy) { Text(stringResource(R.string.common_cancel)) }
            }
        }
    }
}
