package dev.rei.android.data.offline

import android.content.Context
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import java.util.concurrent.TimeUnit

/** Queues the one unique sync chain; WorkManager owns retries, process death and network constraints. */
object SyncScheduler {
    const val Tag = "rei_sync"
    const val UniqueConnected = "rei_sync_outbox"
    const val UniqueUnmetered = "rei_sync_media_unmetered"

    fun enqueue(context: Context, requiresUnmetered: Boolean = false) {
        val network = if (requiresUnmetered) NetworkType.UNMETERED else NetworkType.CONNECTED
        val request = OneTimeWorkRequestBuilder<SyncWorker>()
            .setConstraints(Constraints.Builder().setRequiredNetworkType(network).build())
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
            .addTag(Tag)
            .build()
        WorkManager.getInstance(context).enqueueUniqueWork(
            if (requiresUnmetered) UniqueUnmetered else UniqueConnected,
            ExistingWorkPolicy.APPEND_OR_REPLACE,
            request,
        )
    }

    fun cancelAll(context: Context) {
        WorkManager.getInstance(context).cancelAllWorkByTag(Tag)
    }
}
