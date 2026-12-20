package dev.rei.android.feature.settings

import dev.rei.android.R
import dev.rei.android.data.api.PluginDetail as ApiPluginDetail
import dev.rei.android.data.api.PluginSummary as ApiPluginSummary
import dev.rei.android.data.decodeApi
import dev.rei.android.data.array
import dev.rei.android.data.obj
import dev.rei.android.data.objects
import dev.rei.android.data.optionalString
import dev.rei.android.data.string
import dev.rei.android.ui.UiText
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.util.Base64

/**
 * Pure rules for the Plugins pages, following the web's: a plugin package (skills and MCP connections) as the editor changes
 * it, and the small requests that install, enable and restore one. The server validates every package; nothing here keeps a
 * credential, since a package never carries one.
 */

internal data class PluginRow(
    val id: String,
    val name: String,
    val description: String,
    val revision: Long,
    val enabled: Boolean,
    val agents: List<String>?,
    val builtIn: Boolean,
    val skillCount: Long,
    val connectionCount: Long,
) {
    /** What the plugin brings, as the web labels it. */
    val kind: UiText get() = when {
        skillCount > 0 && connectionCount > 0 -> UiText.Resource(R.string.settings_plugins_kind_both)
        skillCount > 0 -> UiText.Resource(R.string.settings_page_skills)
        else -> UiText.Resource(R.string.settings_page_connectors)
    }
}

internal fun JsonObject.pluginRow(): PluginRow = decodeApi<ApiPluginSummary>().let {
    PluginRow(it.id, it.name, it.description, it.revision, it.enabled, it.agents, it.builtIn, it.skillCount, it.connectionCount)
}

internal data class PackageSkill(val name: String, val files: List<SkillFile>) {
    val skillMd: String get() = files.firstOrNull { it.path == "SKILL.md" }?.content.orEmpty()
}

internal data class PackageConnection(val name: String, val url: String, val auth: String, val skills: List<String>)

internal data class PluginPackage(val name: String, val description: String, val skills: List<PackageSkill>, val mcp: List<PackageConnection>)

internal fun JsonObject.pluginPackage() = PluginPackage(
    string("name"), optionalString("description").orEmpty(),
    objects("skills").map { skill -> PackageSkill(skill.string("name"), skill.objects("files").map { it.skillFile() }) },
    objects("mcp").map { c -> PackageConnection(c.string("name"), c.string("url"), c.optionalString("auth") ?: "none", c.array("skills")?.map { it.jsonPrimitive.content }.orEmpty()) },
)

internal fun PluginPackage.toJson(): JsonObject = buildJsonObject {
    put("formatVersion", 1)
    put("name", name)
    put("description", description)
    put("skills", buildJsonArray { skills.forEach { s -> add(buildJsonObject { put("name", s.name); put("files", JsonArray(s.files.map { it.toJson() })) }) } })
    put("mcp", buildJsonArray {
        mcp.forEach { c ->
            add(buildJsonObject { put("name", c.name); put("url", c.url); put("auth", c.auth); put("skills", buildJsonArray { c.skills.forEach { add(JsonPrimitive(it)) } }) })
        }
    })
}

internal fun emptyPackage() = PluginPackage("", "", emptyList(), emptyList())

internal data class PluginConnection(val name: String, val connectorId: String?, val status: String, val error: String?)

internal data class PluginDetailData(
    val row: PluginRow,
    val pkg: PluginPackage,
    val selectedRevision: Long,
    val revisions: List<PluginRevision>,
    val connections: List<PluginConnection>,
)

internal data class PluginRevision(val revision: Long, val author: String, val createdAt: Long?)

/** The package, revisions and connections are inline objects in the contract, so they keep their own read. */
internal fun pluginDetail(body: JsonObject): PluginDetailData {
    val plugin = body.obj("plugin").decodeApi<ApiPluginDetail>()
    return PluginDetailData(
        PluginRow(plugin.id, plugin.name, plugin.description, plugin.revision, plugin.enabled, plugin.agents, plugin.builtIn, plugin.skillCount, plugin.connectionCount),
        plugin.`package`.pluginPackage(), plugin.selectedRevision,
        plugin.revisions.map { PluginRevision(it.optionalString("revision")?.toLongOrNull() ?: 0, it.optionalString("author") ?: "user", it.optionalString("createdAt")?.toLongOrNull()) },
        plugin.connections.map { PluginConnection(it.string("name"), it.optionalString("connectorId"), it.optionalString("status") ?: "pending", it.optionalString("error")) },
    )
}

