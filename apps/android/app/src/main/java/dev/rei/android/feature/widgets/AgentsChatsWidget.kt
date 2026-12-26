package dev.rei.android.feature.widgets

import android.content.Context
import android.graphics.Bitmap
import androidx.compose.runtime.Composable
import androidx.compose.ui.unit.DpSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.glance.GlanceComposable
import androidx.glance.GlanceId
import androidx.glance.GlanceModifier
import androidx.glance.Image
import androidx.glance.ImageProvider
import androidx.glance.LocalContext
import androidx.glance.LocalSize
import androidx.glance.appwidget.action.actionStartActivity
import androidx.glance.action.clickable
import androidx.glance.appwidget.GlanceAppWidget
import androidx.glance.appwidget.GlanceAppWidgetManager
import androidx.glance.appwidget.GlanceAppWidgetReceiver
import androidx.glance.appwidget.SizeMode
import androidx.glance.appwidget.cornerRadius
import androidx.glance.appwidget.provideContent
import androidx.glance.background
import androidx.glance.layout.Alignment
import androidx.glance.layout.Box
import androidx.glance.layout.Column
import androidx.glance.layout.Row
import androidx.glance.layout.Spacer
import androidx.glance.layout.fillMaxSize
import androidx.glance.layout.fillMaxWidth
import androidx.glance.layout.height
import androidx.glance.layout.padding
import androidx.glance.layout.size
import androidx.glance.layout.width
import androidx.glance.text.FontWeight
import androidx.glance.text.Text
import androidx.glance.text.TextStyle
import dev.rei.android.R
import dev.rei.android.ReiApplication
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/**
 * Widget 4: Agents & Pinned Chats Dock (`2×2` agent grid, `4×2` and `4×3+` agents + pinned/recent chats).
 * Message previews remain hidden unless explicitly enabled in [AgentsChatsConfigActivity].
 */
class AgentsChatsWidget : GlanceAppWidget() {
    override val sizeMode = SizeMode.Responsive(
        setOf(
            DpSize(140.dp, 110.dp),
            DpSize(250.dp, 110.dp),
            DpSize(250.dp, 200.dp),
        ),
    )

    override suspend fun provideGlance(context: Context, id: GlanceId) {
        val signedIn = WidgetStore.isSignedIn(context)
        val appWidgetId = runCatching { GlanceAppWidgetManager(context).getAppWidgetId(id) }.getOrDefault(-1)
        val config = if (appWidgetId >= 0) WidgetStore.loadAgentsChatsConfig(context, appWidgetId) else AgentsChatsWidgetConfig()

        val rendered = if (signedIn) {
            withContext(Dispatchers.IO) {
                val app = context.applicationContext as? ReiApplication
                val store = app?.container?.offlineStore
                val agents = runCatching { store?.cachedAgents()?.first.orEmpty() }.getOrDefault(emptyList())
                val sessions = runCatching { store?.cachedSessions().orEmpty() }.getOrDefault(emptyList())
                val snapshot = buildAgentsChatsSnapshot(
                    agents = agents,
                    sessions = sessions,
                    showPreviews = config.showPreviews,
                    maxAgents = 4,
                    maxChats = 5,
                )
                val avatars = snapshot.agents.associate { agent ->
                    agent.id to runCatching { WidgetAvatarBitmap.render(agent.avatar, 88) }.getOrNull()
                }
                snapshot to avatars
            }
        } else {
            null
        }

        provideContent {
            ReiWidgetTheme {
                if (!signedIn || rendered == null) {
                    SignedOutWidgetView(compact = false)
                } else {
                    AgentsChatsContent(config, rendered.first, rendered.second)
                }
            }
        }
    }
}

