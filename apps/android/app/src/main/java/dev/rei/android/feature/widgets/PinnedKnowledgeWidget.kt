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
import androidx.glance.action.actionParametersOf
import androidx.glance.appwidget.action.actionStartActivity
import androidx.glance.action.clickable
import androidx.glance.appwidget.GlanceAppWidget
import androidx.glance.appwidget.GlanceAppWidgetManager
import androidx.glance.appwidget.GlanceAppWidgetReceiver
import androidx.glance.appwidget.SizeMode
import androidx.glance.appwidget.action.actionRunCallback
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
import androidx.glance.text.TextDecoration
import androidx.glance.text.TextStyle
import dev.rei.android.R
import dev.rei.android.ReiApplication

/**
 * Widget 5: Pinned Knowledge Page / Checklist (`2×2`, `4×2`, `4×3+`).
 * Supports interactive GFM task toggling and quick offline append through the existing sync queue.
 */
class PinnedKnowledgeWidget : GlanceAppWidget() {
    override val sizeMode = SizeMode.Responsive(
        setOf(
            DpSize(140.dp, 110.dp),
            DpSize(250.dp, 140.dp),
            DpSize(250.dp, 220.dp),
        ),
    )

    override suspend fun provideGlance(context: Context, id: GlanceId) {
        val appWidgetId = runCatching { GlanceAppWidgetManager(context).getAppWidgetId(id) }.getOrDefault(-1)
        provideReactiveWidgetContent(
            kind = WidgetKind.Knowledge,
            load = {
                val signedIn = WidgetStore.isSignedIn(context)
                val config = if (appWidgetId >= 0) WidgetStore.loadKnowledgeConfig(context, appWidgetId) else null
                val data = if (signedIn && config != null) {
                    val app = context.applicationContext as? ReiApplication
                    val store = app?.container?.offlineStore
                    val node = if (config.pageId == KNOWLEDGE_INBOX_SENTINEL) {
                        store?.inboxNode()
                    } else {
                        store?.knowledgeNode(config.pageId)
                    }
                    if (node == null) {
                        null
                    } else {
                        val body = store?.knowledgeBody(node.id)
                        val content = body?.let { parseKnowledgeForWidget(it.body, maxTasks = 7, maxPreviewLines = 6) }
                        KnowledgeWidgetData(
                            pageId = node.id,
                            title = node.title.ifBlank { context.getString(R.string.share_knowledge_inbox) },
                            locked = node.locked,
                            dirty = body?.localDirty == true,
                            hasConflict = body?.conflictServerBody != null,
                            content = content,
                        )
                    }
                } else {
                    null
                }
                Triple(signedIn, config, data)
            },
        ) { (signedIn, config, data) ->
            when {
                !signedIn -> SignedOutWidgetView(compact = false)
                config == null -> KnowledgeUnconfiguredView(appWidgetId)
                data == null -> KnowledgeMissingView(appWidgetId)
                else -> KnowledgeWidgetContent(data)
            }
        }
    }
}

private data class KnowledgeWidgetData(
    val pageId: String,
    val title: String,
    val locked: Boolean,
    val dirty: Boolean,
    val hasConflict: Boolean,
    val content: KnowledgeWidgetContent?,
)

@Composable
@GlanceComposable
private fun KnowledgeUnconfiguredView(appWidgetId: Int) {
    val context = LocalContext.current
    val configIntent = Intent(context, KnowledgeWidgetConfigActivity::class.java).apply {
        putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, appWidgetId)
        flags = Intent.FLAG_ACTIVITY_NEW_TASK
    }
    WidgetCard(onClick = actionStartActivity(configIntent)) {
        EmptyWidgetView(
            iconRes = R.drawable.ic_widget_knowledge,
            title = context.getString(R.string.widget_knowledge_choose_title),
            subtitle = context.getString(R.string.widget_knowledge_choose_hint),
        )
    }
}

@Composable
@GlanceComposable
private fun KnowledgeMissingView(appWidgetId: Int) {
    val context = LocalContext.current
    val configIntent = Intent(context, KnowledgeWidgetConfigActivity::class.java).apply {
        putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, appWidgetId)
        flags = Intent.FLAG_ACTIVITY_NEW_TASK
    }
    WidgetCard(onClick = actionStartActivity(configIntent)) {
        EmptyWidgetView(
            iconRes = R.drawable.ic_widget_knowledge,
            title = context.getString(R.string.widget_knowledge_unavailable),
            subtitle = context.getString(R.string.widget_knowledge_choose_hint),
        )
    }
}

