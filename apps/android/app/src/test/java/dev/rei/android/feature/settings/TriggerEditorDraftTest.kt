package dev.rei.android.feature.settings

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class TriggerEditorDraftTest {
    private val daily = TriggerDraft(agentId = "a1", name = "Weather", text = "Summarize tomorrow’s weather", profile = "strict").let {
        it.copy(schedule = it.schedule.copy(zone = "Asia/Macau", times = listOf("18:00", "09:00", "09:00"), days = listOf("fri", "mon")))
    }

    @Test
    fun dailyCreateSortsTimesAndLeavesServerLatenessAutomatic() {
        val body = ready(daily)
        assertEquals(JsonPrimitive("a1"), body["agentId"])
        assertEquals(JsonPrimitive("strict"), body["profile"])
        assertEquals(obj("""{"kind":"daily","timeZone":"Asia/Macau","times":["09:00","18:00"],"days":["mon","fri"]}"""), body.getValue("start").jsonObject["schedule"])
        assertFalse("latenessMinutes" in body)
    }

    @Test
    fun nameOnlyEditKeepsExistingScheduleActionAndRunOptions() {
        val server = obj("""{"id":"t1","agentId":"a1","name":"Weather","start":{"kind":"schedule","schedule":{"kind":"interval","timeZone":"Asia/Macau","everyMinutes":90,"from":"06:00","until":"20:00","days":["fri"]}},"action":{"kind":"skill","skill":"weather","args":"weekend"},"landing":"ongoing","profile":"strict","report":"on_change","hideInList":false,"latenessMinutes":15,"catchUp":"skip","overlap":"queue","allow":[{"tool":"web_search","label":"Web search","destination":"public"}]}""")
        val baseline = TriggerDraft.from(server)
        assertEquals(obj("""{"name":"Weekend weather"}"""), ready(baseline.copy(name = "Weekend weather"), baseline))
        assertEquals(obj("""{"allow":[]}"""), ready(baseline.copy(allow = emptyList()), baseline))
        assertEquals(TriggerEditorField.Lateness, invalid(baseline.copy(lateness = ""), baseline))
    }

    @Test
    fun eventCreationPreservesExplicitVisibilityAndOmitsSchedulePolicies() {
        val draft = daily.copy(startKind = "event", source = "weather", eventTypes = "changed, changed new", hideInList = false, visibilityExplicit = true)
            .withReport("always")
        val body = ready(draft)
        assertEquals(obj("""{"kind":"event","source":"weather","types":["changed","new"]}"""), body["start"])
        assertEquals(JsonPrimitive(false), body["hideInList"])
        assertFalse("catchUp" in body)
        assertTrue(daily.withReport("always").hideInList)
    }

    @Test
    fun reportEditResendsExplicitVisibilityWhenItMatchesTheOldDefault() {
        val edit = daily.copy(visibilityExplicit = true).withReport("always")
        assertEquals(obj("""{"report":"always","hideInList":false}"""), ready(edit, daily))
    }

    @Test
    fun validatesTheFirstIncompleteFieldAndScheduleShape() {
        assertEquals(TriggerEditorField.Name, invalid(TriggerDraft("a1")))
        assertEquals(TriggerEditorField.Source, invalid(daily.copy(startKind = "event")))
        val event = daily.copy(startKind = "event", source = "weather")
        assertEquals(TriggerEditorField.EventTypes, invalid(event.copy(eventTypes = "* weather.changed")))
        assertEquals(TriggerEditorField.EventTypes, invalid(event.copy(eventTypes = "Weather..changed")))
        assertEquals(TriggerEditorField.Interval, invalid(daily.copy(schedule = daily.schedule.copy(kind = "interval", minutes = "10"))))
        assertEquals(TriggerEditorField.Schedule, invalid(daily.copy(schedule = daily.schedule.copy(kind = "once", date = "2026-02-30"))))
        val monthly = daily.copy(schedule = daily.schedule.copy(kind = "monthly", day = "last"))
        assertEquals(JsonPrimitive("last"), ready(monthly).getValue("start").jsonObject.getValue("schedule").jsonObject["day"])
    }

    @Test
    fun uncertainCreateOnlyMatchesNewTriggersWithTheSubmittedValues() {
        val body = ready(daily)
        val known = JsonObject(body + ("id" to JsonPrimitive("old")))
        val created = JsonObject(body + ("id" to JsonPrimitive("new")) + ("latenessMinutes" to JsonPrimitive(120)))
        val unrelated = JsonObject(created + ("id" to JsonPrimitive("other")) + ("name" to JsonPrimitive("Unrelated")))
        val attempt = PendingTriggerCreate(body, setOf("old"))
        assertEquals(listOf("new"), attempt.matches(listOf(known, created, unrelated)))
        assertTrue(attempt.matches(listOf(known, unrelated)).isEmpty())
    }

    private fun obj(value: String) = Json.parseToJsonElement(value).jsonObject
    private fun ready(draft: TriggerDraft, baseline: TriggerDraft? = null) = (buildTriggerSubmission(draft, baseline) as TriggerSubmission.Ready).body
    private fun invalid(draft: TriggerDraft, baseline: TriggerDraft? = null) = (buildTriggerSubmission(draft, baseline) as TriggerSubmission.Invalid).field
}
