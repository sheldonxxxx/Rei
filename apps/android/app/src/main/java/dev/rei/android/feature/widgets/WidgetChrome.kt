package dev.rei.android.feature.widgets

import androidx.annotation.DrawableRes
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.glance.ColorFilter
import androidx.glance.GlanceComposable
import androidx.glance.GlanceModifier
import androidx.glance.Image
import androidx.glance.ImageProvider
import androidx.glance.LocalContext
import androidx.glance.action.Action
import androidx.glance.action.actionParametersOf
import androidx.glance.action.actionStartActivity
import androidx.glance.action.clickable
import androidx.glance.appwidget.GlanceAppWidget
import androidx.glance.appwidget.action.actionRunCallback
import androidx.glance.appwidget.appWidgetBackground
import androidx.glance.appwidget.cornerRadius
import androidx.glance.appwidget.provideContent
import androidx.glance.background
import androidx.glance.layout.Alignment
import androidx.glance.layout.Box
import androidx.glance.layout.Column
import androidx.glance.layout.ColumnScope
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
import androidx.glance.unit.ColorProvider
import dev.rei.android.MainActivity
import dev.rei.android.R
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.mapLatest
import kotlinx.coroutines.withContext

/**
 * Runs [load] initially and re-runs it whenever the [WidgetUpdater.revision] of this [kind] advances, so updates received
 * while a Glance `AppWidgetSession` is still active immediately recompose fresh data instead of showing
 * stale values captured outside `provideContent`.
 */
@OptIn(ExperimentalCoroutinesApi::class)
internal suspend fun <T> GlanceAppWidget.provideReactiveWidgetContent(
    kind: WidgetKind,
    load: suspend () -> T,
    content: @GlanceComposable @Composable (T) -> Unit,
) {
    val revision = WidgetUpdater.revision(kind)
    val startRevision = revision.value
    val initial = withContext(Dispatchers.IO) { load() }
    val updates = revision
        .filter { it != startRevision }
        .mapLatest { withContext(Dispatchers.IO) { load() } }
    provideContent {
        val state by updates.collectAsState(initial = initial)
        ReiWidgetTheme {
            content(state)
        }
    }
}

@Composable
@GlanceComposable
fun WidgetCard(
    modifier: GlanceModifier = GlanceModifier,
    padding: Dp = 12.dp,
    onClick: Action? = null,
    content: @GlanceComposable @Composable ColumnScope.() -> Unit,
) {
    val clickMod = if (onClick != null) modifier.clickable(onClick) else modifier
    Column(
        modifier = clickMod
            .fillMaxSize()
            .appWidgetBackground()
            .background(ReiWidgetColors.card)
            .cornerRadius(20.dp)
            .padding(padding),
        content = content,
    )
}

@Composable
@GlanceComposable
fun WidgetHeader(
    @DrawableRes iconRes: Int,
    title: String,
    badgeText: String? = null,
    badgeAttention: Boolean = false,
    onTitleClick: Action? = null,
    refreshKind: String? = null,
    trailingAction: (@GlanceComposable @Composable () -> Unit)? = null,
) {
    val context = LocalContext.current
    Row(
        modifier = GlanceModifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Row(
            modifier = (if (onTitleClick != null) GlanceModifier.clickable(onTitleClick) else GlanceModifier)
                .defaultWeight(),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Image(
                provider = ImageProvider(iconRes),
                contentDescription = null,
                modifier = GlanceModifier.size(16.dp),
                colorFilter = ColorFilter.tint(if (badgeAttention) ReiWidgetColors.attention else ReiWidgetColors.primary),
            )
            Spacer(GlanceModifier.width(6.dp))
            Text(
                text = title,
                style = TextStyle(
                    color = ReiWidgetColors.foreground,
                    fontSize = 13.sp,
                    fontWeight = FontWeight.Medium,
                ),
                modifier = GlanceModifier.defaultWeight(),
                maxLines = 1,
            )
            if (!badgeText.isNullOrBlank()) {
                Spacer(GlanceModifier.width(6.dp))
                WidgetPill(
                    text = badgeText,
                    background = if (badgeAttention) ReiWidgetColors.attentionSoft else ReiWidgetColors.inset,
                    textColor = if (badgeAttention) ReiWidgetColors.attentionText else ReiWidgetColors.supporting,
                )
            }
        }
        if (trailingAction != null) {
            trailingAction()
        }
        if (refreshKind != null) {
            Box(
                modifier = GlanceModifier
                    .size(28.dp)
                    .cornerRadius(14.dp)
                    .clickable(
                        actionRunCallback<RefreshWidgetAction>(
                            actionParametersOf(RefreshWidgetAction.KindKey to refreshKind),
                        ),
                    ),
                contentAlignment = Alignment.Center,
            ) {
                Image(
                    provider = ImageProvider(R.drawable.ic_widget_refresh),
                    contentDescription = context.getString(R.string.widget_refresh_cd),
                    modifier = GlanceModifier.size(15.dp),
                    colorFilter = ColorFilter.tint(ReiWidgetColors.supporting),
                )
            }
        }
    }
}