@Composable
@GlanceComposable
private fun AgentsChatsContent(
    config: AgentsChatsWidgetConfig,
    snapshot: AgentsChatsSnapshot,
    avatars: Map<String, Bitmap?>,
) {
    val context = LocalContext.current
    val size = LocalSize.current
    val compact = size.width < 220.dp
    val tall = size.height >= 190.dp

    if (snapshot.agents.isEmpty() && snapshot.chats.isEmpty()) {
        WidgetCard {
            EmptyWidgetView(
                iconRes = R.drawable.ic_widget_chat,
                title = context.getString(R.string.widget_agents_empty_title),
                subtitle = context.getString(R.string.widget_agents_empty_hint),
            )
        }
        return
    }

    if (compact || config.mode == AgentsChatsMode.AgentsOnly) {
        WidgetCard {
            WidgetHeader(
                iconRes = R.drawable.ic_widget_chat,
                title = context.getString(R.string.widget_agents_title),
                refreshKind = RefreshWidgetAction.KindChats,
            )
            Spacer(GlanceModifier.height(8.dp))
            Column(modifier = GlanceModifier.defaultWeight().fillMaxWidth()) {
                snapshot.agents.take(4).chunked(2).forEachIndexed { idx, row ->
                    if (idx > 0) Spacer(GlanceModifier.height(6.dp))
                    Row(modifier = GlanceModifier.fillMaxWidth().defaultWeight()) {
                        AgentTile(row[0], avatars[row[0].id], GlanceModifier.defaultWeight())
                        Spacer(GlanceModifier.width(6.dp))
                        if (row.size > 1) {
                            AgentTile(row[1], avatars[row[1].id], GlanceModifier.defaultWeight())
                        } else {
                            Spacer(GlanceModifier.defaultWeight())
                        }
                    }
                }
            }
        }
        return
    }

    WidgetCard {
        WidgetHeader(
            iconRes = R.drawable.ic_widget_chat,
            title = if (config.mode == AgentsChatsMode.ChatsOnly) {
                context.getString(R.string.widget_chats_title)
            } else {
                context.getString(R.string.widget_agents_chats_title)
            },
            refreshKind = RefreshWidgetAction.KindChats,
        )
        Spacer(GlanceModifier.height(8.dp))

        if (config.mode == AgentsChatsMode.Both && snapshot.agents.isNotEmpty()) {
            Row(modifier = GlanceModifier.fillMaxWidth()) {
                snapshot.agents.take(4).forEachIndexed { idx, agent ->
                    if (idx > 0) Spacer(GlanceModifier.width(6.dp))
                    AgentChipTile(agent, avatars[agent.id], GlanceModifier.defaultWeight())
                }
            }
            Spacer(GlanceModifier.height(8.dp))
            WidgetDivider()
            Spacer(GlanceModifier.height(6.dp))
        }

        val chatLimit = when {
            config.mode == AgentsChatsMode.ChatsOnly && tall -> 5
            config.mode == AgentsChatsMode.ChatsOnly -> 3
            tall -> 4
            else -> 2
        }

        if (snapshot.chats.isEmpty()) {
            Box(
                modifier = GlanceModifier.defaultWeight().fillMaxWidth(),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    text = context.getString(R.string.widget_chats_empty),
                    style = TextStyle(color = ReiWidgetColors.supporting, fontSize = 11.sp),
                )
            }
        } else {
            Column(modifier = GlanceModifier.defaultWeight().fillMaxWidth()) {
                snapshot.chats.take(chatLimit).forEachIndexed { idx, chat ->
                    if (idx > 0) Spacer(GlanceModifier.height(4.dp))
                    ChatDockRow(chat)
                }
            }
        }
    }
}

