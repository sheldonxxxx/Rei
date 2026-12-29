package dev.rei.android.data.offline

import android.content.Context
import androidx.work.CoroutineWorker
import androidx.work.WorkerParameters
import dev.rei.android.ReiApplication
import dev.rei.android.feature.widgets.WidgetUpdater
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.launch

/**
 * Runs the outbox with a network constraint. A batch of more than one upload, or more than 10 MiB staged in total,
 * becomes a foreground data-sync notification; a small batch stays invisible.
 */
class SyncWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result {
        val container = (applicationContext as ReiApplication).container
        val currentApi = container.sessionRepository.currentApi ?: return Result.success()
        val owner = container.offlineStore.ownerServerUrl()
        if (owner != null && owner != currentApi.serverUrl) return Result.success()
        val engine = container.syncEngine
        val batch = engine.batch()
        val uploads = container.offlineStore.outbox().count { it.stagedFilePath != null && it.state == OutboxState.Pending }
        val showProgress = uploads > 1 || batch.bytes > LargeUploadBytes
        val outcome = try {
            coroutineScope {
                val collector = if (showProgress) {
                    launch {
                        container.syncProgress.collect { progress ->
                            if (progress != null) {
                                runCatching {
                                    setForeground(
                                        UploadNotifications.foregroundInfo(
                                            applicationContext,
                                            progress.index,
                                            progress.total,
                                            progress.fileName,
                                        ),
                                    )
                                }
                            }
                        }
                    }
                } else {
                    null
                }
                try {
                    engine.drain()
                } finally {
                    collector?.cancel()
                }
            }
        } finally {
            container.syncProgress.value = null
            WidgetUpdater.refreshAllAsync(applicationContext)
        }

        return when {
            outcome.authFailure -> Result.failure()
            outcome.retry -> Result.retry()
            else -> Result.success()
        }
    }

    override suspend fun getForegroundInfo() = UploadNotifications.foregroundInfo(
        applicationContext,
        1,
        (applicationContext as ReiApplication).container.offlineStore.pendingCount().coerceAtLeast(1),
        null,
    )
}
