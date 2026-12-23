package dev.rei.android.feature.settings

import dev.rei.android.R
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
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
        val ringing = Json.parseToJsonElement(
            """{"id":"t","name":"Meds","agentId":"a1","start":{"kind":"event"},"startText":"","action":{"kind":"notify","message":"Take meds","ring":true},
            "landing":"new","ongoingSessionId":null,"report":"on_change","hideInList":true,"latenessMinutes":0,"catchUp":"once",
            "overlap":"skip","profile":"standard","allow":[],"status":"active","pausedReason":null,"failures":0,"nextRunAt":null,
            "lastEventAt":null,"lastRun":null,"createdAt":1,"updatedAt":1}""",
        ).jsonObject.triggerItem()
        assertTrue(ringing.ring)
        assertEquals(R.string.settings_triggers_results_reminder_ring, ringing.resultDestination)
        val event = trigger("active", "prompt")
        assertEquals(R.string.settings_triggers_results_changes, event.resultDestination)
        assertTrue(event.hideInList)
        assertTrue(event.eventDriven)
    }

    @Test
    fun runSourceIsOptionalAndIndependentOfTheOutcome() {
        val source = Json.parseToJsonElement(run(""""status":"failed","sessionId":"source","manual":true""")).jsonObject.triggerRunItem()
        assertEquals("source", source.sessionId)
        assertTrue(source.manual)
        val reminder = Json.parseToJsonElement(run(""""status":"succeeded","sessionId":null,"manual":false""")).jsonObject.triggerRunItem()
        assertNull(reminder.sessionId)
    }

    @Test
    fun triggerItemReadsTheOptionalTargetSpace() {
        val item = Json.parseToJsonElement(
            triggerJson("active", "prompt", ""","spaceId":"spc_1""""),
        ).jsonObject.triggerItem()
        assertEquals("spc_1", item.spaceId)
        val none = Json.parseToJsonElement(
            triggerJson("active", "prompt", ""","spaceId":null"""),
        ).jsonObject.triggerItem()
        assertNull(none.spaceId)
    }

    private fun trigger(status: String, kind: String = "prompt") = Json.parseToJsonElement(triggerJson(status, kind)).jsonObject.triggerItem()

    /** A trigger in the contract's full shape. */
    private fun triggerJson(status: String, kind: String, extra: String = "") =
        """{"id":"t","name":"Daily digest","agentId":"a1","start":{"kind":"event"},"startText":"","action":{"kind":"$kind"},
            "landing":"new","ongoingSessionId":null,"report":"on_change","hideInList":true,"latenessMinutes":0,"catchUp":"once",
            "overlap":"skip","profile":"standard","allow":[],"status":"$status","pausedReason":null,"failures":3,"nextRunAt":null,
            "lastEventAt":null,"lastRun":null,"createdAt":1,"updatedAt":1$extra}"""

    /** A trigger run in the contract's full shape, with [fields] for status, sessionId and manual. */
    private fun run(fields: String) =
        """{"id":"r","triggerId":"t","scheduledAt":1,"startedAt":null,"finishedAt":null,"reason":null,"runId":null,
            "skillVersion":null,"report":null,"attempt":1,"events":[],"droppedEvents":0,$fields}"""

    @Test
    fun aTriggerMissingARequiredFieldIsRefused() {
        assertThrows(SerializationException::class.java) {
            Json.parseToJsonElement("""{"id":"t","name":"Daily","status":"active"}""").jsonObject.triggerItem()
        }
    }
}
