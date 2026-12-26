package dev.rei.android.feature.widgets

import android.appwidget.AppWidgetManager
import android.content.Context
import android.content.Intent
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
import androidx.glance.appwidget.GlanceAppWidget
import androidx.glance.appwidget.GlanceAppWidgetManager
import androidx.glance.appwidget.GlanceAppWidgetReceiver
import androidx.glance.appwidget.LinearProgressIndicator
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
 * Widget 3: Pinned Space Widget (`2×2`, `4×2`, `4×4`).
 * Projects an A2UI Space's metrics, meters, checklists, tables, or Canvas fallback cleanly onto Glance.
 */
class PinnedSpaceWidget : GlanceAppWidget() {
    override val sizeMode = SizeMode.Responsive(
        setOf(
            DpSize(140.dp, 110.dp),
            DpSize(250.dp, 110.dp),
            DpSize(250.dp, 220.dp),
        ),
    )

    override suspend fun provideGlance(context: Context, id: GlanceId) {
        val signedIn = WidgetStore.isSignedIn(context)
        val appWidgetId = runCatching { GlanceAppWidgetManager(context).getAppWidgetId(id) }.getOrDefault(-1)
        val config = if (appWidgetId >= 0) WidgetStore.loadSpaceConfig(context, appWidgetId) else null

        val projection = if (signedIn && config != null) {
            withContext(Dispatchers.IO) {
                val app = context.applicationContext as? ReiApplication
                val store = app?.container?.offlineStore
                val summary = store?.cachedSpaces(status = null)?.firstOrNull { it.id == config.spaceId }
                val detail = store?.cachedSpaceDetail(config.spaceId)
                val resolvedSummary = summary ?: detail?.space ?: return@withContext null
                projectSpaceForWidget(resolvedSummary, detail)
            }
        } else {
            null
        }

        provideContent {
            ReiWidgetTheme {
                when {
                    !signedIn -> SignedOutWidgetView(compact = false)
                    config == null -> SpaceUnconfiguredView(appWidgetId)
                    projection == null -> SpaceMissingView(appWidgetId)
                    else -> SpaceProjectionContent(config.spaceId, projection)
                }
            }
        }
    }
}

@Composable
@GlanceComposable
private fun SpaceUnconfiguredView(appWidgetId: Int) {
    val context = LocalContext.current
    val configIntent = Intent(context, SpaceWidgetConfigActivity::class.java).apply {
        putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, appWidgetId)
        flags = Intent.FLAG_ACTIVITY_NEW_TASK
    }
    WidgetCard(onClick = actionStartActivity(configIntent)) {
        EmptyWidgetView(
            iconRes = R.drawable.ic_widget_space,
            title = context.getString(R.string.widget_space_choose_title),
            subtitle = context.getString(R.string.widget_space_choose_hint),
        )
    }
}

@Composable
@GlanceComposable
private fun SpaceMissingView(appWidgetId: Int) {
    val context = LocalContext.current
    val configIntent = Intent(context, SpaceWidgetConfigActivity::class.java).apply {
        putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, appWidgetId)
        flags = Intent.FLAG_ACTIVITY_NEW_TASK
    }
    WidgetCard(onClick = actionStartActivity(configIntent)) {
        EmptyWidgetView(
            iconRes = R.drawable.ic_widget_space,
            title = context.getString(R.string.widget_space_unavailable),
            subtitle = context.getString(R.string.widget_space_choose_hint),
        )
    }
}

