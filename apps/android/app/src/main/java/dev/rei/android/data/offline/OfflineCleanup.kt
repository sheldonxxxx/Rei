package dev.rei.android.data.offline

import android.content.Context
import android.provider.DocumentsContract
import dev.rei.android.BuildConfig
import dev.rei.android.feature.share.DirectShareManager
import dev.rei.android.feature.widgets.WidgetAccount
import dev.rei.android.feature.widgets.WidgetStore
import dev.rei.android.feature.widgets.WidgetUpdater

/** Everything that belongs to the signed-in account and must disappear when it is disconnected. */
object OfflineCleanup {
    val Authority: String get() = "${BuildConfig.APPLICATION_ID}.documents"

    fun run(context: Context, store: OfflineStore, handoff: ShareHandoffStore? = null) {
        SyncScheduler.cancelAll(context)
        // First of all: a widget refresh still under way must not store its answers after the wipe.
        WidgetAccount.end()
        WidgetUpdater.cancelRefreshes(context)
        store.wipe()
        OfflinePaths(context).purge()
        DirectShareManager.clear(context)
        handoff?.clear()
        WidgetStore.clearAccountData(context, wipeLocal = true)
        WidgetUpdater.refreshAllAsync(context)
        runCatching {
            context.contentResolver.notifyChange(DocumentsContract.buildRootsUri(Authority), null)
        }
    }
}
