package dev.rei.android.ui.components.chat

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import dev.rei.android.R
import dev.rei.android.data.ReiApi
import dev.rei.android.ui.components.ReiSheet
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

private val prettyJson = Json { prettyPrint = true }

private fun JsonObject.property(key: String) = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content
private fun JsonObject.entriesOf(key: String) = (this[key] as? JsonArray).orEmpty().mapNotNull { it as? JsonObject }
private fun JsonObject.revisionNumber() = (this["revision"] as? JsonPrimitive)?.content?.toIntOrNull()

internal data class SurfaceComponentDiff(val added: Set<String>, val removed: Set<String>, val changed: List<String>)

internal fun surfaceComponentDiff(before: List<JsonObject>, after: List<JsonObject>): SurfaceComponentDiff {
    val old = before.mapNotNull { item -> item.property("id")?.let { it to item } }.toMap()
    val current = after.mapNotNull { item -> item.property("id")?.let { it to item } }.toMap()
    return SurfaceComponentDiff(current.keys - old.keys, old.keys - current.keys,
        current.keys.filter { it in old && old[it] != current[it] })
}

internal fun surfaceDataDiff(before: JsonElement?, after: JsonElement?): List<String> = buildList {
    fun addChanges(a: JsonElement?, b: JsonElement?, path: String, depth: Int) {
        if (size >= 32 || a == b) return
        if (a is JsonObject && b is JsonObject && depth < 24) {
            for (key in a.keys + b.keys) {
                if (size >= 32) break
                val escaped = key.replace("~", "~0").replace("/", "~1")
                addChanges(a[key], b[key], "$path/$escaped", depth + 1)
            }
        } else if (a is JsonArray && b is JsonArray && depth < 24) {
            for (i in 0 until maxOf(a.size, b.size)) {
                if (size >= 32) break
                addChanges(a.getOrNull(i), b.getOrNull(i), "$path/$i", depth + 1)
            }
        } else add(path.ifBlank { "/" })
    }
    addChanges(before, after, "", 0)
}

@Composable
internal fun SurfaceInspector(api: ReiApi, sessionId: String, id: String, title: String, dismiss: () -> Unit) {
    val resources = LocalResources.current
    var answer by remember(id) { mutableStateOf<JsonObject?>(null) }
    var error by remember(id) { mutableStateOf<String?>(null) }
    var reload by remember(id) { mutableIntStateOf(0) }
    LaunchedEffect(api, sessionId, id, reload) {
        try {
            error = null
            answer = api.request("GET", listOf("api", "sessions", sessionId, "surfaces", id))
        } catch (failure: CancellationException) {
            throw failure
        } catch (failure: Exception) {
            error = failure.message ?: resources.getString(R.string.surface_load_failed)
        }
    }
    val sheetTarget = title.ifBlank { stringResource(R.string.surface_noun) }
    ReiSheet(onDismiss = dismiss, title = stringResource(R.string.surface_inspect_title, sheetTarget)) {
        Column(
            Modifier.fillMaxWidth().padding(horizontal = 24.dp).verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            val data = answer
            val message = error
            when {
                message != null -> {
                    Text(message, color = MaterialTheme.colorScheme.error)
                    TextButton(onClick = { reload++ }) { Text(stringResource(R.string.common_try_again)) }
                }
                data == null -> CircularProgressIndicator(Modifier.padding(vertical = 8.dp))
                else -> {
                    SurfaceRevisions(api, sessionId, id, data)
                    SurfaceLog(stringResource(R.string.surface_actions), data.entriesOf("actions").asReversed()) { entry ->
                        listOfNotNull(entry.property("name"), entry.property("decision"), entry.property("reason")).joinToString(" · ")
                    }
                    SurfaceLog(stringResource(R.string.surface_failures), data.entriesOf("failures").asReversed()) { entry ->
                        val errors = (entry["errors"] as? JsonArray).orEmpty().mapNotNull { (it as? JsonPrimitive)?.content }
                        (listOfNotNull(entry.property("tool")) + errors.take(1)).joinToString(" · ")
                    }
                }
            }
        }
    }
}

