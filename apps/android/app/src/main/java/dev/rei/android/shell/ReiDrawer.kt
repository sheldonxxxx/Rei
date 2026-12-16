package dev.rei.android.shell

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.rei.android.BuildConfig
import dev.rei.android.R
import dev.rei.android.data.ChatAgent
import dev.rei.android.data.Session
import dev.rei.android.data.SpaceStatus
import dev.rei.android.data.SpaceSummary
import dev.rei.android.data.SpaceViewKind
import dev.rei.android.ui.UiText
import dev.rei.android.ui.components.AgentAvatar
import dev.rei.android.ui.components.ReiIconButton
import dev.rei.android.ui.components.ReiPreviews
import dev.rei.android.ui.components.ReiScreenPreviewSurface
import dev.rei.android.ui.components.ReiWordmark
import dev.rei.android.ui.components.SectionHeader
import dev.rei.android.ui.icons.ReiIcons
import dev.rei.android.ui.theme.ReiShapes
import dev.rei.android.ui.theme.tabular

/** What the drawer can ask for. The shell wires these to navigation and to [ShellViewModel]. */
@Stable
class DrawerActions(
    val onSearch: () -> Unit,
    val onNewChat: () -> Unit,
    val onNavigate: (Destination) -> Unit,
    val onSelectAgent: (ChatAgent) -> Unit,
    val onNewAgent: () -> Unit,
    val onOpenChat: (String) -> Unit,
    val onChatActions: (Session) -> Unit,
    val onShowTriggers: (Boolean) -> Unit,
    val onLoadMore: () -> Unit,
    val onOpenSpace: (String) -> Unit = {},
)

/**
 * The drawer, in the order and words of the web sidebar: header (portrait, "Rei", search), the New chat pill, Library,
 * Knowledge, Background Activity (with its badge), Agents, Chats grouped by date, and the Settings footer with the
 * version. The selected agent and the current destination get the selected background and a visible outline.
 */
