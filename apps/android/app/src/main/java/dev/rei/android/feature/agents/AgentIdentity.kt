package dev.rei.android.feature.agents

import dev.rei.android.data.ReiApi
import dev.rei.android.data.ReiApiException
import dev.rei.android.data.objects
import dev.rei.android.data.optionalString
import dev.rei.android.data.string
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

internal data class AgentIdentity(val name: String, val avatar: String, val instructions: String) {
    fun patchFrom(saved: AgentIdentity): JsonObject = buildJsonObject {
        val trimmedName = name.trim()
        val trimmedInstructions = instructions.trim()
        if (trimmedName != saved.name) put("name", trimmedName)
        if (avatar != saved.avatar) put("avatar", avatar)
        if (trimmedInstructions != saved.instructions) put("instructions", trimmedInstructions)
    }
}

internal data class InstructionRevision(val at: Long, val author: String, val text: String)

internal data class AgentIdentityDetails(
    val identity: AgentIdentity,
    val access: AgentAccess,
    val instructionsLimit: Int,
    val history: List<InstructionRevision>,
)

internal fun validAvatarText(input: String): Boolean {
    val text = input.trim()
    return !text.startsWith("bot:") && !text.startsWith("data:") &&
        text.codePointCount(0, text.length) in 1..8 && text.none(Char::isISOControl)
}

internal suspend fun ReiApi.agentIdentity(agentId: String): AgentIdentityDetails = coroutineScope {
    val instructionDoc = async { request("GET", listOf("api", "agents", agentId, "instructions")) }
    val agent = request("GET", listOf("api", "agents")).objects("agents")
        .firstOrNull { it.string("id") == agentId }
        ?: throw ReiApiException(404, "not_found", "That agent does not exist.")
    val doc = instructionDoc.await()
    AgentIdentityDetails(
        AgentIdentity(agent.string("name"), agent.string("avatar"), doc.string("instructions")),
        agent.agentAccess(),
        instructionsLimit = doc.string("maxLength").toInt(),
        history = doc.objects("history").map { entry ->
            InstructionRevision(entry.string("at").toLong(), entry.string("author"), entry.optionalString("text").orEmpty())
        },
    )
}
