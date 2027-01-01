package dev.rei.android.feature.settings

import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.cancel
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Before
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class SettingsSupportTest {
    private val dispatcher = StandardTestDispatcher()
    private val models = mutableListOf<SettingsScreenViewModel>()

    @Before
    fun setUp() {
        Dispatchers.setMain(dispatcher)
    }

    @After
    fun tearDown() {
        models.forEach { it.viewModelScope.cancel() }
        models.clear()
        Dispatchers.resetMain()
    }

    private fun model() = SettingsScreenViewModel().also { models += it }

    @Test
    fun distinctSlotsWithSameKeyKeepIndependentResources() = runTest(dispatcher) {
        val vm = model()
        val key = "api"
        val docs = vm.resource("memory.docs", key) { listOf("doc1") }
        val names = vm.resource("memory.agentNames", key) { mapOf("a1" to "Rei") }

        assertNotSame(docs, names)
        advanceUntilIdle()

        assertEquals(listOf("doc1"), docs.value)
        assertEquals(mapOf("a1" to "Rei"), names.value)
    }

    @Test
    fun distinctSlotsWithDifferentKeysDoNotResetEachOther() = runTest(dispatcher) {
        val vm = model()
        val agents = vm.resource("usage.agents", "api") { mapOf("a1" to "Rei") }
        val report = vm.resource("usage.report", "30d") { 42 }
        advanceUntilIdle()

        // Recomposition-like second lookup with different keys per slot preserves loaded values.
        assertSame(agents, vm.resource("usage.agents", "api") { error("should not reload") })
        assertSame(report, vm.resource("usage.report", "30d") { error("should not reload") })
        assertEquals(mapOf("a1" to "Rei"), agents.value)
        assertEquals(42, report.value)
    }

    @Test
    fun sameSlotReloadsWhenKeyChanges() = runTest(dispatcher) {
        val vm = model()
        val first = vm.resource("memory.history", "line-1") { "v1" }
        advanceUntilIdle()
        assertEquals("v1", first.value)

        val changed = vm.resource("memory.history", "line-2") { "v2" }
        assertNull(changed.value)
        advanceUntilIdle()
        assertEquals("v2", changed.value)
    }

    @Test
    fun comingBackToAScreenLoadsItAgainButItsFirstShowingDoesNot() = runTest(dispatcher) {
        val vm = model()
        var loads = 0
        val list = vm.resource("connectors.list", "api") { ++loads }
        vm.entered("connectors.list")
        advanceUntilIdle()
        assertEquals(1, loads)

        // A sub-page was open in between: what it changed must show, and the old list stays until then.
        vm.entered("connectors.list")
        assertEquals(1, list.value)
        advanceUntilIdle()
        assertEquals(2, list.value)
    }

    @Test
    fun whatAWriteReturnedIsNotReplacedByAnOlderAnswer() = runTest(dispatcher) {
        val vm = model()
        val slow = CompletableDeferred<String>()
        val connector = vm.resource("connectors.detail", "c1") { slow.await() }
        runCurrent()
        connector.set("allowed everything")
        assertEquals(false, connector.loading)
        slow.complete("always ask")
        advanceUntilIdle()
        assertEquals("allowed everything", connector.value)
        // A rotated screen asks for the same slot and gets what was set.
        assertEquals("allowed everything", vm.resource("connectors.detail", "c1") { "always ask" }.value)
    }

    @Test
    fun refreshSaysWhetherTheNewDataArrived() = runTest(dispatcher) {
        val vm = model()
        var fail = false
        val data = vm.resource("runtime.settings", "api") { if (fail) error("offline") else "saved" }
        advanceUntilIdle()
        assertEquals(true, data.refresh())
        fail = true
        assertEquals(false, data.refresh())
        assertEquals("saved", data.value)
    }

    @Test
    fun anEditOutlivesItsScreenAndKeepsItsOwnSlot() = runTest(dispatcher) {
        val vm = model()
        vm.state<String?>("runtime.edited") { null }.value = "typed"
        assertEquals("typed", vm.state<String?>("runtime.edited") { null }.value)
        assertNull(vm.state<String?>("models.edited") { null }.value)
    }
}
