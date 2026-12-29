package dev.rei.android.feature.chat

import dev.rei.android.data.Message
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ChatWindowMergeTest {
    private fun msg(id: String, at: Long, text: String = id) =
        Message(id = id, role = "user", text = text, status = "complete", createdAt = at)

    @Test
    fun slidingLiveWindowPreservesEvictedPrefixInOlderWithoutDuplicates() {
        val older = listOf(msg("m1", 1), msg("m2", 2))
        val prevLive = listOf(msg("m3", 3), msg("m4", 4), msg("m5", 5))
        val nextLive = listOf(msg("m4", 4, "m4-updated"), msg("m5", 5), msg("m6", 6))

        val (merged, loaded) = mergeLiveWindowIntoOlder(older, true, prevLive, nextLive, nextBefore = "m4")

        assertTrue(loaded)
        assertEquals(listOf("m1", "m2", "m3"), merged.map { it.id })
    }

    @Test
    fun tailChangesWithoutFrontEvictionLeaveOlderUnchanged() {
        val older = listOf(msg("m1", 1))
        val prevLive = listOf(msg("m2", 2), msg("m3", 3), msg("m4", 4))
        val nextLive = listOf(msg("m2", 2), msg("m3", 3, "edited"))

        val (merged, loaded) = mergeLiveWindowIntoOlder(older, true, prevLive, nextLive, nextBefore = "m2")

        assertTrue(loaded)
        assertEquals(listOf("m1"), merged.map { it.id })
    }

    @Test
    fun burstBeyondWindowSizeRetainsEntirePreviousLiveWindow() {
        val older = listOf(msg("m1", 1))
        val prevLive = listOf(msg("m2", 2), msg("m3", 3))
        val nextLive = listOf(msg("m4", 4), msg("m5", 5))

        val (merged, loaded) = mergeLiveWindowIntoOlder(older, true, prevLive, nextLive, nextBefore = "m4")

        assertTrue(loaded)
        assertEquals(listOf("m1", "m2", "m3"), merged.map { it.id })
    }

    @Test
    fun chatResetClearsOlderAndLoadedFlag() {
        val older = listOf(msg("m1", 1))
        val prevLive = listOf(msg("m2", 2))

        val (merged, loaded) = mergeLiveWindowIntoOlder(older, true, prevLive, emptyList(), nextBefore = null)

        assertTrue(merged.isEmpty())
        assertFalse(loaded)
    }

    @Test
    fun doesNothingBeforeOlderPagesAreLoaded() {
        val prevLive = listOf(msg("m1", 1), msg("m2", 2))
        val nextLive = listOf(msg("m2", 2), msg("m3", 3))

        val (merged, loaded) = mergeLiveWindowIntoOlder(emptyList(), false, prevLive, nextLive, nextBefore = "m2")

        assertTrue(merged.isEmpty())
        assertFalse(loaded)
    }
}
