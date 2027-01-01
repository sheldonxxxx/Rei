package dev.rei.android.feature.widgets

import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import androidx.glance.GlanceId
import androidx.glance.appwidget.GlanceAppWidgetManager
import androidx.glance.appwidget.updateAll
import androidx.work.Constraints
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import dev.rei.android.data.ReiApi
import dev.rei.android.di.AppContainer
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** The home-screen widgets, each with its own data. */
enum class WidgetKind { QuickAsk, Activity, Space, Chats, Knowledge }

/**
 * Coordinates Glance widget redraws and WorkManager periodic/on-demand background refreshes.
 */
object WidgetUpdater {
    private const val PeriodicWorkName = "rei_widget_refresh"
    private const val ImmediateWorkName = "rei_widget_refresh_now"
    private const val ActivityPauseMs = 600L
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val revisions = WidgetKind.entries.associateWith { MutableStateFlow(0L) }

    /** Monotonically incremented before a redraw of [kind] so its active Glance sessions reload fresh data. */
    fun revision(kind: WidgetKind): StateFlow<Long> = revisions.getValue(kind).asStateFlow()

    /** Marks the data of [kinds] as changed; with none given, of every widget. */
    fun bumpRevision(vararg kinds: WidgetKind) {
        for (kind in if (kinds.isEmpty()) WidgetKind.entries.toList() else kinds.asList()) revisions.getValue(kind).update { it + 1L }
    }

    suspend fun refreshAll(context: Context) {
        val app = context.applicationContext
        bumpRevision()
        runCatching { QuickAskWidget().updateAll(app) }
        runCatching { ActivityWidget().updateAll(app) }
        runCatching { PinnedSpaceWidget().updateAll(app) }
        runCatching { AgentsChatsWidget().updateAll(app) }
        runCatching { PinnedKnowledgeWidget().updateAll(app) }
    }

    suspend fun refreshDataWidgets(context: Context) {
        val app = context.applicationContext
        bumpRevision(WidgetKind.Space, WidgetKind.Chats, WidgetKind.Knowledge)
        runCatching { PinnedSpaceWidget().updateAll(app) }
        runCatching { AgentsChatsWidget().updateAll(app) }
        runCatching { PinnedKnowledgeWidget().updateAll(app) }
    }

    fun refreshAllAsync(context: Context) {
        val app = context.applicationContext
        scope.launch { refreshAll(app) }
    }

    fun refreshDataWidgetsAsync(context: Context) {
        val app = context.applicationContext
        scope.launch { refreshDataWidgets(app) }
    }

    fun refreshActivityAsync(context: Context) {
        val app = context.applicationContext
        scope.launch {
            bumpRevision(WidgetKind.Activity, WidgetKind.QuickAsk)
            runCatching { ActivityWidget().updateAll(app) }
            runCatching { QuickAskWidget().updateAll(app) }
        }
    }

    private class ActivityUpdate(val account: Long, val build: () -> WidgetActivitySnapshot)
    private val newestActivity = AtomicReference<ActivityUpdate?>(null)
    private val activityWaiting = AtomicBoolean(false)

    /**
     * Takes the app's live activity into the widgets. It may be called for every event of a running chat: only the newest one
     * is used, at most every [ActivityPauseMs], and nothing is stored or redrawn when it shows the same as before.
     */
    fun showActivity(context: Context, build: () -> WidgetActivitySnapshot) {
        val app = context.applicationContext
        newestActivity.set(ActivityUpdate(WidgetAccount.current(), build))
        if (!activityWaiting.compareAndSet(false, true)) return
        scope.launch {
            delay(ActivityPauseMs)
            activityWaiting.set(false)
            val update = newestActivity.getAndSet(null) ?: return@launch
            val snapshot = update.build()
            if (!activityChanged(WidgetStore.loadActivitySnapshot(app), snapshot)) return@launch
            if (WidgetAccount.write(update.account) { WidgetStore.saveActivitySnapshot(app, snapshot) }) refreshActivityAsync(app)
        }
    }

    fun refreshKnowledgeAsync(context: Context) {
        val app = context.applicationContext
        scope.launch {
            bumpRevision(WidgetKind.Knowledge)
            runCatching { PinnedKnowledgeWidget().updateAll(app) }
        }
    }

    fun refreshSpacesAsync(context: Context) {
        val app = context.applicationContext
        scope.launch {
            bumpRevision(WidgetKind.Space)
            runCatching { PinnedSpaceWidget().updateAll(app) }
        }
    }