@Composable
@GlanceComposable
private fun AgentTile(agent: WidgetAgentItem, avatar: Bitmap?, modifier: GlanceModifier) {
    val context = LocalContext.current
    Column(
        modifier = modifier
            .background(if (agent.hasAttention) ReiWidgetColors.attentionSoft else ReiWidgetColors.inset)
            .cornerRadius(14.dp)
            .clickable(actionStartActivity(widgetLaunchIntent(context, WidgetLaunchTarget.OpenAgent(agent.id))))
            .padding(8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        if (avatar != null) {
            Image(
                provider = ImageProvider(avatar),
                contentDescription = agent.name,
                modifier = GlanceModifier.size(30.dp).cornerRadius(15.dp),
            )
        } else {
            Image(
                provider = ImageProvider(R.drawable.rei_portrait),
                contentDescription = agent.name,
                modifier = GlanceModifier.size(30.dp).cornerRadius(15.dp),
            )
        }
        Spacer(GlanceModifier.height(4.dp))
        Text(
            text = agent.name,
            style = TextStyle(
                color = if (agent.hasAttention) ReiWidgetColors.attentionText else ReiWidgetColors.foreground,
                fontSize = 11.sp,
                fontWeight = FontWeight.Medium,
            ),
            maxLines = 1,
        )
    }
}

@Composable
@GlanceComposable
private fun AgentChipTile(agent: WidgetAgentItem, avatar: Bitmap?, modifier: GlanceModifier) {
    val context = LocalContext.current
    Column(
        modifier = modifier
            .background(if (agent.hasAttention) ReiWidgetColors.attentionSoft else ReiWidgetColors.inset)
            .cornerRadius(12.dp)
            .clickable(actionStartActivity(widgetLaunchIntent(context, WidgetLaunchTarget.OpenAgent(agent.id))))
            .padding(horizontal = 4.dp, vertical = 6.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        if (avatar != null) {
            Image(
                provider = ImageProvider(avatar),
                contentDescription = agent.name,
                modifier = GlanceModifier.size(26.dp).cornerRadius(13.dp),
            )
        } else {
            Image(
                provider = ImageProvider(R.drawable.rei_portrait),
                contentDescription = agent.name,
                modifier = GlanceModifier.size(26.dp).cornerRadius(13.dp),
            )
        }
        Spacer(GlanceModifier.height(2.dp))
        Text(
            text = agent.name,
            style = TextStyle(
                color = if (agent.hasAttention) ReiWidgetColors.attentionText else ReiWidgetColors.foreground,
                fontSize = 10.sp,
                fontWeight = FontWeight.Medium,
            ),
            maxLines = 1,
        )
    }
}

@Composable
@GlanceComposable
private fun ChatDockRow(chat: WidgetChatItem) {
    val context = LocalContext.current
    Row(
        modifier = GlanceModifier
            .fillMaxWidth()
            .background(ReiWidgetColors.inset)
            .cornerRadius(10.dp)
            .clickable(actionStartActivity(widgetLaunchIntent(context, WidgetLaunchTarget.OpenChat(chat.id))))
            .padding(horizontal = 10.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(modifier = GlanceModifier.defaultWeight()) {
            Text(
                text = chat.title,
                style = TextStyle(
                    color = ReiWidgetColors.foreground,
                    fontSize = 12.sp,
                    fontWeight = FontWeight.Medium,
                ),
                maxLines = 1,
            )
            if (!chat.preview.isNullOrBlank()) {
                Text(
                    text = chat.preview,
                    style = TextStyle(color = ReiWidgetColors.supporting, fontSize = 10.sp),
                    maxLines = 1,
                )
            }
        }
        if (chat.unread > 0) {
            Spacer(GlanceModifier.width(6.dp))
            WidgetPill(
                text = chat.unread.toString(),
                background = ReiWidgetColors.primary,
                textColor = ReiWidgetColors.onPrimary,
            )
        }
    }
}

class AgentsChatsWidgetReceiver : GlanceAppWidgetReceiver() {
    override val glanceAppWidget: GlanceAppWidget = AgentsChatsWidget()

    override fun onEnabled(context: Context) {
        super.onEnabled(context)
        WidgetUpdater.schedulePeriodicRefresh(context)
    }

    override fun onDisabled(context: Context) {
        super.onDisabled(context)
        WidgetUpdater.syncPeriodicScheduleAsync(context)
    }

    override fun onDeleted(context: Context, appWidgetIds: IntArray) {
        super.onDeleted(context, appWidgetIds)
        appWidgetIds.forEach { WidgetStore.removeAgentsChatsConfig(context, it) }
    }
}
