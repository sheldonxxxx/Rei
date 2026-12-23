package dev.rei.android.feature.settings

import dev.rei.android.R
import dev.rei.android.data.ChatProfile
import dev.rei.android.data.ReiApi
import dev.rei.android.data.SpaceSummary
import dev.rei.android.data.objects
import dev.rei.android.data.optionalString
import dev.rei.android.feature.agents.AgentAccess
import dev.rei.android.feature.agents.AgentCapability
import dev.rei.android.feature.agents.agentAccess
import dev.rei.android.ui.UiText
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.LocalTime
import java.time.ZoneId
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put

internal val triggerWeekdays = listOf("mon", "tue", "wed", "thu", "fri", "sat", "sun")

internal data class TriggerScheduleDraft(
    val kind: String = "daily",
    val zone: String = ZoneId.systemDefault().id,
    val date: String = LocalDate.now().plusDays(1).toString(),
    val onceTime: String = "09:00",
    val times: List<String> = listOf("09:00"),
    val days: List<String> = emptyList(),
    val day: String = "1",
    val minutes: String = "60",
    val from: String = "00:00",
    val until: String = "23:59",
)

internal data class TriggerAllowance(val tool: String, val destination: String?, val label: String)

internal data class TriggerDraft(
    val agentId: String,
    val name: String = "",
    val startKind: String = "schedule",
    val schedule: TriggerScheduleDraft = TriggerScheduleDraft(),
    val source: String = "",
    val eventTypes: String = "*",
    val actionKind: String = "prompt",
    val text: String = "",
    val ring: Boolean = false,
    val skill: String = "",
    val arguments: String = "",
    val landing: String = "new",
    val report: String = "never",
    val hideInList: Boolean = false,
    val visibilityExplicit: Boolean = false,
    val profile: String = ChatProfile.Standard.wire,
    val lateness: String = "",
    val catchUp: String = "once",
    val overlap: String = "skip",
    val allow: List<TriggerAllowance> = emptyList(),
    val spaceId: String = "",
) {
    fun withReport(next: String) = copy(report = next, hideInList = if (visibilityExplicit) hideInList else next != "never")

    companion object {
        fun from(value: JsonObject): TriggerDraft {
            val start = value["start"] as? JsonObject
            val action = value["action"] as? JsonObject
            val reporting = value.optionalString("report") ?: "never"
            val hidden = value.optionalString("hideInList")?.toBooleanStrictOrNull() ?: (reporting != "never")
            return TriggerDraft(
                agentId = value.optionalString("agentId").orEmpty(),
                name = value.optionalString("name").orEmpty(),
                startKind = start?.optionalString("kind") ?: "schedule",
                schedule = scheduleDraft(start?.get("schedule") as? JsonObject),
                source = start?.optionalString("source").orEmpty(),
                eventTypes = start?.arrayStrings("types")?.joinToString(" ") ?: "*",
                actionKind = action?.optionalString("kind") ?: "prompt",
                text = (action?.optionalString("message") ?: action?.optionalString("prompt")).orEmpty(),
                ring = action?.optionalString("ring")?.toBooleanStrictOrNull() == true,
                skill = action?.optionalString("skill").orEmpty(),
                arguments = action?.optionalString("args").orEmpty(),
                landing = value.optionalString("landing") ?: "new",
                report = reporting,
                hideInList = hidden,
                visibilityExplicit = hidden != (reporting != "never"),
                profile = ChatProfile.fromWire(value.optionalString("profile")).wire,
                lateness = value.optionalString("latenessMinutes").orEmpty(),
                catchUp = value.optionalString("catchUp") ?: "once",
                overlap = value.optionalString("overlap") ?: "skip",
                spaceId = value.optionalString("spaceId").orEmpty(),
                allow = value.objects("allow").mapNotNull { entry ->
                    val tool = entry.optionalString("tool") ?: return@mapNotNull null
                    TriggerAllowance(tool, entry.optionalString("destination"), entry.optionalString("label") ?: tool)
                },
            )
        }
    }
}