    fun refreshAgentsChatsAsync(context: Context) {
        val app = context.applicationContext
        scope.launch {
            bumpRevision(WidgetKind.Chats, WidgetKind.QuickAsk)
            runCatching { AgentsChatsWidget().updateAll(app) }
            runCatching { QuickAskWidget().updateAll(app) }
        }
    }

    /**
     * Re-triggers a widget redraw shortly after `ACTION_APPWIDGET_CONFIGURE` finishes so launchers that
     * ignore updates sent before `RESULT_OK` (or finalize widget dimensions afterwards) still show fresh content.
     */
    fun schedulePostConfigRefresh(
        context: Context,
        appWidgetId: Int,
        updateWidget: suspend (Context, GlanceId) -> Unit,
    ) {
        val app = context.applicationContext
        scope.launch {
            delay(350L)
            bumpRevision()
            runCatching {
                val glanceId = GlanceAppWidgetManager(app).getGlanceIdBy(appWidgetId)
                updateWidget(app, glanceId)
            }
        }
    }

    suspend fun hasAnyWidgets(context: Context): Boolean {
        val app = context.applicationContext
        val hasAppWidgets = runCatching {
            val awm = AppWidgetManager.getInstance(app)
            val receivers = listOf(
                QuickAskWidgetReceiver::class.java,
                ActivityWidgetReceiver::class.java,
                PinnedSpaceWidgetReceiver::class.java,
                AgentsChatsWidgetReceiver::class.java,
                PinnedKnowledgeWidgetReceiver::class.java,
            )
            receivers.any { cls -> awm.getAppWidgetIds(ComponentName(app, cls)).isNotEmpty() }
        }.getOrDefault(false)
        if (hasAppWidgets) return true

        val manager = GlanceAppWidgetManager(app)
        return runCatching {
            manager.getGlanceIds(QuickAskWidget::class.java).isNotEmpty() ||
                manager.getGlanceIds(ActivityWidget::class.java).isNotEmpty() ||
                manager.getGlanceIds(PinnedSpaceWidget::class.java).isNotEmpty() ||
                manager.getGlanceIds(AgentsChatsWidget::class.java).isNotEmpty() ||
                manager.getGlanceIds(PinnedKnowledgeWidget::class.java).isNotEmpty()
        }.getOrDefault(false)
    }

    fun schedulePeriodicRefresh(context: Context) {
        val request = PeriodicWorkRequestBuilder<WidgetRefreshWorker>(30, TimeUnit.MINUTES)
            .setConstraints(
                Constraints.Builder()
                    .setRequiredNetworkType(NetworkType.CONNECTED)
                    .build(),
            )
            .build()
        runCatching {
            WorkManager.getInstance(context.applicationContext).enqueueUniquePeriodicWork(
                PeriodicWorkName,
                ExistingPeriodicWorkPolicy.KEEP,
                request,
            )
        }
    }

    fun cancelPeriodicRefresh(context: Context) {
        runCatching {
            WorkManager.getInstance(context.applicationContext).cancelUniqueWork(PeriodicWorkName)
        }
    }

    /** Stops a running or waiting refresh. Signing in again schedules the periodic one anew. */
    fun cancelRefreshes(context: Context) {
        cancelPeriodicRefresh(context)
        runCatching { WorkManager.getInstance(context.applicationContext).cancelUniqueWork(ImmediateWorkName) }
    }

    fun syncPeriodicScheduleAsync(context: Context) {
        val app = context.applicationContext
        scope.launch {
            if (hasAnyWidgets(app)) schedulePeriodicRefresh(app) else cancelPeriodicRefresh(app)
        }
    }

    fun enqueueImmediateRefresh(context: Context) {
        val request = OneTimeWorkRequestBuilder<WidgetRefreshWorker>()
            .setConstraints(
                Constraints.Builder()
                    .setRequiredNetworkType(NetworkType.CONNECTED)
                    .build(),
            )
            .build()
        runCatching {
            WorkManager.getInstance(context.applicationContext).enqueueUniqueWork(
                ImmediateWorkName,
                ExistingWorkPolicy.REPLACE,
                request,
            )
        }
    }
}

/**
 * Returns the live session API if restored, or constructs one from saved credentials on cold start
 * (for example when a widget config activity launches before `SessionRepository.restore()` finishes).
 */
internal suspend fun resolveWidgetApi(container: AppContainer): ReiApi? {
    container.sessionRepository.currentApi?.let { return it }
    val saved = withContext(Dispatchers.IO) { runCatching { container.credentials.load() }.getOrNull() }
    val token = saved?.token ?: return null
    return ReiApi(saved.serverUrl, token)
}