internal fun connectionStatusWord(status: String?): UiText = UiText.Resource(
    when (status) {
        "ready" -> R.string.settings_providers_connected
        "needs_auth" -> R.string.settings_conn_status_needs_auth
        "error" -> R.string.settings_conn_status_error
        else -> R.string.settings_plugins_status_pending
    },
)

internal val ConnectionAuth = listOf(
    Choice("none", UiText.Resource(R.string.settings_plugins_auth_none)),
    Choice("oauth", UiText.Resource(R.string.settings_plugins_auth_oauth)),
    Choice("token", UiText.Resource(R.string.settings_plugins_auth_token)),
)

// ---- editing a package ----

internal fun PluginPackage.addSkill(): PluginPackage {
    val name = "skill-${skills.size + 1}"
    val md = "---\nname: $name\ndescription: Describe when to use this skill.\n---\n\nWrite the instructions here.\n"
    return copy(skills = skills + PackageSkill(name, listOf(SkillFile("SKILL.md", "text", md))))
}

/** Renames a skill and keeps every connection's "skills to read first" pointing at it. */
internal fun PluginPackage.renameSkill(index: Int, name: String): PluginPackage {
    val old = skills.getOrNull(index)?.name ?: return this
    return copy(
        skills = skills.mapIndexed { i, s -> if (i == index) s.copy(name = name) else s },
        mcp = mcp.map { c -> c.copy(skills = c.skills.map { if (it == old) name else it }) },
    )
}

internal fun PluginPackage.setSkillMd(index: Int, content: String): PluginPackage =
    copy(skills = skills.mapIndexed { i, s -> if (i == index) s.copy(files = withSkillMd(s.files, content)) else s })

internal fun PluginPackage.removeSkill(index: Int): PluginPackage {
    val gone = skills.getOrNull(index)?.name ?: return this
    return copy(skills = skills.filterIndexed { i, _ -> i != index }, mcp = mcp.map { c -> c.copy(skills = c.skills.filter { it != gone }) })
}

internal fun PluginPackage.addConnection() = copy(mcp = mcp + PackageConnection("connection-${mcp.size + 1}", "", "none", emptyList()))

internal fun PluginPackage.updateConnection(index: Int, change: (PackageConnection) -> PackageConnection): PluginPackage =
    copy(mcp = mcp.mapIndexed { i, c -> if (i == index) change(c) else c })

internal fun PluginPackage.removeConnection(index: Int) = copy(mcp = mcp.filterIndexed { i, _ -> i != index })

internal fun PackageConnection.withSkill(name: String, on: Boolean) = copy(skills = if (on) (skills - name) + name else skills - name)

/** The first thing wrong with a package the server would refuse for being empty, in words; null when it can be sent. */
internal fun packageProblem(pkg: PluginPackage): UiText? = when {
    pkg.name.isBlank() -> UiText.Resource(R.string.settings_plugins_err_name)
    pkg.description.isBlank() -> UiText.Resource(R.string.settings_plugins_err_desc)
    pkg.skills.isEmpty() && pkg.mcp.isEmpty() -> UiText.Resource(R.string.settings_plugins_err_empty)
    pkg.skills.any { it.name.isBlank() } -> UiText.Resource(R.string.settings_plugins_err_skill_name)
    pkg.mcp.any { it.name.isBlank() } -> UiText.Resource(R.string.settings_plugins_err_conn_name)
    pkg.mcp.any { it.url.isBlank() } -> UiText.Resource(R.string.settings_plugins_err_conn_url)
    else -> null
}

internal fun savePluginBody(pkg: PluginPackage, expectedRevision: Long?): JsonObject = buildJsonObject {
    put("package", pkg.toJson())
    if (expectedRevision != null) put("expectedRevision", expectedRevision)
}

internal fun enabledBody(enabled: Boolean): JsonObject = buildJsonObject { put("enabled", enabled) }

/** "All agents" is null; turning it off starts from an empty list the user then ticks. */
internal fun allAgentsBody(all: Boolean): JsonObject = buildJsonObject { put("agents", if (all) JsonNull else JsonArray(emptyList())) }

internal fun agentToggleBody(current: List<String>, id: String, on: Boolean): JsonObject = buildJsonObject {
    put("agents", buildJsonArray { (if (on) (current - id) + id else current - id).forEach { add(JsonPrimitive(it)) } })
}

internal fun pluginZipBody(bytes: ByteArray): JsonObject = buildJsonObject { put("zip", Base64.getEncoder().encodeToString(bytes)) }

private val Pretty = Json { prettyPrint = true }

/** A revision's package as indented JSON, for reading. */
internal fun prettyPackage(pkg: PluginPackage): String = Pretty.encodeToString(JsonObject.serializer(), pkg.toJson())