/** The agents' Spaces access, for filtering a trigger's target Space picker. */
internal suspend fun ReiApi.triggerAgentAccess(): Map<String, AgentAccess> =
    request("GET", listOf("api", "agents")).objects("agents").mapNotNull { agent ->
        agent.optionalString("id")?.let { it to agent.agentAccess() }
    }.toMap()

/** Active Spaces the trigger's agent may write to: the server requires Spaces read & write within the allowed scope. */
internal fun triggerTargetSpaces(spaces: List<SpaceSummary>, access: AgentAccess?): List<SpaceSummary> {
    if (access == null || access[AgentCapability.Spaces] != "read_write") return emptyList()
    val allowed = access.spaceIds
    return spaces.filter { allowed == null || it.id in allowed }
}

internal fun triggerSpaceAccessible(access: AgentAccess?, spaceId: String): Boolean {
    if (access == null || spaceId.isBlank()) return false
    if (access[AgentCapability.Spaces] != "read_write") return false
    val allowed = access.spaceIds
    return allowed == null || spaceId in allowed
}

/** Switches the agent for a new trigger and drops a target Space the new agent cannot write to. */
internal fun TriggerDraft.withAgent(agentId: String, defaultProfile: String, access: AgentAccess?): TriggerDraft = copy(
    agentId = agentId,
    profile = defaultProfile,
    skill = "",
    spaceId = spaceId.takeIf { triggerSpaceAccessible(access, it) }.orEmpty(),
)

internal fun JsonObject.arrayStrings(key: String): List<String>? =
    (get(key) as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }

private fun scheduleDraft(value: JsonObject?): TriggerScheduleDraft {
    val base = TriggerScheduleDraft()
    if (value == null) return base
    val at = value.optionalString("at")
    return base.copy(
        kind = value.optionalString("kind") ?: base.kind,
        zone = value.optionalString("timeZone") ?: base.zone,
        date = at?.substringBefore('T') ?: base.date,
        onceTime = at?.substringAfter('T') ?: base.onceTime,
        times = value.arrayStrings("times") ?: base.times,
        days = value.arrayStrings("days") ?: base.days,
        day = value.optionalString("day") ?: base.day,
        minutes = value.optionalString("everyMinutes") ?: base.minutes,
        from = value.optionalString("from") ?: base.from,
        until = value.optionalString("until") ?: base.until,
    )
}

internal enum class TriggerEditorField { Name, Agent, Source, EventTypes, TimeZone, Schedule, Interval, MonthDay, Task, Skill, Arguments, Lateness }

internal sealed interface TriggerSubmission {
    data class Invalid(val field: TriggerEditorField, val error: UiText) : TriggerSubmission
    data class Ready(val body: JsonObject) : TriggerSubmission
}

private fun invalid(field: TriggerEditorField, id: Int, vararg args: Any) =
    TriggerSubmission.Invalid(field, UiText.Resource(id, *args))