@Composable
@GlanceComposable
private fun KnowledgeWidgetContent(data: KnowledgeWidgetData) {
    val context = LocalContext.current
    val size = LocalSize.current
    val openPage = actionStartActivity(widgetLaunchIntent(context, WidgetLaunchTarget.OpenKnowledgePage(data.pageId)))
    val quickAdd = actionStartActivity(WidgetCaptureActivity.quickNoteIntent(context, data.pageId))
    val content = data.content
    val progressBadge = if (content != null && content.totalTasks > 0) {
        "${content.completedTasks}/${content.totalTasks}"
    } else {
        null
    }
    val maxRows = when {
        size.height >= 210.dp -> 6
        size.height >= 140.dp -> 4
        else -> 2
    }

    WidgetCard {
        WidgetHeader(
            iconRes = R.drawable.ic_widget_knowledge,
            title = data.title,
            badgeText = progressBadge,
            onTitleClick = openPage,
            refreshKind = RefreshWidgetAction.KindKnowledge,
            trailingAction = if (!data.locked) {
                {
                    Box(
                        modifier = GlanceModifier
                            .size(28.dp)
                            .cornerRadius(14.dp)
                            .clickable(quickAdd),
                        contentAlignment = Alignment.Center,
                    ) {
                        Image(
                            provider = ImageProvider(R.drawable.ic_widget_add),
                            contentDescription = context.getString(R.string.widget_knowledge_add_cd),
                            modifier = GlanceModifier.size(16.dp),
                            colorFilter = ColorFilter.tint(ReiWidgetColors.primary),
                        )
                    }
                }
            } else null,
        )
        Spacer(GlanceModifier.height(6.dp))

        when {
            content == null -> {
                Box(modifier = GlanceModifier.defaultWeight().fillMaxWidth().clickable(openPage), contentAlignment = Alignment.Center) {
                    Text(
                        text = context.getString(R.string.widget_knowledge_loading_hint),
                        style = TextStyle(color = ReiWidgetColors.supporting, fontSize = 11.sp),
                    )
                }
            }
            content.tasks.isNotEmpty() -> {
                val canToggleInline = !data.locked && !data.hasConflict
                Column(modifier = GlanceModifier.defaultWeight().fillMaxWidth()) {
                    content.tasks.take(maxRows).forEachIndexed { idx, task ->
                        val rowAction = if (canToggleInline) {
                            actionRunCallback<ToggleKnowledgeTaskAction>(
                                actionParametersOf(
                                    ToggleKnowledgeTaskAction.PageIdKey to data.pageId,
                                    ToggleKnowledgeTaskAction.LineIndexKey to task.lineIndex,
                                ),
                            )
                        } else {
                            openPage
                        }
                        // A Glance column draws ten children at most, so the gap is padding and not a row of its own.
                        Row(
                            modifier = GlanceModifier
                                .fillMaxWidth()
                                .cornerRadius(8.dp)
                                .clickable(rowAction)
                                .padding(start = 4.dp, end = 4.dp, top = if (idx > 0) 7.dp else 4.dp, bottom = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Image(
                                provider = ImageProvider(
                                    if (task.checked) R.drawable.ic_widget_check_on else R.drawable.ic_widget_check_off,
                                ),
                                contentDescription = null,
                                modifier = GlanceModifier.size(16.dp),
                                colorFilter = ColorFilter.tint(
                                    if (task.checked) ReiWidgetColors.supporting else ReiWidgetColors.primary,
                                ),
                            )
                            Spacer(GlanceModifier.width(8.dp))
                            Text(
                                text = task.text,
                                style = TextStyle(
                                    color = if (task.checked) ReiWidgetColors.supporting else ReiWidgetColors.foreground,
                                    fontSize = 12.sp,
                                    textDecoration = if (task.checked) TextDecoration.LineThrough else TextDecoration.None,
                                ),
                                maxLines = 1,
                            )
                        }
                    }
                }
            }
            content.previewLines.isNotEmpty() -> {
                Column(modifier = GlanceModifier.defaultWeight().fillMaxWidth().clickable(openPage)) {
                    content.previewLines.take(maxRows).forEachIndexed { idx, line ->
                        Text(
                            text = line,
                            modifier = GlanceModifier.padding(top = if (idx > 0) 3.dp else 0.dp),
                            style = TextStyle(color = ReiWidgetColors.foreground, fontSize = 12.sp),
                            maxLines = 1,
                        )
                    }
                }
            }
            else -> {
                Box(modifier = GlanceModifier.defaultWeight().fillMaxWidth().clickable(openPage), contentAlignment = Alignment.Center) {
                    EmptyWidgetView(
                        iconRes = R.drawable.ic_widget_knowledge,
                        title = context.getString(R.string.widget_knowledge_empty_page),
                    )
                }
            }
        }

        if (data.hasConflict) {
            Spacer(GlanceModifier.height(4.dp))
            Text(
                text = context.getString(R.string.widget_knowledge_conflict),
                style = TextStyle(
                    color = ReiWidgetColors.attentionText,
                    fontSize = 10.sp,
                    fontWeight = FontWeight.Medium,
                ),
                maxLines = 1,
                modifier = GlanceModifier.clickable(openPage),
            )
        } else if (data.dirty) {
            Spacer(GlanceModifier.height(4.dp))
            Text(
                text = context.getString(R.string.widget_knowledge_waiting_sync),
                style = TextStyle(color = ReiWidgetColors.supporting, fontSize = 10.sp),
                maxLines = 1,
            )
        }
    }
}

class PinnedKnowledgeWidgetReceiver : GlanceAppWidgetReceiver() {
    override val glanceAppWidget: GlanceAppWidget = PinnedKnowledgeWidget()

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
        appWidgetIds.forEach { WidgetStore.removeKnowledgeConfig(context, it) }
    }
}
