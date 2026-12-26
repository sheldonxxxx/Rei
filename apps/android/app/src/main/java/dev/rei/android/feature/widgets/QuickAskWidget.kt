package dev.rei.android.feature.widgets

import android.content.Context
import android.graphics.Bitmap
import androidx.compose.runtime.Composable
import androidx.compose.ui.unit.DpSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.glance.ColorFilter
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
 * Widget 1: Quick Ask & Capture Bar (`4×1` compact pill, `4×2` with action chips).
 */
class QuickAskWidget : GlanceAppWidget() {
    override val sizeMode = SizeMode.Responsive(
        setOf(
            DpSize(220.dp, 48.dp),
            DpSize(220.dp, 108.dp),
        ),
    )

    override suspend fun provideGlance(context: Context, id: GlanceId) {
        val signedIn = WidgetStore.isSignedIn(context)
        val appWidgetId = runCatching { GlanceAppWidgetManager(context).getAppWidgetId(id) }.getOrDefault(-1)
        val config = if (appWidgetId >= 0) WidgetStore.loadQuickAskConfig(context, appWidgetId) else QuickAskConfig()
        val data = if (signedIn) {
            withContext(Dispatchers.IO) {
                val app = context.applicationContext as? ReiApplication
                val agents = runCatching { app?.container?.offlineStore?.cachedAgents()?.first.orEmpty() }.getOrDefault(emptyList())
                val agent = config.agentId?.let { targetId -> agents.firstOrNull { it.id == targetId } }
                val avatarBitmap = agent?.avatar?.let { runCatching { WidgetAvatarBitmap.render(it, 72) }.getOrNull() }
                val needsCount = WidgetStore.loadActivitySnapshot(context)?.needsCount ?: 0
                QuickAskData(
                    agentId = agent?.id ?: config.agentId,
                    agentName = agent?.name,
                    avatarBitmap = avatarBitmap,
                    needsCount = needsCount,
                )
            }
        } else {
            null
        }

        provideContent {
            ReiWidgetTheme {
                if (!signedIn || data == null) {
                    SignedOutWidgetView(compact = LocalSize.current.height < 96.dp)
                } else {
                    QuickAskContent(data)
                }
            }
        }
    }
}

private data class QuickAskData(
    val agentId: String?,
    val agentName: String?,
    val avatarBitmap: Bitmap?,
    val needsCount: Int,
)

