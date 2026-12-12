package dev.rei.android.data.offline

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/** A share that chose Chat: applied by the open chat's composer, which uploads the staged files when the app reaches it. */
data class PendingShareHandoff(
    val sessionId: String,
    val text: String,
    val files: List<StagedFile>,
)

/**
 * A one-slot handoff between ShareActivity and the signed-in app. It lives in the application container, so both
 * activities share it without serialising private file paths through an Intent.
 */
class ShareHandoffStore {
    private val mutable = MutableStateFlow<PendingShareHandoff?>(null)
    val pending: StateFlow<PendingShareHandoff?> = mutable.asStateFlow()

    fun offer(handoff: PendingShareHandoff) {
        mutable.value = handoff
    }

    fun consume(handoff: PendingShareHandoff) {
        if (mutable.value == handoff) mutable.value = null
    }

    fun clear() {
        mutable.value = null
    }
}
