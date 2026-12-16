package dev.rei.android.feature.settings

import dev.rei.android.R
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TriggersScreenTest {
    @Test
    fun triggerActionsMatchTheServerForActivePausedAndCompleted() {
        val active = trigger("active")
        assertTrue(active.canPause)
        assertFalse(active.canResume)
        assertTrue(active.canRun)

        val paused = trigger("paused")
        assertFalse(paused.canPause)
        assertTrue(paused.canResume)
        assertTrue(paused.canRun)
        assertEquals(3, paused.failures)

        val completed = trigger("done")
        assertFalse(completed.canPause)
        assertFalse(completed.canResume)
        assertTrue(completed.canRun)
    }

    @Test
    fun reminderDestinationTakesPrecedenceOverAgentReportSettings() {
        assertEquals(R.string.settings_triggers_results_reminder, trigger("active", "notify").resultDestination)
        val event = trigger("active", "prompt")
        assertEquals(R.string.settings_triggers_results_changes, event.resultDestination)
        assertTrue(event.hideInList)
        assertTrue(event.eventDriven)
    }

    @Test
    fun runSourceIsOptionalAndIndependentOfTheOutcome() {
        val source = Json.parseToJsonElement("""{"status":"failed","sessionId":"source","manual":true}""").jsonObject.triggerRunItem()
        assertEquals("source", source.sessionId)
        assertTrue(source.manual)
        val reminder = Json.parseToJsonElement("""{"status":"succeeded","sessionId":null}""").jsonObject.triggerRunItem()
        assertNull(reminder.sessionId)
    }

    @Test
    fun triggerItemReadsTheOptionalTargetSpace() {
        val item = Json.parseToJsonElement(
            """{"id":"t","name":"Daily","status":"active","start":{"kind":"event"},"action":{"kind":"prompt"},"spaceId":"spc_1"}""",
        ).jsonObject.triggerItem()
        assertEquals("spc_1", item.spaceId)
        val none = Json.parseToJsonElement(
            """{"id":"t","name":"Daily","status":"active","start":{"kind":"event"},"action":{"kind":"prompt"},"spaceId":null}""",
        ).jsonObject.triggerItem()
        assertNull(none.spaceId)
    }

    private fun trigger(status: String, kind: String = "prompt") = Json.parseToJsonElement(
        """{"id":"t","name":"Daily digest","status":"$status","start":{"kind":"event"},"report":"on_change",
            "hideInList":true,"failures":3,"action":{"kind":"$kind"}}""",
    ).jsonObject.triggerItem()
}