@Composable
@GlanceComposable
private fun QuickAskContent(data: QuickAskData) {
    val context = LocalContext.current
    val expanded = LocalSize.current.height >= 96.dp
    val prompt = if (!data.agentName.isNullOrBlank()) {
        context.getString(R.string.widget_quick_ask_agent_prompt, data.agentName)
    } else {
        context.getString(R.string.widget_quick_ask_prompt)
    }

    WidgetCard(padding = if (expanded) 12.dp else 8.dp) {
        Column(
            modifier = GlanceModifier.fillMaxSize(),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            // Primary Ask pill row
            Row(
                modifier = GlanceModifier
                    .fillMaxWidth()
                    .height(44.dp)
                    .background(ReiWidgetColors.inset)
                    .cornerRadius(22.dp)
                    .padding(start = 8.dp, end = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Row(
                    modifier = GlanceModifier
                        .defaultWeight()
                        .height(40.dp)
                        .clickable(actionStartActivity(widgetLaunchIntent(context, WidgetLaunchTarget.NewChat(data.agentId)))),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    if (data.avatarBitmap != null) {
                        Image(
                            provider = ImageProvider(data.avatarBitmap),
                            contentDescription = null,
                            modifier = GlanceModifier.size(28.dp).cornerRadius(14.dp),
                        )
                    } else {
                        Image(
                            provider = ImageProvider(R.drawable.rei_portrait),
                            contentDescription = null,
                            modifier = GlanceModifier.size(28.dp).cornerRadius(14.dp),
                        )
                    }
                    Spacer(GlanceModifier.width(10.dp))
                    Text(
                        text = prompt,
                        style = TextStyle(
                            color = ReiWidgetColors.supporting,
                            fontSize = 14.sp,
                            fontWeight = FontWeight.Normal,
                        ),
                        maxLines = 1,
                    )
                }
                Spacer(GlanceModifier.width(4.dp))
                Box(
                    modifier = GlanceModifier
                        .size(34.dp)
                        .cornerRadius(17.dp)
                        .clickable(actionStartActivity(WidgetCaptureActivity.quickNoteIntent(context))),
                    contentAlignment = Alignment.Center,
                ) {
                    Image(
                        provider = ImageProvider(R.drawable.ic_widget_note),
                        contentDescription = context.getString(R.string.widget_quick_note_cd),
                        modifier = GlanceModifier.size(18.dp),
                        colorFilter = ColorFilter.tint(ReiWidgetColors.primary),
                    )
                }
                Box(
                    modifier = GlanceModifier
                        .size(34.dp)
                        .cornerRadius(17.dp)
                        .clickable(actionStartActivity(WidgetCaptureActivity.quickUploadIntent(context))),
                    contentAlignment = Alignment.Center,
                ) {
                    Image(
                        provider = ImageProvider(R.drawable.ic_widget_upload),
                        contentDescription = context.getString(R.string.widget_quick_upload_cd),
                        modifier = GlanceModifier.size(18.dp),
                        colorFilter = ColorFilter.tint(ReiWidgetColors.primary),
                    )
                }
            }

            if (expanded) {
                Spacer(GlanceModifier.height(10.dp))
                Row(
                    modifier = GlanceModifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    QuickChip(
                        iconRes = R.drawable.ic_widget_chat,
                        label = context.getString(R.string.widget_chip_new_chat),
                        attention = false,
                        modifier = GlanceModifier.defaultWeight(),
                        onClick = actionStartActivity(widgetLaunchIntent(context, WidgetLaunchTarget.NewChat(data.agentId))),
                    )
                    Spacer(GlanceModifier.width(6.dp))
                    QuickChip(
                        iconRes = R.drawable.ic_widget_note,
                        label = context.getString(R.string.widget_chip_note),
                        attention = false,
                        modifier = GlanceModifier.defaultWeight(),
                        onClick = actionStartActivity(WidgetCaptureActivity.quickNoteIntent(context)),
                    )
                    Spacer(GlanceModifier.width(6.dp))
                    QuickChip(
                        iconRes = R.drawable.ic_widget_upload,
                        label = context.getString(R.string.widget_chip_upload),
                        attention = false,
                        modifier = GlanceModifier.defaultWeight(),
                        onClick = actionStartActivity(WidgetCaptureActivity.quickUploadIntent(context)),
                    )
                    Spacer(GlanceModifier.width(6.dp))
                    QuickChip(
                        iconRes = R.drawable.ic_widget_activity,
                        label = if (data.needsCount > 0) data.needsCount.toString() else context.getString(R.string.widget_chip_activity),
                        attention = data.needsCount > 0,
                        modifier = GlanceModifier.defaultWeight(),
                        onClick = actionStartActivity(widgetLaunchIntent(context, WidgetLaunchTarget.OpenActivity)),
                    )
                }
            }
        }
    }
}

@Composable
@GlanceComposable
private fun QuickChip(
    iconRes: Int,
    label: String,
    attention: Boolean,
    modifier: GlanceModifier,
    onClick: androidx.glance.action.Action,
) {
    Row(
        modifier = modifier
            .height(34.dp)
            .background(if (attention) ReiWidgetColors.attentionSoft else ReiWidgetColors.muted)
            .cornerRadius(17.dp)
            .clickable(onClick)
            .padding(horizontal = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Image(
            provider = ImageProvider(iconRes),
            contentDescription = null,
            modifier = GlanceModifier.size(14.dp),
            colorFilter = ColorFilter.tint(if (attention) ReiWidgetColors.attentionText else ReiWidgetColors.primary),
        )
        Spacer(GlanceModifier.width(4.dp))
        Text(
            text = label,
            style = TextStyle(
                color = if (attention) ReiWidgetColors.attentionText else ReiWidgetColors.foreground,
                fontSize = 11.sp,
                fontWeight = FontWeight.Medium,
            ),
            maxLines = 1,
        )
    }
}

class QuickAskWidgetReceiver : GlanceAppWidgetReceiver() {
    override val glanceAppWidget: GlanceAppWidget = QuickAskWidget()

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
        appWidgetIds.forEach { WidgetStore.removeQuickAskConfig(context, it) }
    }
}