@Composable
@GlanceComposable
private fun SpaceProjectionContent(spaceId: String, projection: SpaceWidgetProjection) {
    val context = LocalContext.current
    val size = LocalSize.current
    val openSpace = actionStartActivity(widgetLaunchIntent(context, WidgetLaunchTarget.OpenSpace(spaceId)))
    val compact = size.width < 220.dp
    val tall = size.height >= 200.dp

    WidgetCard(onClick = openSpace) {
        WidgetHeader(
            iconRes = R.drawable.ic_widget_space,
            title = projection.title,
            badgeText = if (projection.hasUnreadChanges) context.getString(R.string.widget_space_updated_badge) else null,
            badgeAttention = projection.hasUnreadChanges,
            onTitleClick = openSpace,
            refreshKind = RefreshWidgetAction.KindSpace,
        )
        Spacer(GlanceModifier.height(8.dp))

        if (projection.metrics.isNotEmpty()) {
            val metricsToShow = when {
                compact -> projection.metrics.take(2)
                tall -> projection.metrics.take(4)
                else -> projection.metrics.take(2)
            }
            if (compact) {
                metricsToShow.forEachIndexed { idx, metric ->
                    if (idx > 0) Spacer(GlanceModifier.height(6.dp))
                    MetricTile(metric, GlanceModifier.fillMaxWidth())
                }
            } else {
                metricsToShow.chunked(2).forEachIndexed { rowIdx, pair ->
                    if (rowIdx > 0) Spacer(GlanceModifier.height(6.dp))
                    Row(modifier = GlanceModifier.fillMaxWidth()) {
                        MetricTile(pair[0], GlanceModifier.defaultWeight())
                        Spacer(GlanceModifier.width(6.dp))
                        if (pair.size > 1) {
                            MetricTile(pair[1], GlanceModifier.defaultWeight())
                        } else {
                            Spacer(GlanceModifier.defaultWeight())
                        }
                    }
                }
            }
            Spacer(GlanceModifier.height(6.dp))
        }

        if (projection.meters.isNotEmpty() && (!compact || projection.metrics.isEmpty())) {
            val meter = projection.meters.first()
            Column(modifier = GlanceModifier.fillMaxWidth()) {
                Row(modifier = GlanceModifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        text = meter.label.ifBlank { meter.status },
                        style = TextStyle(color = ReiWidgetColors.foreground, fontSize = 11.sp, fontWeight = FontWeight.Medium),
                        modifier = GlanceModifier.defaultWeight(),
                        maxLines = 1,
                    )
                    meter.percent?.let { pct ->
                        Text(
                            text = "$pct%",
                            style = TextStyle(color = ReiWidgetColors.supporting, fontSize = 11.sp),
                            maxLines = 1,
                        )
                    }
                }
                meter.percent?.let { pct ->
                    Spacer(GlanceModifier.height(4.dp))
                    LinearProgressIndicator(
                        progress = (pct / 100f).coerceIn(0f, 1f),
                        modifier = GlanceModifier.fillMaxWidth().height(6.dp),
                        color = ReiWidgetColors.primary,
                        backgroundColor = ReiWidgetColors.inset,
                    )
                }
            }
            Spacer(GlanceModifier.height(6.dp))
        }

        val maxLines = when {
            compact && projection.metrics.isNotEmpty() -> 0
            tall && projection.metrics.isNotEmpty() -> 4
            tall -> 6
            projection.metrics.isNotEmpty() -> 2
            else -> 4
        }
        if (maxLines > 0 && projection.lines.isNotEmpty()) {
            Column(modifier = GlanceModifier.defaultWeight().fillMaxWidth()) {
                projection.lines.take(maxLines).forEachIndexed { idx, line ->
                    if (idx > 0) Spacer(GlanceModifier.height(3.dp))
                    Row(modifier = GlanceModifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        if (line.checked != null) {
                            Image(
                                provider = ImageProvider(
                                    if (line.checked) R.drawable.ic_widget_check_on else R.drawable.ic_widget_check_off,
                                ),
                                contentDescription = null,
                                modifier = GlanceModifier.size(13.dp),
                                colorFilter = ColorFilter.tint(
                                    if (line.checked) ReiWidgetColors.supporting else ReiWidgetColors.primary,
                                ),
                            )
                            Spacer(GlanceModifier.width(6.dp))
                        }
                        Text(
                            text = line.text,
                            style = TextStyle(
                                color = if (line.checked == true) ReiWidgetColors.supporting else ReiWidgetColors.foreground,
                                fontSize = 12.sp,
                            ),
                            modifier = GlanceModifier.defaultWeight(),
                            maxLines = 1,
                        )
                        if (line.secondary.isNotBlank()) {
                            Spacer(GlanceModifier.width(6.dp))
                            Text(
                                text = line.secondary,
                                style = TextStyle(color = ReiWidgetColors.supporting, fontSize = 11.sp),
                                maxLines = 1,
                            )
                        }
                    }
                }
            }
        } else if (projection.metrics.isEmpty() && projection.meters.isEmpty() && projection.fallbackText.isNotBlank()) {
            Box(modifier = GlanceModifier.defaultWeight().fillMaxWidth()) {
                Text(
                    text = projection.fallbackText,
                    style = TextStyle(color = ReiWidgetColors.supporting, fontSize = 12.sp),
                    maxLines = if (tall) 6 else 3,
                )
            }
        } else {
            Spacer(GlanceModifier.defaultWeight())
        }

        projection.lastSyncedAt?.let { synced ->
            Spacer(GlanceModifier.height(4.dp))
            Text(
                text = formatRelativeAge(synced),
                style = TextStyle(color = ReiWidgetColors.supporting, fontSize = 10.sp),
                maxLines = 1,
            )
        }
    }
}

@Composable
@GlanceComposable
private fun MetricTile(metric: SpaceWidgetMetric, modifier: GlanceModifier) {
    val valueColor = when (metric.tone) {
        "attention" -> ReiWidgetColors.attentionText
        "negative" -> ReiWidgetColors.destructive
        else -> ReiWidgetColors.foreground
    }
    val bgColor = if (metric.tone == "attention") ReiWidgetColors.attentionSoft else ReiWidgetColors.inset
    Column(
        modifier = modifier
            .background(bgColor)
            .cornerRadius(12.dp)
            .padding(horizontal = 10.dp, vertical = 6.dp),
    ) {
        if (metric.label.isNotBlank()) {
            Text(
                text = metric.label,
                style = TextStyle(color = ReiWidgetColors.supporting, fontSize = 10.sp),
                maxLines = 1,
            )
        }
        Text(
            text = metric.value.ifBlank { "—" },
            style = TextStyle(color = valueColor, fontSize = 16.sp, fontWeight = FontWeight.Bold),
            maxLines = 1,
        )
        if (metric.delta.isNotBlank()) {
            Text(
                text = metric.delta,
                style = TextStyle(color = valueColor, fontSize = 10.sp),
                maxLines = 1,
            )
        }
    }
}

class PinnedSpaceWidgetReceiver : GlanceAppWidgetReceiver() {
    override val glanceAppWidget: GlanceAppWidget = PinnedSpaceWidget()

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
        appWidgetIds.forEach { WidgetStore.removeSpaceConfig(context, it) }
    }
}
