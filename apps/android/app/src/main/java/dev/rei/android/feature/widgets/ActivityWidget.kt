package dev.rei.android.feature.widgets

import android.content.Context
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
import androidx.glance.appwidget.GlanceAppWidgetReceiver
import androidx.glance.appwidget.SizeMode
import androidx.glance.appwidget.cornerRadius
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

/**
 * Widget 2: Attention & Activity Card (`2×2` compact count tile, `4×2` and `4×3+` prioritized list).
 * Tapping any row opens its chat/approval card safely (never auto-approving from the home screen).
 */
class ActivityWidget : GlanceAppWidget() {
    override val sizeMode = SizeMode.Responsive(
        setOf(
            DpSize(140.dp, 110.dp),
            DpSize(250.dp, 110.dp),
            DpSize(250.dp, 200.dp),
        ),
    )

    override suspend fun provideGlance(context: Context, id: GlanceId) {
        provideReactiveWidgetContent(
            kind = WidgetKind.Activity,
            load = {
                if (WidgetStore.isSignedIn(context)) {
                    WidgetStore.loadActivitySnapshot(context) ?: WidgetActivitySnapshot()
                } else {
                    null
                }
            },
        ) { snapshot ->
            if (snapshot == null) {
                SignedOutWidgetView(compact = false)
            } else {
                ActivityWidgetContent(snapshot)
            }
        }
    }
}

@Composable
@GlanceComposable
private fun ActivityWidgetContent(snapshot: WidgetActivitySnapshot) {
    val context = LocalContext.current
    val size = LocalSize.current
    val openActivity = actionStartActivity(widgetLaunchIntent(context, WidgetLaunchTarget.OpenActivity))

    if (size.width < 220.dp) {
        val topItem = snapshot.items.firstOrNull()
        val hasNeeds = snapshot.needsCount > 0
        val tapTarget = topItem?.sessionId?.let { WidgetLaunchTarget.OpenChat(it) } ?: WidgetLaunchTarget.OpenActivity
        WidgetCard(onClick = actionStartActivity(widgetLaunchIntent(context, tapTarget))) {
            Column(modifier = GlanceModifier.fillMaxSize()) {
                WidgetHeader(
                    iconRes = R.drawable.ic_widget_activity,
                    title = context.getString(R.string.widget_activity_short_title),
                    badgeAttention = hasNeeds,
                    refreshKind = RefreshWidgetAction.KindActivity,
                )
                Spacer(GlanceModifier.defaultWeight())
                if (hasNeeds) {
                    Text(
                        text = snapshot.needsCount.toString(),
                        style = TextStyle(
                            color = ReiWidgetColors.attentionText,
                            fontSize = 30.sp,
                            fontWeight = FontWeight.Bold,
                        ),
                        maxLines = 1,
                    )
                    Text(
                        text = context.getString(R.string.widget_activity_needs_label),
                        style = TextStyle(color = ReiWidgetColors.attentionText, fontSize = 11.sp, fontWeight = FontWeight.Medium),
                        maxLines = 1,
                    )
                } else {
                    Image(
                        provider = ImageProvider(R.drawable.ic_widget_done),
                        contentDescription = null,
                        modifier = GlanceModifier.size(24.dp),
                        colorFilter = ColorFilter.tint(ReiWidgetColors.primary),
                    )
                    Spacer(GlanceModifier.height(4.dp))
                    Text(
                        text = if (snapshot.runningCount > 0) {
                            context.getString(R.string.widget_activity_running_count, snapshot.runningCount)
                        } else {
                            context.getString(R.string.widget_activity_all_clear)
                        },
                        style = TextStyle(color = ReiWidgetColors.foreground, fontSize = 13.sp, fontWeight = FontWeight.Medium),
                        maxLines = 1,
                    )
                }
                if (topItem != null) {
                    Spacer(GlanceModifier.height(4.dp))
                    Text(
                        text = topItem.title,
                        style = TextStyle(color = ReiWidgetColors.supporting, fontSize = 11.sp),
                        maxLines = 1,
                    )
                }
            }
        }
        return
    }

    val maxRows = if (size.height >= 190.dp) 5 else 3
    val badge = when {
        snapshot.needsCount > 0 -> context.getString(R.string.widget_activity_needs_count, snapshot.needsCount)
        snapshot.runningCount > 0 -> context.getString(R.string.widget_activity_running_count, snapshot.runningCount)
        else -> null
    }

    WidgetCard {
        WidgetHeader(
            iconRes = R.drawable.ic_widget_activity,
            title = context.getString(R.string.drawer_dest_activity),
            badgeText = badge,
            badgeAttention = snapshot.needsCount > 0,
            onTitleClick = openActivity,
            refreshKind = RefreshWidgetAction.KindActivity,
        )
        Spacer(GlanceModifier.height(8.dp))

        if (snapshot.items.isEmpty()) {
            Box(
                modifier = GlanceModifier.defaultWeight().fillMaxWidth().clickable(openActivity),
                contentAlignment = Alignment.Center,
            ) {
                EmptyWidgetView(
                    iconRes = R.drawable.ic_widget_done,
                    title = context.getString(R.string.widget_activity_all_clear),
                    subtitle = context.getString(R.string.widget_activity_all_clear_hint),
                )
            }
        } else {
            Column(modifier = GlanceModifier.defaultWeight().fillMaxWidth()) {
                snapshot.items.take(maxRows).forEachIndexed { index, item ->
                    if (index > 0) Spacer(GlanceModifier.height(4.dp))
                    ActivityRowItem(item)
                }
            }
        }

        if (snapshot.updatedAt > 0L) {
            Spacer(GlanceModifier.height(4.dp))
            Text(
                text = formatRelativeAge(snapshot.updatedAt),
                style = TextStyle(color = ReiWidgetColors.supporting, fontSize = 10.sp),
                maxLines = 1,
            )
        }
    }
}

