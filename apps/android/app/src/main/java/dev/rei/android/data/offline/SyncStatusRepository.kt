package dev.rei.android.data.offline

import dev.rei.android.di.AppDispatchers
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** What the shell shows about local work: pending, failed and conflicted outbox rows. */
data class SyncStatus(
    val pending: Int = 0,
    val failed: Int = 0,
    val conflicts: Int = 0,
    val items: List<OutboxItem> = emptyList(),
) {
    val needsAttention: Boolean get() = failed > 0 || conflicts > 0
    val visible: Boolean get() = pending > 0 || needsAttention
}

class SyncStatusRepository(
    private val scope: CoroutineScope,
    private val store: OfflineStore,
    private val dispatchers: AppDispatchers = AppDispatchers(),
) {
    private val mutable = MutableStateFlow(SyncStatus())
    val state: StateFlow<SyncStatus> = mutable.asStateFlow()
    private var started = false

    fun start() {
        if (started) return
        started = true
        scope.launch(dispatchers.main) {
            store.changes.collectLatest { refresh() }
        }
        scope.launch(dispatchers.main) { refresh() }
    }

    fun refresh() {
        scope.launch(dispatchers.main) {
            val items = withContext(dispatchers.io) {
                store.outbox().filter { it.state != OutboxState.Syncing }
            }
            mutable.value = SyncStatus(
                pending = items.count { it.state == OutboxState.Pending },
                failed = items.count { it.state == OutboxState.Failed },
                conflicts = items.count { it.state == OutboxState.Conflict },
                items = items.sortedWith(compareBy({ it.state != OutboxState.Conflict }, { it.state != OutboxState.Failed }, { it.createdAt })),
            )
        }
    }
}