@Composable
fun ReiDrawerContent(
    state: DrawerUiState,
    current: Destination,
    actions: DrawerActions,
    modifier: Modifier = Modifier,
) {
    Column(modifier.fillMaxSize()) {
        LazyColumn(Modifier.weight(1f), contentPadding = androidx.compose.foundation.layout.PaddingValues(horizontal = 12.dp)) {
            item(key = "header", contentType = "header") {
                Row(
                    Modifier.fillMaxWidth().heightIn(min = 64.dp).padding(start = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    ReiWordmark(Modifier.weight(1f))
                    ReiIconButton(ReiIcons.Search, stringResource(R.string.drawer_search_chats), actions.onSearch)
                }
            }
            item(key = "new-chat", contentType = "new-chat") {
                FilledTonalButton(
                    onClick = actions.onNewChat,
                    modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(bottom = 4.dp),
                    shape = ReiShapes.Pill,
                ) {
                    Icon(ReiIcons.Compose, contentDescription = null, modifier = Modifier.size(20.dp))
                    Text(stringResource(R.string.drawer_new_chat), Modifier.padding(start = 10.dp).weight(1f), style = MaterialTheme.typography.labelLarge)
                }
            }
            item(key = "nav", contentType = "nav") {
                Column(Modifier.padding(top = 8.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    NavRow(stringResource(R.string.drawer_dest_library), ReiIcons.Library, current == Destination.Library) { actions.onNavigate(Destination.Library) }
                    NavRow(stringResource(R.string.drawer_dest_knowledge), ReiIcons.Knowledge, current == Destination.Knowledge) { actions.onNavigate(Destination.Knowledge) }
                    NavRow(stringResource(R.string.drawer_dest_spaces), ReiIcons.Spaces, current == Destination.Spaces) { actions.onNavigate(Destination.Spaces) }
                    NavRow(stringResource(R.string.drawer_dest_activity), ReiIcons.Activity, current == Destination.Activity, badge = state.attentionCount) {
                        actions.onNavigate(Destination.Activity)
                    }
                }
            }
            if (state.pinnedSpaces.isNotEmpty()) {
                item(key = "pinned-spaces-head", contentType = "pinned-spaces-head") {
                    SectionHeader(stringResource(R.string.drawer_pinned_spaces), Modifier.padding(top = 4.dp))
                }
                items(state.pinnedSpaces, key = { "pinned-space-${it.id}" }, contentType = { "pinned-space" }) { space ->
                    PinnedSpaceRow(
                        space = space,
                        selected = state.openSpaceId == space.id,
                        onClick = { actions.onOpenSpace(space.id) },
                    )
                }
            }
            if (state.agents.isNotEmpty()) {
                item(key = "agents-head", contentType = "agents-head") {
                    SectionHeader(stringResource(R.string.drawer_agents), action = { ReiIconButton(ReiIcons.Plus, stringResource(R.string.drawer_new_agent), actions.onNewAgent) })
                }
                items(state.agents, key = { "agent-${it.id}" }, contentType = { "agent" }) { agent ->
                    AgentRow(
                        agent = agent,
                        selected = current == Destination.Chat && agent.id == state.selectedAgentId,
                        attention = state.attentionSessionIds.contains(agent.homeSessionId),
                        onClick = { actions.onSelectAgent(agent) },
                    )
                }
            }
            item(key = "chats-head", contentType = "chats-head") {
                var menu by remember { mutableStateOf(false) }
                SectionHeader(
                    stringResource(R.string.drawer_chats),
                    Modifier.padding(top = 4.dp),
                    action = {
                        Box {
                            ReiIconButton(ReiIcons.Filter, stringResource(R.string.drawer_filter_chats), { menu = true }, toggled = if (state.showTriggers) true else null)
                            DropdownMenu(menu, { menu = false }) {
                                DropdownMenuItem(
                                    text = { Text(stringResource(if (state.showTriggers) R.string.drawer_hide_triggers else R.string.drawer_show_triggers)) },
                                    leadingIcon = { Icon(ReiIcons.Clock, contentDescription = null) },
                                    onClick = { menu = false; actions.onShowTriggers(!state.showTriggers) },
                                )
                            }
                        }
                    },
                )
            }
            if (state.loaded && state.groups.isEmpty()) {
                item(key = "empty", contentType = "empty") {
                    Text(
                        stringResource(R.string.drawer_no_chats),
                        Modifier.padding(horizontal = 12.dp, vertical = 16.dp),
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
            state.groups.forEach { group ->
                item(key = "group-${group.key}", contentType = "group-header") { SectionHeader(group.label.asString()) }
                items(group.sessions, key = { "chat-${it.id}" }, contentType = { "chat" }) { session ->
                    ChatRow(
                        session = session,
                        selected = session.id == state.openSessionId && current == Destination.Chat,
                        attention = state.attentionSessionIds.contains(session.id) || session.pendingApprovals > 0,
                        onClick = { actions.onOpenChat(session.id) },
                        onLongClick = { actions.onChatActions(session) },
                    )
                }
            }
            if (state.hasMore) {
                item(key = "more", contentType = "more") {
                    LaunchedEffect(state.groups.sumOf { it.sessions.size }) { actions.onLoadMore() }
                    Box(Modifier.fillMaxWidth().padding(16.dp), contentAlignment = Alignment.Center) {
                        CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
                    }
                }
            }
        }
        HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
        Column(Modifier.padding(horizontal = 12.dp, vertical = 8.dp)) {
            NavRow(stringResource(R.string.drawer_dest_settings), ReiIcons.Settings, current == Destination.Settings) { actions.onNavigate(Destination.Settings) }
            Text(
                stringResource(R.string.drawer_version, BuildConfig.VERSION_NAME),
                Modifier.padding(start = 12.dp, top = 4.dp, bottom = 4.dp),
                style = MaterialTheme.typography.bodySmall.tabular(),
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
}

/** One pinned Space in the drawer: view-kind icon, title, and an unread dot paired with a state description. */
@Composable
private fun PinnedSpaceRow(space: SpaceSummary, selected: Boolean, onClick: () -> Unit) {
    val canvas = space.viewKind == SpaceViewKind.Canvas
    val state = listOfNotNull(
        if (canvas) stringResource(R.string.drawer_space_canvas) else null,
        if (space.hasUnreadChanges) stringResource(R.string.drawer_space_updated) else null,
    ).joinToString(", ").ifEmpty { null }
    SelectableRow(selected = selected, onClick = onClick, modifier = Modifier.heightIn(min = 48.dp), stateDescriptionText = state) {
        Icon(
            if (canvas) ReiIcons.Code else ReiIcons.Spaces,
            contentDescription = null,
            modifier = Modifier.size(20.dp),
            tint = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Text(
            space.title,
            Modifier.weight(1f),
            style = MaterialTheme.typography.bodyLarge,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        if (space.hasUnreadChanges) Dot(MaterialTheme.colorScheme.primary)
    }
}

@Composable
private fun NavRow(label: String, icon: ImageVector, selected: Boolean, badge: Int = 0, onClick: () -> Unit) {
    SelectableRow(selected, onClick, Modifier.heightIn(min = 48.dp)) {
        Icon(icon, contentDescription = null, modifier = Modifier.size(22.dp))
        Text(label, Modifier.weight(1f), style = MaterialTheme.typography.bodyLarge, maxLines = 2, overflow = TextOverflow.Ellipsis)
        if (badge > 0) {
            val badgeDesc = pluralStringResource(R.plurals.drawer_badge_needs_you, badge, badge)
            Surface(shape = CircleShape, color = MaterialTheme.colorScheme.onTertiaryContainer, contentColor = MaterialTheme.colorScheme.background) {
                Text(
                    badge.toString(),
                    Modifier.heightIn(min = 20.dp).padding(horizontal = 7.dp).semantics { contentDescription = badgeDesc },
                    style = MaterialTheme.typography.labelMedium.tabular().copy(fontWeight = FontWeight.Bold),
                )
            }
        }
    }
}

@Composable
private fun AgentRow(agent: ChatAgent, selected: Boolean, attention: Boolean, onClick: () -> Unit) {
    SelectableRow(selected, onClick, Modifier.heightIn(min = 48.dp)) {
        AgentAvatar(agent.avatar, size = 28.dp)
        Text(
            agent.name,
            Modifier.weight(1f),
            style = MaterialTheme.typography.bodyLarge.copy(fontWeight = FontWeight.Medium),
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        if (attention) AttentionDot(stringResource(R.string.drawer_needs_attention))
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun ChatRow(session: Session, selected: Boolean, attention: Boolean, onClick: () -> Unit, onLongClick: () -> Unit) {
    val haptics = LocalHapticFeedback.current
    val unread = session.unread > 0 && !selected
    val title = session.title.ifBlank { stringResource(R.string.drawer_untitled_chat) }
    val status = listOfNotNull(
        if (attention) stringResource(R.string.drawer_state_approval) else null,
        if (unread) stringResource(R.string.drawer_state_unread) else null,
        if (session.pinned) stringResource(R.string.drawer_state_pinned) else null,
    ).joinToString(", ")
    SelectableRow(
        selected = selected,
        onClick = onClick,
        modifier = Modifier.heightIn(min = 48.dp),
        stateDescriptionText = status.ifEmpty { null },
        onLongClick = { haptics.performHapticFeedback(HapticFeedbackType.LongPress); onLongClick() },
    ) {
        Text(
            title,
            Modifier.weight(1f),
            style = MaterialTheme.typography.bodyLarge,
            fontWeight = if (unread) FontWeight.Bold else FontWeight.Normal,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        if (session.pinned) Icon(ReiIcons.Pin, contentDescription = null, modifier = Modifier.size(14.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
        if (unread) Dot(MaterialTheme.colorScheme.primary)
        if (attention) AttentionDot()
    }
}

@Composable
private fun AttentionDot(description: String? = null) = Dot(
    MaterialTheme.colorScheme.tertiary,
    if (description != null) Modifier.semantics { contentDescription = description } else Modifier,
)

@Composable
private fun Dot(color: androidx.compose.ui.graphics.Color, modifier: Modifier = Modifier) {
    Box(modifier.size(8.dp).background(color, CircleShape))
}

/** A drawer row: the selected one gets the selected background and a visible outline. */
@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun SelectableRow(
    selected: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    stateDescriptionText: String? = null,
    onLongClick: (() -> Unit)? = null,
    content: @Composable androidx.compose.foundation.layout.RowScope.() -> Unit,
) {
    Surface(
        modifier = modifier.fillMaxWidth(),
        shape = ReiShapes.Pill,
        color = if (selected) MaterialTheme.colorScheme.secondaryContainer else androidx.compose.ui.graphics.Color.Transparent,
        contentColor = MaterialTheme.colorScheme.onSurface,
        border = if (selected) BorderStroke(1.dp, MaterialTheme.colorScheme.outline) else null,
    ) {
        Row(
            Modifier
                .combinedClickable(role = Role.Button, onClick = onClick, onLongClick = onLongClick)
                .semantics(mergeDescendants = true) {
                    this.selected = selected
                    if (stateDescriptionText != null) stateDescription = stateDescriptionText
                }
                .padding(horizontal = 14.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
            content = content,
        )
    }
}

@ReiPreviews
@Composable
private fun ReiDrawerPreview() = ReiScreenPreviewSurface {
    val agents = listOf(
        ChatAgent(id = "a1", name = "Rei", homeSessionId = "s0"),
        ChatAgent(id = "a2", name = "Researcher", homeSessionId = "s2"),
    )
    val sessions = listOf(
        Session(id = "s1", agentId = "a1", title = "Weekly briefing", preview = "", origin = "chat", status = "idle", unread = 0, pinned = true),
        Session(id = "s3", agentId = "a1", title = "Q3 release checklist", preview = "", origin = "chat", status = "working", unread = 1),
    )
    val pinnedSpaces = listOf(
        SpaceSummary(
            id = "sp1",
            title = "Kyoto trip plan",
            description = "",
            tags = emptyList(),
            status = SpaceStatus.Active,
            pinned = true,
            pinScheduleJson = null,
            viewKind = SpaceViewKind.A2ui,
            canvasAllowCdn = false,
            canvasCdnHosts = emptyList(),
            revision = 3,
            lastViewedRevision = 2,
            hasUnreadChanges = true,
            taint = emptyList(),
            pairedAgentId = null,
            pairedSessionId = null,
            createdAt = 1_700_000_000_000L,
            updatedAt = 1_700_000_100_000L,
            trashedAt = null,
        ),
        SpaceSummary(
            id = "sp2",
            title = "Reading dashboard",
            description = "",
            tags = emptyList(),
            status = SpaceStatus.Active,
            pinned = true,
            pinScheduleJson = null,
            viewKind = SpaceViewKind.Canvas,
            canvasAllowCdn = false,
            canvasCdnHosts = emptyList(),
            revision = 1,
            lastViewedRevision = 1,
            hasUnreadChanges = false,
            taint = emptyList(),
            pairedAgentId = null,
            pairedSessionId = null,
            createdAt = 1_700_000_000_000L,
            updatedAt = 1_700_000_100_000L,
            trashedAt = null,
        ),
    )
    ReiDrawerContent(
        state = DrawerUiState(
            agents = agents,
            selectedAgentId = "a1",
            openSessionId = "s1",
            groups = listOf(ChatGroup("today", UiText.Resource(R.string.drawer_group_today), sessions)),
            attentionCount = 2,
            attentionSessionIds = setOf("s3"),
            loaded = true,
            pinnedSpaces = pinnedSpaces,
        ),
        current = Destination.Chat,
        actions = DrawerActions(
            onSearch = {},
            onNewChat = {},
            onNavigate = {},
            onSelectAgent = {},
            onNewAgent = {},
            onOpenChat = {},
            onChatActions = {},
            onShowTriggers = {},
            onLoadMore = {},
            onOpenSpace = {},
        ),
    )
}
