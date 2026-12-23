package dev.rei.android.feature.settings

import dev.rei.android.data.SpaceStatus
import dev.rei.android.data.SpaceSummary
import dev.rei.android.data.SpaceViewKind
import dev.rei.android.feature.agents.agentAccess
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

    @Test
    fun spaceIdDecodesEncodesOnCreateAndClearsOnPatch() {
        val server = obj("""{"id":"t1","agentId":"a1","name":"Weather","start":{"kind":"event","source":"weather","types":["*"]},"action":{"kind":"prompt","prompt":"Update"},"spaceId":"spc_1"}""")
        val baseline = TriggerDraft.from(server)
        assertEquals("spc_1", baseline.spaceId)
        assertEquals(obj("""{"name":"Weather 2"}"""), ready(baseline.copy(name = "Weather 2"), baseline))
        assertEquals(obj("""{"spaceId":null}"""), ready(baseline.copy(spaceId = ""), baseline))
        assertEquals(JsonPrimitive("spc_2"), ready(baseline.copy(spaceId = "spc_2"), baseline)["spaceId"])

        val created = TriggerDraft(agentId = "a1", name = "Weather", text = "Update", spaceId = "spc_1")
        assertEquals(JsonPrimitive("spc_1"), ready(created)["spaceId"])
        assertFalse("spaceId" in ready(created.copy(spaceId = "  ")))
        assertFalse("spaceId" in ready(created.copy(spaceId = "")))
        val nullSpace = TriggerDraft.from(obj("""{"agentId":"a1","name":"Weather","spaceId":null}"""))
        assertEquals("", nullSpace.spaceId)
    }

    @Test
    fun switchingAgentsDropsASpaceTheNewAgentCannotWriteTo() {
        fun access(raw: String) = Json.parseToJsonElement(raw).jsonObject.agentAccess()
        val allWrite = access("""{"capabilities":{"spaces":"read_write"}}""")
        val scopedWrite = access("""{"capabilities":{"spaces":"read_write"},"allowedSpaceIds":["spc_1"]}""")
        val readOnly = access("""{"capabilities":{"spaces":"read"}}""")
        val off = access("""{"capabilities":{"spaces":"off"}}""")
        val draft = TriggerDraft(agentId = "a1", name = "Weather", text = "Update", skill = "kept", spaceId = "spc_2")
        val spaces = listOf(space("spc_1"), space("spc_2"))

        assertEquals("spc_2", draft.withAgent("a2", "standard", allWrite).spaceId)
        assertEquals("", draft.withAgent("a2", "standard", scopedWrite).spaceId)
        assertEquals("", draft.withAgent("a2", "standard", readOnly).spaceId)
        assertEquals("", draft.withAgent("a2", "standard", off).spaceId)
        assertEquals("", draft.withAgent("a2", "standard", null).spaceId)
        val switched = draft.withAgent("a2", "strict", allWrite)
        assertEquals("a2", switched.agentId)
        assertEquals("strict", switched.profile)
        assertEquals("", switched.skill)
        assertEquals("spc_1", draft.copy(spaceId = "spc_1").withAgent("a2", "standard", scopedWrite).spaceId)

        assertEquals(listOf("spc_1"), triggerTargetSpaces(spaces, scopedWrite).map { it.id })
        assertEquals(listOf("spc_1", "spc_2"), triggerTargetSpaces(spaces, allWrite).map { it.id })
        assertTrue(triggerTargetSpaces(spaces, readOnly).isEmpty())
        assertTrue(triggerTargetSpaces(spaces, off).isEmpty())
        assertTrue(triggerTargetSpaces(spaces, null).isEmpty())
    }

    @Test
    fun reminderRingRoundTripsAndIsOmittedWhenFalseOrNonReminder() {
        val server = obj("""{"id":"t1","agentId":"a1","name":"Meds","start":{"kind":"event","source":"s","types":["*"]},"action":{"kind":"notify","message":"Take meds","ring":true}}""")
        val baseline = TriggerDraft.from(server)
        assertTrue(baseline.ring)
        assertEquals(obj("""{"name":"Meds 2"}"""), ready(baseline.copy(name = "Meds 2"), baseline))
        assertEquals(obj("""{"kind":"notify","message":"Take meds","ring":true}"""), ready(baseline.copy(text = "Take meds"), null)["action"])
        assertEquals(obj("""{"kind":"notify","message":"Take meds"}"""), ready(baseline.copy(ring = false), null)["action"])
        assertFalse("ring" in ready(baseline.copy(actionKind = "prompt", text = "Check", ring = true), null).getValue("action").jsonObject)
        assertFalse("ring" in ready(baseline.copy(actionKind = "skill", skill = "check", ring = true), null).getValue("action").jsonObject)
    }

    private fun space(id: String) = SpaceSummary(
        id = id, title = id, description = "", tags = emptyList(), status = SpaceStatus.Active,
        pinned = false, pinScheduleJson = null, viewKind = SpaceViewKind.A2ui, canvasAllowCdn = false,
        canvasCdnHosts = emptyList(), revision = 1, lastViewedRevision = 0, hasUnreadChanges = false,
        taint = emptyList(), pairedAgentId = null, pairedSessionId = null, createdAt = 0, updatedAt = 0,
        trashedAt = null,
    )

    private fun obj(value: String) = Json.parseToJsonElement(value).jsonObject
    private fun ready(draft: TriggerDraft, baseline: TriggerDraft? = null) = (buildTriggerSubmission(draft, baseline) as TriggerSubmission.Ready).body
    private fun invalid(draft: TriggerDraft, baseline: TriggerDraft? = null) = (buildTriggerSubmission(draft, baseline) as TriggerSubmission.Invalid).field
}