@Composable
@GlanceComposable
private fun ActivityRowItem(item: WidgetActivityItem) {
    val context = LocalContext.current
    val target = item.sessionId?.let { WidgetLaunchTarget.OpenChat(it) } ?: WidgetLaunchTarget.OpenActivity
    val attention = item.kind.needsAttention
    val indicatorColor = if (attention) ReiWidgetColors.attention else ReiWidgetColors.supporting
    val rowBg = if (attention) ReiWidgetColors.attentionSoft else ReiWidgetColors.inset

    Row(
        modifier = GlanceModifier
            .fillMaxWidth()
            .background(rowBg)
            .cornerRadius(12.dp)
            .clickable(actionStartActivity(widgetLaunchIntent(context, target)))
            .padding(horizontal = 10.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(
            modifier = GlanceModifier
                .width(3.dp)
                .height(22.dp)
                .background(indicatorColor)
                .cornerRadius(2.dp),
        ) {}
        Spacer(GlanceModifier.width(8.dp))
        Column(modifier = GlanceModifier.defaultWeight()) {
            Text(
                text = item.title,
                style = TextStyle(
                    color = if (attention) ReiWidgetColors.attentionText else ReiWidgetColors.foreground,
                    fontSize = 12.sp,
                    fontWeight = FontWeight.Medium,
                ),
                maxLines = 1,
            )
            if (item.subtitle.isNotBlank()) {
                Text(
                    text = item.subtitle,
                    style = TextStyle(color = ReiWidgetColors.supporting, fontSize = 10.sp),
                    maxLines = 1,
                )
            }
        }
        val kindTag = when (item.kind) {
            WidgetActivityKind.Approval -> context.getString(R.string.widget_activity_tag_approval)
            WidgetActivityKind.Takeover -> context.getString(R.string.widget_activity_tag_takeover)
            WidgetActivityKind.Failure -> context.getString(R.string.widget_activity_tag_failed)
            WidgetActivityKind.Waiting -> context.getString(R.string.widget_activity_tag_waiting)
            WidgetActivityKind.Running -> context.getString(R.string.widget_activity_tag_running)
            WidgetActivityKind.Report -> context.getString(R.string.widget_activity_tag_report)
        }
        Spacer(GlanceModifier.width(6.dp))
        Text(
            text = kindTag,
            style = TextStyle(
                color = if (attention) ReiWidgetColors.attentionText else ReiWidgetColors.supporting,
                fontSize = 10.sp,
                fontWeight = FontWeight.Medium,
            ),
            maxLines = 1,
        )
    }
}

class ActivityWidgetReceiver : GlanceAppWidgetReceiver() {
    override val glanceAppWidget: GlanceAppWidget = ActivityWidget()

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
        appWidgetIds.forEach { WidgetStore.removeActivityConfig(context, it) }
    }
}