@Composable
@GlanceComposable
fun WidgetPill(
    text: String,
    background: ColorProvider = ReiWidgetColors.inset,
    textColor: ColorProvider = ReiWidgetColors.supporting,
) {
    Box(
        modifier = GlanceModifier
            .background(background)
            .cornerRadius(10.dp)
            .padding(horizontal = 7.dp, vertical = 2.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = text,
            style = TextStyle(
                color = textColor,
                fontSize = 10.sp,
                fontWeight = FontWeight.Medium,
            ),
            maxLines = 1,
        )
    }
}

@Composable
@GlanceComposable
fun WidgetDivider(modifier: GlanceModifier = GlanceModifier) {
    Box(
        modifier = modifier
            .fillMaxWidth()
            .height(1.dp)
            .background(ReiWidgetColors.border),
    ) {}
}

@Composable
@GlanceComposable
fun SignedOutWidgetView(compact: Boolean = false) {
    val context = LocalContext.current
    WidgetCard(onClick = actionStartActivity<MainActivity>()) {
        if (compact) {
            Row(
                modifier = GlanceModifier.fillMaxSize(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                Image(
                    provider = ImageProvider(R.drawable.ic_widget_chat),
                    contentDescription = null,
                    modifier = GlanceModifier.size(18.dp),
                    colorFilter = ColorFilter.tint(ReiWidgetColors.primary),
                )
                Spacer(GlanceModifier.width(8.dp))
                Text(
                    text = context.getString(R.string.widget_sign_in),
                    style = TextStyle(
                        color = ReiWidgetColors.foreground,
                        fontSize = 13.sp,
                        fontWeight = FontWeight.Medium,
                    ),
                    maxLines = 1,
                )
            }
        } else {
            Column(
                modifier = GlanceModifier.fillMaxSize(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                Image(
                    provider = ImageProvider(R.drawable.rei_portrait),
                    contentDescription = null,
                    modifier = GlanceModifier.size(34.dp).cornerRadius(17.dp),
                )
                Spacer(GlanceModifier.height(6.dp))
                Text(
                    text = context.getString(R.string.widget_sign_in),
                    style = TextStyle(
                        color = ReiWidgetColors.foreground,
                        fontSize = 13.sp,
                        fontWeight = FontWeight.Medium,
                    ),
                    maxLines = 1,
                )
                Spacer(GlanceModifier.height(2.dp))
                Text(
                    text = context.getString(R.string.widget_sign_in_hint),
                    style = TextStyle(color = ReiWidgetColors.supporting, fontSize = 11.sp),
                    maxLines = 1,
                )
            }
        }
    }
}

@Composable
@GlanceComposable
fun EmptyWidgetView(
    @DrawableRes iconRes: Int,
    title: String,
    subtitle: String? = null,
) {
    Column(
        modifier = GlanceModifier.fillMaxSize(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Image(
            provider = ImageProvider(iconRes),
            contentDescription = null,
            modifier = GlanceModifier.size(20.dp),
            colorFilter = ColorFilter.tint(ReiWidgetColors.supporting),
        )
        Spacer(GlanceModifier.height(6.dp))
        Text(
            text = title,
            style = TextStyle(
                color = ReiWidgetColors.foreground,
                fontSize = 12.sp,
                fontWeight = FontWeight.Medium,
            ),
            maxLines = 1,
        )
        if (!subtitle.isNullOrBlank()) {
            Spacer(GlanceModifier.height(2.dp))
            Text(
                text = subtitle,
                style = TextStyle(color = ReiWidgetColors.supporting, fontSize = 11.sp),
                maxLines = 2,
            )
        }
    }
}

/** Concise relative timestamp for widget footers. */
fun formatRelativeAge(timestampMs: Long, nowMs: Long = System.currentTimeMillis()): String {
    if (timestampMs <= 0L) return ""
    val diffSec = ((nowMs - timestampMs) / 1000L).coerceAtLeast(0L)
    return when {
        diffSec < 60L -> "Just now"
        diffSec < 3600L -> "${diffSec / 60L}m"
        diffSec < 86_400L -> "${diffSec / 3600L}h"
        else -> "${diffSec / 86_400L}d"
    }
}
