package dev.rei.android.feature.widgets

import android.content.Context
import androidx.glance.appwidget.GlanceAppWidgetManager
import androidx.glance.appwidget.updateAll
import androidx.work.Constraints
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

/**
 * Coordinates Glance widget redraws and WorkManager periodic/on-demand background refreshes.
 */
object WidgetUpdater {
    private const val PeriodicWorkName = "rei_widget_refresh"
    private const val ImmediateWorkName = "rei_widget_refresh_now"
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    suspend fun refreshAll(context: Context) {
        val app = context.applicationContext
        runCatching { QuickAskWidget().updateAll(app) }
        runCatching { ActivityWidget().updateAll(app) }
        runCatching { PinnedSpaceWidget().updateAll(app) }
        runCatching { AgentsChatsWidget().updateAll(app) }
        runCatching { PinnedKnowledgeWidget().updateAll(app) }
    }

    suspend fun refreshDataWidgets(context: Context) {
        val app = context.applicationContext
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
            runCatching { ActivityWidget().updateAll(app) }
            runCatching { QuickAskWidget().updateAll(app) }
        }
    }

    fun refreshKnowledgeAsync(context: Context) {
        val app = context.applicationContext
        scope.launch {
            runCatching { PinnedKnowledgeWidget().updateAll(app) }
        }
    }

    fun refreshSpacesAsync(context: Context) {
        val app = context.applicationContext
        scope.launch {
            runCatching { PinnedSpaceWidget().updateAll(app) }
        }
    }

    fun refreshAgentsChatsAsync(context: Context) {
        val app = context.applicationContext
        scope.launch {
            runCatching { AgentsChatsWidget().updateAll(app) }
            runCatching { QuickAskWidget().updateAll(app) }
        }
    }

    suspend fun hasAnyWidgets(context: Context): Boolean {
        val manager = GlanceAppWidgetManager(context.applicationContext)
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
