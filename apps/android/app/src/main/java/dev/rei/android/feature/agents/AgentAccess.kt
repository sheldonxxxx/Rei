package dev.rei.android.feature.agents

import androidx.annotation.StringRes
import dev.rei.android.R
import dev.rei.android.data.KnowledgeNode
import dev.rei.android.data.ReiApiException
import dev.rei.android.data.optionalString
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

internal enum class AgentSettingsSection(@StringRes val label: Int) {
    Identity(R.string.agents_settings),
    Tools(R.string.agents_tools),
    Context(R.string.agents_context_data),
    Automation(R.string.agents_automation),
    Connectors(R.string.agents_connectors),
}

internal enum class AgentCapability(val wire: String, val default: String, val toggle: Boolean = false) {
    Sandbox("sandbox", "true", true),
    Web("web", "true", true),
    Browser("browser", "true", true),
    Library("library", "read_write"),
    Images("images", "true", true),
    Knowledge("knowledge", "read_write"),
    Spaces("spaces", "read_write"),
    Memory("memory", "read_write"),
    ChatHistory("chatHistory", "all"),
    Triggers("triggers", "own"),
    Delegation("delegation", "all"),
}

internal data class AgentAccess(
    val capabilities: Map<AgentCapability, String>,
    val networkMode: String,
    val knowledgeFolders: Set<String>?,
    val connectors: Set<String>?,
    /** Null allows every Space; an empty set allows none. */
    val spaceIds: Set<String>? = null,
) {
    operator fun get(capability: AgentCapability): String = capabilities.getValue(capability)
    fun update(capability: AgentCapability, value: String) = copy(capabilities = capabilities + (capability to value))

    fun patchFrom(saved: AgentAccess): JsonObject = buildJsonObject {
        val capabilityChanges = buildJsonObject {
            AgentCapability.entries.forEach { capability ->
                val value = get(capability)
                if (value != saved[capability]) {
                    if (capability.toggle) put(capability.wire, value == "true")
                    else put(capability.wire, value)
                }
            }
        }
        if (capabilityChanges.isNotEmpty()) put("capabilities", capabilityChanges)
        if (networkMode != saved.networkMode) put("networkMode", networkMode)
        if (knowledgeFolders != saved.knowledgeFolders) put("allowedKnowledgePageIds", knowledgeFolders.toScopeJson())
        if (connectors != saved.connectors) put("allowedConnectorIds", connectors.toScopeJson())
        if (spaceIds != saved.spaceIds) put("allowedSpaceIds", spaceIds.toScopeJson())
    }
}

private fun Set<String>?.toScopeJson() = this?.let { JsonArray(it.sorted().map(::JsonPrimitive)) } ?: JsonNull

private fun JsonObject.scopeIds(key: String) =
    (this[key] as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.takeIf(JsonPrimitive::isString)?.content }?.toSet()

internal fun JsonObject.agentAccess(): AgentAccess {
    val fields = this["capabilities"] as? JsonObject
    val legacyCrossAgent = optionalString("canCreateTriggersForOtherAgents") == "true"
    val capabilities = AgentCapability.entries.associateWith { capability ->
        fields?.optionalString(capability.wire)
            ?: if (capability == AgentCapability.Triggers && legacyCrossAgent) "all" else capability.default
    }
    return AgentAccess(
        capabilities = capabilities,
        networkMode = optionalString("networkMode") ?: "block",
        knowledgeFolders = scopeIds("allowedKnowledgePageIds"),
        connectors = scopeIds("allowedConnectorIds"),
        spaceIds = scopeIds("allowedSpaceIds"),
    )
}

/** Known field errors from the agent contract. Other failures stay in the current section. */
internal fun ReiApiException.agentSettingsSection(): AgentSettingsSection? {
    if (code == "bad_avatar") return AgentSettingsSection.Identity
    if (code != "bad_request") return null
    val message = message.orEmpty().lowercase()
    return when {
        listOf("allowedknowledgepageids", "allowed folder", "live knowledge page", "capabilities.knowledge",
            "capabilities.spaces", "allowedspaceids", "allowed space", "live space",
            "capabilities.memory", "capabilities.chathistory").any { it in message } -> AgentSettingsSection.Context
        "allowedconnectorids" in message || message.startsWith("connectors must") -> AgentSettingsSection.Connectors
        listOf("networkmode", "capabilities.sandbox", "capabilities.web", "capabilities.browser",
            "capabilities.images", "capabilities.library").any { it in message } -> AgentSettingsSection.Tools
        listOf("capabilities.triggers", "capabilities.delegation", "cancreatetriggersforotheragents").any { it in message } ->
            AgentSettingsSection.Automation
        "instructions" in message || "name must" in message -> AgentSettingsSection.Identity
        else -> null
    }
}

internal fun ReiApiException.isUnavailableKnowledgeFolder(): Boolean =
    code == "bad_request" && message.orEmpty().contains("is not a live Knowledge page", ignoreCase = true)

internal fun ReiApiException.isUnavailableSpace(): Boolean =
    code == "bad_request" && message.orEmpty().contains("is not a live Space", ignoreCase = true)

internal const val AgentFolderLimit = 100

/** A folder grant applies to this page and its current or future descendants. */
internal class KnowledgeScopeTree(nodes: List<KnowledgeNode>) {
    val byId = nodes.associateBy(KnowledgeNode::id)
    val children = nodes.groupBy { it.parentId?.takeIf(byId::containsKey) }.mapValues { (_, items) ->
        items.sortedByDescending(KnowledgeNode::inbox)
    }

    fun ancestors(id: String): List<KnowledgeNode> {
        val parents = mutableListOf<KnowledgeNode>()
        val seen = mutableSetOf(id)
        var parent = byId[id]?.parentId
        while (parent != null && seen.add(parent)) {
            val node = byId[parent] ?: break
            parents.add(node)
            parent = node.parentId
        }
        return parents.asReversed()
    }

    fun inheritedFrom(id: String, selected: Set<String>): KnowledgeNode? =
        ancestors(id).lastOrNull { it.id in selected }

    fun selection(id: String, selected: Set<String>): Set<String> {
        if (id in selected) return selected - id
        if (inheritedFrom(id, selected) != null) return selected
        return selected.filterNot { existing -> ancestors(existing).any { it.id == id } }.toSet() + id
    }
}
