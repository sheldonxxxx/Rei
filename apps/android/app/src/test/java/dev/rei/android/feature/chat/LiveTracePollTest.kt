package dev.rei.android.feature.chat

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class LiveTracePollTest {
    @Test
    fun pollsOnlyWhileARunIsGoing() = runTest {
        val busy = MutableStateFlow(false)
        val ticks = mutableListOf<Long>()
        val job = launch { liveTracePoll(busy).collect { ticks += testScheduler.currentTime } }
        runCurrent()
        assertEquals(emptyList<Long>(), ticks)

        busy.value = true
        advanceTimeBy(LiveTracePollMs * 2)
        runCurrent()
        assertEquals(listOf(LiveTracePollMs, LiveTracePollMs * 2), ticks)

        busy.value = false
        runCurrent()
        advanceTimeBy(LiveTracePollMs * 3)
        runCurrent()
        assertEquals(listOf(LiveTracePollMs, LiveTracePollMs * 2), ticks)
        job.cancel()
    }

    @Test
    fun aLaterRunPollsFromItsOwnStart() = runTest {
        val busy = MutableStateFlow(true)
        val ticks = mutableListOf<Long>()
        val job = launch { liveTracePoll(busy).collect { ticks += testScheduler.currentTime } }

        advanceTimeBy(LiveTracePollMs)
        runCurrent()
        busy.value = false
        runCurrent()
        advanceTimeBy(LiveTracePollMs * 2)
        runCurrent()
        busy.value = true
        runCurrent()
        advanceTimeBy(LiveTracePollMs)
        runCurrent()

        assertEquals(listOf(LiveTracePollMs, LiveTracePollMs * 4), ticks)
        job.cancel()
    }
}