internal fun buildTriggerSubmission(draft: TriggerDraft, baseline: TriggerDraft? = null): TriggerSubmission {
    val name = draft.name.trim()
    if (name.isEmpty()) return invalid(TriggerEditorField.Name, R.string.trigger_error_name)
    if (name.length > 80) return invalid(TriggerEditorField.Name, R.string.trigger_error_name_length)
    if (draft.agentId.isBlank()) return invalid(TriggerEditorField.Agent, R.string.trigger_error_agent)
    val start = buildStart(draft)
    if (start is TriggerSubmission.Invalid) return start
    val action = buildAction(draft)
    if (action is TriggerSubmission.Invalid) return action
    val lateness = draft.lateness.toIntOrNull()
    if (draft.startKind == "schedule" && (draft.lateness.isNotBlank() || !baseline?.lateness.isNullOrBlank()) &&
        (lateness == null || lateness !in 1..1440)
    ) {
        return invalid(TriggerEditorField.Lateness, R.string.trigger_error_lateness)
    }
    return TriggerSubmission.Ready(buildJsonObject {
        if (baseline == null) put("agentId", draft.agentId)
        if (name != baseline?.name) put("name", name)
        fun putChange(key: String, next: TriggerSubmission, previous: TriggerSubmission?) {
            val body = (next as TriggerSubmission.Ready).body
            if (body != (previous as? TriggerSubmission.Ready)?.body) put(key, body)
        }
        putChange("start", start, baseline?.let(::buildStart))
        putChange("action", action, baseline?.let(::buildAction))
        val spaceId = draft.spaceId.ifBlank { null }
        if (baseline == null) {
            if (spaceId != null) put("spaceId", spaceId)
        } else {
            val previousSpaceId = baseline.spaceId.ifBlank { null }
            if (spaceId != previousSpaceId) {
                if (spaceId == null) put("spaceId", JsonNull) else put("spaceId", spaceId)
            }
        }
        if (draft.landing != baseline?.landing) put("landing", draft.landing)
        val reportingChanged = draft.report != baseline?.report
        if (reportingChanged) put("report", draft.report)
        if (draft.hideInList != baseline?.hideInList || (draft.visibilityExplicit && reportingChanged)) {
            put("hideInList", draft.hideInList)
        }
        if (draft.profile != baseline?.profile) put("profile", draft.profile)
        if (draft.startKind == "schedule") {
            if (lateness != null && lateness != baseline?.lateness?.toIntOrNull()) put("latenessMinutes", lateness)
            if (draft.catchUp != baseline?.catchUp) put("catchUp", draft.catchUp)
            if (draft.overlap != baseline?.overlap) put("overlap", draft.overlap)
        }
        if (baseline != null && draft.allow != baseline.allow) {
            put("allow", JsonArray(draft.allow.map {
                buildJsonObject {
                    put("tool", it.tool)
                    it.destination?.let { destination -> put("destination", destination) }
                }
            }))
        }
    })
}

private fun buildStart(draft: TriggerDraft): TriggerSubmission {
    if (draft.startKind == "event") {
        if (draft.source.isBlank()) return invalid(TriggerEditorField.Source, R.string.trigger_error_source)
        val types = draft.eventTypes.trim().split(Regex("[\\s,]+")).filter(String::isNotBlank).distinct()
        if (types.isEmpty() || types.size > 10) return invalid(TriggerEditorField.EventTypes, R.string.trigger_error_event_types)
        if ("*" in types && types.size > 1) return invalid(TriggerEditorField.EventTypes, R.string.trigger_error_event_wildcard)
        val eventType = Regex("[a-z][a-z0-9_]*(\\.[a-z0-9_]+){0,3}")
        if (types.any { it != "*" && (it.length > 64 || !eventType.matches(it)) }) {
            return invalid(TriggerEditorField.EventTypes, R.string.trigger_error_event_format)
        }
        return TriggerSubmission.Ready(buildJsonObject {
            put("kind", "event")
            put("source", draft.source)
            put("types", jsonStrings(types))
        })
    }
    val schedule = buildSchedule(draft.schedule)
    return when (schedule) {
        is TriggerSubmission.Invalid -> schedule
        is TriggerSubmission.Ready -> TriggerSubmission.Ready(buildJsonObject {
            put("kind", "schedule")
            put("schedule", schedule.body)
        })
    }
}