@Composable
private fun SurfaceRevisions(api: ReiApi, sessionId: String, id: String, body: JsonObject) {
    val revisions = remember(body) { body.entriesOf("revisions").sortedByDescending { it.revisionNumber() } }
    SurfaceInspectorHeading(stringResource(R.string.surface_revisions))
    if (revisions.isEmpty()) {
        Text(stringResource(R.string.common_none))
        return
    }
    var picked by remember(id) { mutableIntStateOf(0) }
    var revisionPage by remember(id) { mutableIntStateOf(0) }
    val index = picked.coerceIn(revisions.indices)
    val shown = revisions[index]
    val page = revisionPage.coerceAtMost(revisions.lastIndex / 6)
    revisions.drop(page * 6).take(6).forEachIndexed { offset, entry ->
        val position = page * 6 + offset
        val heading = stringResource(R.string.surface_revision_summary, entry.revisionNumber() ?: 0, entry.property("summary").orEmpty())
        FilterChip(selected = index == position, onClick = { picked = position }, label = { Text(heading) })
    }
    if (revisions.size > 6) SurfacePages(page, revisions.lastIndex / 6) { revisionPage = it }
    val surface = body["surface"] as? JsonObject
    val preview = remember(surface, shown) { revisionPreview(surface, shown) }
    if (preview != null) {
        SurfaceInspectorHeading(stringResource(R.string.surface_revision_preview, shown.revisionNumber() ?: 0))
        CompositionLocalProvider(LocalSubmittedSurfaceActions provides emptySet()) {
            InlineSurface(api, sessionId, preview, readOnly = true)
        }
    } else Text(stringResource(R.string.surface_revision_expired), style = MaterialTheme.typography.bodySmall)
    val prior = revisions.getOrNull(index + 1)
    if (prior != null && prior["components"] is JsonArray && shown["components"] is JsonArray) {
        val change = remember(prior, shown) { surfaceComponentDiff(prior.entriesOf("components"), shown.entriesOf("components")) }
        val paths = remember(prior, shown) { surfaceDataDiff(prior["dataModel"], shown["dataModel"]) }
        SurfaceInspectorHeading(stringResource(R.string.surface_component_changes))
        if (change.added.isNotEmpty()) Text(stringResource(R.string.surface_components_added, change.added.joinToString(", ")))
        if (change.removed.isNotEmpty()) Text(stringResource(R.string.surface_components_removed, change.removed.joinToString(", ")))
        if (change.changed.isNotEmpty()) Text(stringResource(R.string.surface_components_modified, change.changed.joinToString(", ")))
        if (change.added.isEmpty() && change.removed.isEmpty() && change.changed.isEmpty()) Text(stringResource(R.string.surface_unchanged))
        SurfaceInspectorHeading(stringResource(R.string.surface_data_changes))
        Text(paths.joinToString(", ").ifBlank { stringResource(R.string.surface_unchanged) })
    }
}

private fun revisionPreview(surface: JsonObject?, revision: JsonObject): JsonObject? {
    surface ?: return null
    val components = revision["components"] as? JsonArray ?: return null
    val data = revision["dataModel"] as? JsonObject ?: return null
    val message = (surface["message"] as? JsonObject)?.get("createSurface") as? JsonObject
    return JsonObject(surface + buildJsonObject {
        put("state", "frozen")
        put("revision", revision.revisionNumber() ?: 0)
        put("message", buildJsonObject {
            put("createSurface", buildJsonObject {
                put("catalogId", message?.property("catalogId") ?: "rei/catalog/1")
                put("components", components)
                put("dataModel", data)
            })
        })
    })
}

@Composable
private fun SurfaceInspectorHeading(title: String) {
    Text(title, Modifier.semantics { heading() }, style = MaterialTheme.typography.titleSmall)
}

@Composable
private fun SurfaceLog(title: String, entries: List<JsonObject>, summary: (JsonObject) -> String) {
    SurfaceInspectorHeading(title)
    if (entries.isEmpty()) {
        Text(stringResource(R.string.common_none), color = MaterialTheme.colorScheme.onSurfaceVariant)
        return
    }
    var page by remember { mutableIntStateOf(0) }
    val last = entries.lastIndex / 6
    val current = page.coerceAtMost(last)
    for (entry in entries.drop(current * 6).take(6)) {
        var open by remember(entry) { mutableStateOf(false) }
        TextButton(onClick = { open = !open }) { Text(summary(entry).ifBlank { stringResource(R.string.common_details) }) }
        if (open) SelectionContainer {
            Text(prettyJson.encodeToString(JsonObject.serializer(), entry).take(12_000), style = MaterialTheme.typography.bodySmall)
        }
    }
    if (last > 0) SurfacePages(current, last) { page = it }
}
