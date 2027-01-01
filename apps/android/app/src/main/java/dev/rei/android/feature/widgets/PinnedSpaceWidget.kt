package dev.rei.android.feature.widgets

import android.appwidget.AppWidgetManager
import android.content.Context
import android.content.Intent
import android.widget.RemoteViews
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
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
import androidx.glance.appwidget.AndroidRemoteViews
import androidx.glance.appwidget.GlanceAppWidget
import androidx.glance.appwidget.GlanceAppWidgetManager
import androidx.glance.appwidget.GlanceAppWidgetReceiver
import androidx.glance.appwidget.LinearProgressIndicator
import androidx.glance.appwidget.SizeMode
import androidx.glance.appwidget.action.actionStartActivity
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
import dev.rei.android.ReiApplication
import dev.rei.android.data.SpaceDetail
import dev.rei.android.data.SpaceViewKind

/**
 * Widget 3: Pinned Space Widget (`2×2`, `4×2`, `4×4`, `4×6`, etc.).
 * Uses `SizeMode.Exact` so Canvas Spaces render HTML/CSS/JS at the widget's exact dimensions via an
 * offscreen WebView snapshot served over `FileProvider` + `AndroidRemoteViews` (`setImageViewUri`),
 * keeping A2UI projection and structured fallback instant when a snapshot is not yet ready.
 */
private data class PinnedSpaceWidgetState(
    val revision: Long,
    val signedIn: Boolean,
    val config: SpaceWidgetConfig?,
    val projection: SpaceWidgetProjection?,
    val canvasDetail: SpaceDetail?,
    val darkTheme: Boolean,
    val fingerprint: String?,
)

class PinnedSpaceWidget : GlanceAppWidget() {
    override val sizeMode = SizeMode.Exact