private fun buildSchedule(draft: TriggerScheduleDraft): TriggerSubmission {
    val zone = draft.zone.trim()
    if (zone !in ZoneId.getAvailableZoneIds() && zone != "UTC") return invalid(TriggerEditorField.TimeZone, R.string.trigger_error_zone)

    val timePattern = Regex("([01]\\d|2[0-3]):[0-5]\\d")
    val days = triggerWeekdays.filter { it in draft.days }
    val monthDay = draft.day.toIntOrNull()
    val interval = draft.minutes.toIntOrNull()
    val times = draft.times.distinct().sorted()
    val at = "${draft.date}T${draft.onceTime}"
    when (draft.kind) {
        "once" -> if (!timePattern.matches(draft.onceTime) || runCatching { LocalDateTime.parse(at) }.isFailure) {
            return invalid(TriggerEditorField.Schedule, R.string.trigger_error_date_time)
        }
        "interval" -> {
            if (interval == null || interval !in 15..1440) return invalid(TriggerEditorField.Interval, R.string.trigger_error_interval)
            if (!timePattern.matches(draft.from) || !timePattern.matches(draft.until) || draft.from >= draft.until) {
                return invalid(TriggerEditorField.Schedule, R.string.trigger_error_window)
            }
        }
        else -> {
            if (times.isEmpty() || times.size > 12 || times.any { !timePattern.matches(it) }) {
                return invalid(TriggerEditorField.Schedule, R.string.trigger_error_times)
            }
            if (draft.kind == "monthly" && draft.day != "last" && (monthDay == null || monthDay !in 1..31)) {
                return invalid(TriggerEditorField.MonthDay, R.string.trigger_error_month_day)
            }
        }
    }
    return TriggerSubmission.Ready(buildJsonObject {
        put("kind", draft.kind)
        put("timeZone", zone)
        when (draft.kind) {
            "once" -> put("at", at)
            "interval" -> {
                put("everyMinutes", interval!!)
                if (draft.from != "00:00") put("from", draft.from)
                if (draft.until != "23:59") put("until", draft.until)
            }
            "monthly" -> {
                put("day", if (draft.day == "last") JsonPrimitive("last") else JsonPrimitive(monthDay!!))
                put("times", jsonStrings(times))
            }
            else -> put("times", jsonStrings(times))
        }
        if (draft.kind in listOf("interval", "daily") && days.size in 1..6) put("days", jsonStrings(days))
    })
}

private fun buildAction(draft: TriggerDraft): TriggerSubmission {
    val text = draft.text.trim()
    val args = draft.arguments.trim()
    if (draft.actionKind == "skill") {
        if (draft.skill.isBlank()) return invalid(TriggerEditorField.Skill, R.string.trigger_error_skill)
        if (args.length > 4000) return invalid(TriggerEditorField.Arguments, R.string.trigger_error_text_length)
    } else {
        if (text.isEmpty()) return invalid(TriggerEditorField.Task, if (draft.actionKind == "notify") R.string.trigger_error_message else R.string.trigger_error_prompt)
        if (text.length > 4000) return invalid(TriggerEditorField.Task, R.string.trigger_error_text_length)
    }
    return TriggerSubmission.Ready(buildJsonObject {
        put("kind", draft.actionKind)
        when (draft.actionKind) {
            "skill" -> {
                put("skill", draft.skill)
                if (args.isNotEmpty()) put("args", args)
            }
            "notify" -> {
                put("message", text)
                if (draft.ring) put("ring", true)
            }
            else -> put("prompt", text)
        }
    })
}

internal data class PendingTriggerCreate(val body: JsonObject, val previouslyKnown: Set<String>) {
    fun matches(triggers: List<JsonObject>): List<String> = triggers.mapNotNull { trigger ->
        val id = trigger.optionalString("id")?.takeUnless { it in previouslyKnown } ?: return@mapNotNull null
        val restored = buildTriggerSubmission(TriggerDraft.from(trigger)) as? TriggerSubmission.Ready ?: return@mapNotNull null
        id.takeIf { body.all { (key, value) -> restored.body[key] == value } }
    }
}

private fun jsonStrings(values: List<String>) = JsonArray(values.map(::JsonPrimitive))
