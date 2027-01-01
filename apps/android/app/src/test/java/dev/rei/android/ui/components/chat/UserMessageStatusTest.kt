package dev.rei.android.ui.components.chat

import dev.rei.android.R
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class UserMessageStatusTest {
    @Test
    fun showsSteeringOrQueuedOnlyWhilePending() {
        assertEquals(R.string.chat_msg_steering, userMessageStatusRes("pending", steering = true))
        assertEquals(R.string.chat_msg_queued, userMessageStatusRes("pending", steering = false))
        assertNull(userMessageStatusRes("complete", steering = true))
        assertNull(userMessageStatusRes("complete", steering = false))
        assertEquals(R.string.chat_msg_cancelled, userMessageStatusRes("aborted", steering = true))
        assertEquals(R.string.chat_msg_cancelled, userMessageStatusRes("aborted", steering = false))
    }
}
