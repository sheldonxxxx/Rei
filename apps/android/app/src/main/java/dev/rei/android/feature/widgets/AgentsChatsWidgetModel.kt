package dev.rei.android.feature.widgets

import dev.rei.android.data.ChatAgent
import dev.rei.android.data.Session
import kotlinx.serialization.Serializable

@Serializable
enum class AgentsChatsMode {
    Both,
    AgentsOnly,
    ChatsOnly,
}

data class WidgetAgentItem(
    val id: String,
    val name: String,
    val avatar: String,
    val unreadCount: Int,
    val hasAttention: Boolean,
)

data class WidgetChatItem(
    val id: String,
    val title: String,
    val agentName: String,
    val preview: String?,
    val unread: Int,
    val pinned: Boolean,
    val updatedAt: Long,
)

data class AgentsChatsSnapshot(
    val agents: List<WidgetAgentItem>,
    val chats: List<WidgetChatItem>,
)

/**
 * Builds the dock snapshot for agents and pinned/recent chats from cached catalog records.
 * Previews are redacted to null unless [showPreviews] is explicitly enabled.
 */
fun buildAgentsChatsSnapshot(
    agents: List<ChatAgent>,
    sessions: List<Session>,
    showPreviews: Boolean,
    maxAgents: Int = 4,
    maxChats: Int = 4,
): AgentsChatsSnapshot {
    val unreadByAgent = HashMap<String, Int>()
    val attentionAgents = HashSet<String>()
    for (session in sessions) {
        if (session.unread > 0) {
            unreadByAgent[session.agentId] = (unreadByAgent[session.agentId] ?: 0) + session.unread
        }
        if (session.pendingApprovals > 0 || session.takeoverPending) {
            attentionAgents += session.agentId
        }
    }

    val agentItems = agents
        .sortedWith(
            compareByDescending<ChatAgent> { it.id in attentionAgents }
                .thenByDescending { unreadByAgent[it.id] ?: 0 }
                .thenBy { it.name.lowercase() },
        )
        .take(maxAgents)
        .map { agent ->
            WidgetAgentItem(
                id = agent.id,
                name = agent.name.ifBlank { "Agent" },
                avatar = agent.avatar,
                unreadCount = unreadByAgent[agent.id] ?: 0,
                hasAttention = agent.id in attentionAgents,
            )
        }

    val agentNameById = agents.associate { it.id to it.name }
    val nonHomeVisible = sessions.filter { !it.hideInList && it.origin != "home" }
    val chatSource = if (nonHomeVisible.isNotEmpty()) nonHomeVisible else sessions.filter { !it.hideInList }
    val chatItems = chatSource
        .sortedWith(compareByDescending<Session> { it.pinned }.thenByDescending { it.updatedAt })
        .take(maxChats)
        .map { session ->
            val cleanPreview = if (showPreviews) {
                session.preview.replace(Regex("\\s+"), " ").trim().takeIf { it.isNotEmpty() }?.take(80)
            } else {
                null
            }
            WidgetChatItem(
                id = session.id,
                title = session.title.ifBlank { "Chat" },
                agentName = agentNameById[session.agentId].orEmpty(),
                preview = cleanPreview,
                unread = session.unread,
                pinned = session.pinned,
                updatedAt = session.updatedAt,
            )
        }

    return AgentsChatsSnapshot(agents = agentItems, chats = chatItems)
}
