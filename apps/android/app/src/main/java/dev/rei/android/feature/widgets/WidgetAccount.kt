package dev.rei.android.feature.widgets

/**
 * Ties background widget work to the sign-in it began with. A refresh can run for 20 seconds, so its answers may arrive after
 * you disconnect; [write] drops those instead of storing them again.
 */
internal object WidgetAccount {
    private var account = 0L

    @Synchronized
    fun current(): Long = account

    /** The signed-in account is being cleared. Once this returns, no write of earlier work is running or will start. */
    @Synchronized
    fun end() {
        account++
    }

    /** Runs [block] while the account that was [current] as [began] is still signed in. False: it was skipped. */
    @Synchronized
    fun write(began: Long, block: () -> Unit): Boolean {
        if (began != account) return false
        block()
        return true
    }
}