    override suspend fun provideGlance(context: Context, id: GlanceId) {
        val appWidgetId = runCatching { GlanceAppWidgetManager(context).getAppWidgetId(id) }.getOrDefault(-1)
        provideReactiveWidgetContent(
            kind = WidgetKind.Space,
            load = {
                val signedIn = WidgetStore.isSignedIn(context)
                val config = if (appWidgetId >= 0) WidgetStore.loadSpaceConfig(context, appWidgetId) else null
                var projection: SpaceWidgetProjection? = null
                var canvasDetail: SpaceDetail? = null
                var fingerprint: String? = null
                val dark = isSystemDarkTheme(context)
                if (signedIn && config != null) {
                    val app = context.applicationContext as? ReiApplication
                    val store = app?.container?.offlineStore
                    val summary = store?.cachedSpaces(status = null)?.firstOrNull { it.id == config.spaceId }
                    val detail = store?.cachedSpaceDetail(config.spaceId)
                    val resolvedSummary = summary ?: detail?.space
                    projection = resolvedSummary?.let { projectSpaceForWidget(it, detail) }
                    if (projection != null &&
                        projection.viewKind == SpaceViewKind.Canvas &&
                        detail != null &&
                        !detail.canvasHtml.isNullOrBlank()
                    ) {
                        canvasDetail = detail
                        fingerprint = canvasSnapshotFingerprint(detail)
                        // Warm the snapshot for the launcher-reported viewport immediately when load() runs.
                        val fallbackViewport = resolveWidgetCanvasViewport(context, appWidgetId)
                        val existing = CanvasWidgetSnapshotter.loadCachedSnapshot(
                            context,
                            detail.space.id,
                            dark,
                            fallbackViewport,
                            fingerprint,
                        )
                        if (existing == null || !existing.isExactMatch) {
                            CanvasWidgetSnapshotter.ensureRenderedAsync(context, detail, fallbackViewport)
                        }
                    }
                }
                PinnedSpaceWidgetState(
                    revision = WidgetUpdater.revision(WidgetKind.Space).value,
                    signedIn = signedIn,
                    config = config,
                    projection = projection,
                    canvasDetail = canvasDetail,
                    darkTheme = dark,
                    fingerprint = fingerprint,
                )
            },
        ) { state ->
            when {
                !state.signedIn -> SignedOutWidgetView(compact = false)
                state.config == null -> SpaceUnconfiguredView(appWidgetId)
                state.projection == null -> SpaceMissingView(appWidgetId)
                else -> SpaceProjectionContent(
                    spaceId = state.config.spaceId,
                    projection = state.projection,
                    canvasDetail = state.canvasDetail,
                    darkTheme = state.darkTheme,
                    fingerprint = state.fingerprint,
                    snapshotRevision = state.revision,
                )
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
private fun SpaceProjectionContent(
    spaceId: String,
    projection: SpaceWidgetProjection,
    canvasDetail: SpaceDetail?,
    darkTheme: Boolean,
    fingerprint: String?,
    snapshotRevision: Long,
) {
    val context = LocalContext.current
    val size = LocalSize.current
    val openSpace = actionStartActivity(widgetLaunchIntent(context, WidgetLaunchTarget.OpenSpace(spaceId)))
    val compact = size.width < 220.dp
    val tall = size.height >= 260.dp

    val liveViewport = if (canvasDetail != null) canvasBodyViewportDp(size.width.value, size.height.value) else null
    val liveSnapshot = if (canvasDetail != null && liveViewport != null) {
        val snap = remember(canvasDetail.space.id, darkTheme, liveViewport, fingerprint, snapshotRevision) {
            CanvasWidgetSnapshotter.loadCachedSnapshot(
                context = context,
                spaceId = canvasDetail.space.id,
                darkTheme = darkTheme,
                viewport = liveViewport,
                expectedFingerprint = fingerprint,
            )
        }
        if (snap == null || !snap.isExactMatch) {
            CanvasWidgetSnapshotter.ensureRenderedAsync(context, canvasDetail, liveViewport)
        }
        snap
    } else {
        null
    }

    val cardPadding = if (liveSnapshot != null) 10.dp else 12.dp
    val headerGap = if (liveSnapshot != null) 6.dp else 8.dp

    WidgetCard(padding = cardPadding, onClick = openSpace) {
        WidgetHeader(
            iconRes = R.drawable.ic_widget_space,
            title = projection.title,
            badgeText = if (projection.hasUnreadChanges) context.getString(R.string.widget_space_updated_badge) else null,
            badgeAttention = projection.hasUnreadChanges,
            onTitleClick = openSpace,
            refreshKind = RefreshWidgetAction.KindSpace,
        )
        Spacer(GlanceModifier.height(headerGap))

        if (liveSnapshot != null) {
            val rv = RemoteViews(context.packageName, R.layout.widget_canvas_image).apply {
                setImageViewUri(R.id.widget_canvas_image, liveSnapshot.uri)
            }
            Box(
                modifier = GlanceModifier
                    .defaultWeight()
                    .fillMaxWidth()
                    .cornerRadius(14.dp),
            ) {
                AndroidRemoteViews(
                    remoteViews = rv,
                    modifier = GlanceModifier.fillMaxSize(),
                )
            }
        } else {
            if (projection.metrics.isNotEmpty()) {
                val metricsToShow = when {
                    compact -> projection.metrics.take(2)
                    tall -> projection.metrics.take(4)
                    else -> projection.metrics.take(2)
                }
                if (compact) {
                    metricsToShow.forEachIndexed { idx, metric ->
                        Box(GlanceModifier.fillMaxWidth().padding(top = if (idx > 0) 6.dp else 0.dp)) {
                            MetricTile(metric, GlanceModifier.fillMaxWidth())
                        }
                    }
                } else {
                    metricsToShow.chunked(2).forEachIndexed { rowIdx, pair ->
                        // A Glance column draws ten children at most, so the gaps are padding and not rows of their own.
                        Row(modifier = GlanceModifier.fillMaxWidth().padding(top = if (rowIdx > 0) 6.dp else 0.dp)) {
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
                Column(modifier = GlanceModifier.fillMaxWidth().padding(bottom = 6.dp)) {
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
            }

            val maxLines = when {
                compact && projection.metrics.size >= 2 -> 0
                compact && projection.metrics.size == 1 -> 2
                tall && projection.metrics.isNotEmpty() -> 4
                tall -> 6
                projection.metrics.isNotEmpty() -> 2
                else -> 4
            }
            if (maxLines > 0 && projection.lines.isNotEmpty()) {
                Column(modifier = GlanceModifier.defaultWeight().fillMaxWidth()) {
                    projection.lines.take(maxLines).forEachIndexed { idx, line ->
                        Row(
                            modifier = GlanceModifier.fillMaxWidth().padding(top = if (idx > 0) 3.dp else 0.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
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
            } else if (projection.metrics.isEmpty() && projection.meters.isEmpty()) {
                val hintRes = when {
                    projection.viewKind == SpaceViewKind.Canvas && projection.hasDetail -> R.string.widget_space_open_canvas
                    !projection.hasDetail -> R.string.widget_space_syncing_hint
                    else -> R.string.widget_space_open_hint
                }
                Box(
                    modifier = GlanceModifier.defaultWeight().fillMaxWidth(),
                    contentAlignment = Alignment.CenterStart,
                ) {
                    Text(
                        text = context.getString(hintRes),
                        style = TextStyle(color = ReiWidgetColors.supporting, fontSize = 12.sp),
                        maxLines = 2,
                    )
                }
            } else {
                Spacer(GlanceModifier.defaultWeight())
            }
        }

        val footerParts = buildList {
            if (projection.viewKind == SpaceViewKind.Canvas) {
                add(context.getString(R.string.widget_space_canvas_badge))
            }
            projection.lastSyncedAt?.let { synced ->
                val age = formatRelativeAge(synced)
                if (age.isNotBlank()) add(age)
            }
        }
        if (footerParts.isNotEmpty()) {
            Spacer(GlanceModifier.height(4.dp))
            Text(
                text = footerParts.joinToString(" · "),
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
