package dev.rei.android.ui.components.chat

import android.util.Log
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.Checkbox
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.semantics.error
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import dev.rei.android.R
import dev.rei.android.data.ReiApi
import dev.rei.android.data.objects
import dev.rei.android.data.optionalString
import dev.rei.android.ui.UiText
import dev.rei.android.ui.components.markdown.ReiMarkdown
import dev.rei.android.ui.components.markdown.isExternalMarkdownLink
import dev.rei.android.ui.components.markdown.openExternalLink
import dev.rei.android.ui.icons.ReiIcons
import dev.rei.android.ui.components.ReiIconButton
import dev.rei.android.ui.components.ReiTextField
import dev.rei.android.ui.theme.ReiShapes
import dev.rei.android.ui.theme.ReiTheme
import androidx.compose.foundation.BorderStroke
import androidx.compose.material3.Surface
import java.time.Instant
import java.util.UUID
import kotlin.math.roundToInt
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

private class SurfaceEngine(
    val api: ReiApi,
    val id: String,
    val revision: Int,
    val sessionId: String,
    val interactive: Boolean,
    initial: JsonObject,
) {
    var data by mutableStateOf(initial)
    var failure by mutableStateOf<String?>(null)
    var sending by mutableStateOf(false)
    var sent by mutableStateOf(emptySet<String>())
    var revealed by mutableStateOf(emptySet<String>())
    var firstInvalid by mutableStateOf<String?>(null)
    var validationAttempt by mutableIntStateOf(0)
    private var request: Pair<JsonObject, JsonObject>? = null

    fun reveal(fields: List<String>) {
        revealed = revealed + fields
        firstInvalid = fields.firstOrNull()
        validationAttempt++
    }

    suspend fun send(source: JsonObject, scope: String) {
        val event = (source["action"] as? JsonObject)?.get("event") as? JsonObject ?: return
        val name = event.optionalString("name") ?: return
        val sourceId = source.optionalString("id") ?: return
        val resolved = (event["context"] as? JsonObject)?.mapValues { (_, value) ->
            surfaceValue(value, data, scope)
        }.orEmpty()
        val context = JsonObject(resolved.filterValues { it != null }.mapValues { it.value!! })
        val envelope = buildJsonObject {
            put("revision", revision)
            put("dataModel", data)
            put("action", buildJsonObject {
                put("version", "1.0")
                put("action", buildJsonObject {
                    put("name", name)
                    put("surfaceId", id)
                    put("sourceComponentId", sourceId)

                    put("context", context)
                    surfaceValue(event["userMessage"], data, scope).text().takeIf { it.isNotBlank() }
                        ?.let { put("userMessage", it) }
                })
            })
        }
        val payload = request?.takeIf { it.first == envelope }?.second ?: buildJsonObject {
            envelope.forEach { (key, value) -> put(key, value) }
            put("requestId", UUID.randomUUID().toString())
            val actionEnvelope = envelope["action"] as JsonObject
            val action = actionEnvelope["action"] as JsonObject
            val timestamped = JsonObject(action + ("timestamp" to JsonPrimitive(Instant.now().toString())))
            put("action", JsonObject(actionEnvelope + ("action" to timestamped)))
        }
        request = envelope to payload
        api.request("POST", listOf("api", "sessions", sessionId, "surfaces", id, "actions"), payload, oneShot = true)
        request = null
        sent = sent + sourceId
    }

    fun input(target: String, value: JsonElement) {
        data = pointerSet(data, target, value) as? JsonObject ?: data
    }
}

@Composable
fun InlineSurface(api: ReiApi, currentSessionId: String, value: JsonObject, detail: Boolean = false, readOnly: Boolean = false) {
    val id = value["surfaceId"].contentOrNull()?.takeIf { it.isNotBlank() }
    val state = value["state"].contentOrNull().orEmpty()
    val owner = value["sessionId"].contentOrNull() ?: currentSessionId
    val title = value["title"].contentOrNull().orEmpty().take(SURFACE_TEXT_LIMIT)
    val revision = value["revision"].contentOrNull()?.toIntOrNull() ?: 0
    val create = (value["message"] as? JsonObject)?.get("createSurface") as? JsonObject
    val supported = create?.get("catalogId").contentOrNull() == "rei/catalog/1" && value["protocolVersion"].contentOrNull() == "1.0"
    var inspect by remember(id) { mutableStateOf(false) }
    val interactive = !readOnly && id != null && owner == currentSessionId && state in setOf("live", "idle")
    val initial = create?.get("dataModel")
    val engine = remember(api, id, revision, owner, interactive, initial) {
        SurfaceEngine(
            api, id.orEmpty(), revision, owner, interactive,
            (initial as? JsonObject) ?: JsonObject(emptyMap()),
        )
    }
    val drawable = supported && state != "removed"
    val spec = remember(drawable, create, engine.data) {
        if (!drawable || create == null) null else {
            try {
                val entries = create["components"] as? JsonArray ?: error("Missing surface components.")
                if (entries.size > SURFACE_PART_LIMIT) throw SurfaceTooLarge()
                val components = create.objects("components").associateBy { it.stringComponentId() }
                check("root" in components && components.size == entries.size) { "Invalid surface component IDs." }
                val hasUnknownTypes = components.values.any { it.optionalString("component") !in surfaceTypes }
                resolveSurface(components, engine.data) to hasUnknownTypes
            } catch (failure: Exception) {
                Log.w("Surfaces", "Surface revision $revision could not be drawn (${failure.javaClass.simpleName})")
                null
            }
        }
    }
    val fallback = value["fallback"].contentOrNull().orEmpty().take(SURFACE_TEXT_LIMIT)
    Surface(
        Modifier.fillMaxWidth(),
        shape = ReiShapes.Card,
        color = ReiTheme.colors.card,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
    ) {
        Column(Modifier.padding(start = 14.dp, end = 4.dp, top = 12.dp, bottom = 4.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(Modifier.padding(end = 10.dp), verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    if (title.isNotBlank()) Text(title, style = MaterialTheme.typography.titleMedium)
                    when (state) {
                        "live" -> Text(stringResource(R.string.surface_state_live), style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        "removed" -> Text(stringResource(R.string.surface_state_removed), style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        "frozen" -> Text(stringResource(R.string.surface_state_frozen), style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                }
            }
            Column(Modifier.padding(end = 10.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                when {
                    spec != null -> {
                        val node = spec.first
                        SurfaceView(engine, if (node is SurfaceSpec.Titled && node.title == title) node.body else node)
                        if (spec.second && fallback.isNotBlank()) Text(fallback)
                    }
                    drawable -> {
                        if (fallback.isNotBlank()) Text(fallback)
                        Text(
                            stringResource(R.string.surface_fallback_note),
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                    fallback.isNotBlank() -> Text(fallback)
                }
                engine.failure?.let { Text(it, color = MaterialTheme.colorScheme.error) }
            }
            if (detail && id != null) {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                    ReiIconButton(ReiIcons.Info, stringResource(R.string.surface_inspect), { inspect = true })
                }
            }
        }
    }
    if (inspect && id != null) SurfaceInspector(api, owner, id, title) { inspect = false }
}

private fun JsonObject.stringComponentId() =
    optionalString("id")?.takeIf { it.isNotBlank() } ?: error("Missing surface component ID.")

private val surfaceTypes = setOf(
    "Column", "Row", "List", "Card", "Text", "Divider", "Image", "Icon", "Button", "TextField", "CheckBox",
    "ChoicePicker", "Slider", "DateTimeInput", "Tabs", "Table", "Chart", "Map", "Timeline", "Links", "Gallery", "Progress", "Steps",
)

/** What a surface draws, resolved from its components and data model. It holds only checked, ready-to-draw values. */
internal sealed interface SurfaceSpec {
    data object Empty : SurfaceSpec
    data class Stack(
        val children: List<SurfaceSpec>, val flow: String = "column", val align: String = "",
        val justify: String = "start", val weights: List<Float?> = emptyList(), val paged: Boolean = false,
    ) : SurfaceSpec
    data class Titled(val title: String, val body: SurfaceSpec) : SurfaceSpec
    data class Boxed(val child: SurfaceSpec) : SurfaceSpec
    data class Tabs(val titles: List<String>, val panes: List<SurfaceSpec>) : SurfaceSpec
    data class Markdown(val text: String) : SurfaceSpec
    data class Plain(val text: String, val small: Boolean = false) : SurfaceSpec
    data class Rule(val vertical: Boolean) : SurfaceSpec
    data class Glyph(val name: String) : SurfaceSpec
    data class Picture(val url: String, val description: String, val variant: String, val fit: String) : SurfaceSpec
    data class Link(val url: String, val label: UiText) : SurfaceSpec
    data class Action(val label: UiText, val source: JsonObject, val scope: String) : SurfaceSpec
    data class Field(val key: String, val errors: List<String?>, val body: SurfaceSpec) : SurfaceSpec
    data class DateTime(
        val label: String, val value: String, val pointer: String?, val date: Boolean, val time: Boolean,
        val min: String, val max: String,
    ) : SurfaceSpec
    data class TextInput(
        val value: String, val label: String, val placeholder: String, val pointer: String?,
        val multiline: Boolean, val obscured: Boolean, val numeric: Boolean,
    ) : SurfaceSpec
    data class Toggle(val checked: Boolean, val label: String, val pointer: String?) : SurfaceSpec
    data class Choices(
        val label: String, val options: List<Pair<String, String>>, val selected: List<String>,
        val exclusive: Boolean, val pointer: String?, val chips: Boolean,
    ) : SurfaceSpec
    data class Range(val label: String, val value: Float, val min: Float, val max: Float, val pointer: String?, val steps: Int) : SurfaceSpec
    data class Meter(val label: String, val status: String, val percent: Int?, val bar: Boolean) : SurfaceSpec
    data class Checklist(val items: List<SurfaceChecklistItem>) : SurfaceSpec
    data class Gallery(val images: List<SurfaceGalleryImage>) : SurfaceSpec
    data class Links(val links: List<SurfacePreviewLink>) : SurfaceSpec
    data class Timeline(val items: List<SurfaceTimelineItem>) : SurfaceSpec
    data class Places(val places: List<SurfacePlace>) : SurfaceSpec
    data class Form(val steps: List<Pair<String, SurfaceSpec>>, val submit: Action) : SurfaceSpec
    data class Table(
        val columns: List<SurfaceTableColumn>, val rows: List<Map<String, JsonElement>>, val sortable: Boolean,
        val filterable: Boolean, val pageSize: Int?, val caption: String?,
    ) : SurfaceSpec
    data class Chart(val labels: List<String>, val series: List<Pair<String, List<Double?>>>, val unit: String, val variant: String) : SurfaceSpec
}

/** Thrown when a surface would draw more parts than a phone should lay out at once. */
internal class SurfaceTooLarge : IllegalStateException("This surface has too many parts to draw.")

/** The most parts one surface may draw, counting every repeat of a template. */
internal const val SURFACE_PART_LIMIT = 2_000
private const val SURFACE_TEXT_LIMIT = 256_000
private const val SURFACE_VALUE_DEPTH = 40

/** Resolves the whole surface from `root`. Throws when it cannot, and the caller shows the fallback text. */
internal fun resolveSurface(components: Map<String, JsonObject>, data: JsonObject): SurfaceSpec =
    SurfaceResolver(components, data).node("root", "", 0)

private class SurfaceResolver(val components: Map<String, JsonObject>, val data: JsonObject) {
    private var parts = 0
    private var textSize = 0

    private fun countParts(count: Int) {
        if (count > SURFACE_PART_LIMIT - parts) throw SurfaceTooLarge()
        parts += count
    }

    private fun String.countText(): String = also {
        if (it.length > SURFACE_TEXT_LIMIT - textSize) throw SurfaceTooLarge()
        textSize += it.length
    }

    private fun JsonElement?.drawText(): String = text().countText()

    private fun JsonObject.drawString(key: String): String? = optionalString(key)?.countText()

    private fun JsonElement?.drawRecords(partsPerRecord: Int = 1): List<JsonObject> {
        val array = this as? JsonArray ?: return emptyList()
        if (array.size > (SURFACE_PART_LIMIT - parts) / partsPerRecord) throw SurfaceTooLarge()
        countParts(array.size * partsPerRecord)
        return array.mapNotNull { it as? JsonObject }
    }

    fun node(id: String, scope: String, depth: Int): SurfaceSpec {
        if (depth > 40) return SurfaceSpec.Empty
        val component = components[id] ?: return SurfaceSpec.Empty
        countParts(1)
        fun resolved(key: String) = surfaceValue(component[key], data, scope)
        fun text(key: String) = resolved(key).drawText()
        val type = component.optionalString("component").orEmpty()
        val body = when (type) {
            "Column", "List", "Row" -> {
                val childNodes = component["children"]
                SurfaceSpec.Stack(
                    children(childNodes, scope, depth),
                    flow = when {
                        type == "Row" -> "wrap"
                        type == "List" && text("direction") == "horizontal" -> "scroll"
                        else -> "column"
                    },
                    align = text("align"),
                    justify = text("justify"),
                    weights = (childNodes as? JsonArray).orEmpty().map {
                        components[it.text()]?.get("weight").contentOrNull()?.toFloatOrNull()?.takeIf { n -> n.isFinite() && n > 0f }
                    },
                    paged = childNodes is JsonObject,
                )
            }
            "Card" -> SurfaceSpec.Boxed(node(text("child"), scope, depth + 1))
            "Tabs" -> component["tabs"].drawRecords().let { tabs ->
                SurfaceSpec.Tabs(
                    tabs.map { surfaceValue(it["title"], data, scope).drawText() },
                    tabs.map { node(it.optionalString("child").orEmpty(), scope, depth + 1) },
                )
            }
            "Text" -> text("text").takeIf { it.isNotBlank() }?.let {
                if (text("variant") == "caption") SurfaceSpec.Plain(it, small = true) else SurfaceSpec.Markdown(it)
            } ?: SurfaceSpec.Empty
            "Icon" -> SurfaceSpec.Glyph(text("name"))
            "Divider" -> SurfaceSpec.Rule(text("axis") == "vertical")
            "Image" -> text("url").takeIf { it.startsWith("https://", ignoreCase = true) }
                ?.let { SurfaceSpec.Picture(it, text("description"), text("variant"), text("fit")) } ?: SurfaceSpec.Empty
            "Button" -> {
                val labelNode = components[text("child")]
                val label = surfaceValue(labelNode?.get("text") ?: labelNode?.get("name"), data, scope).drawText()
                SurfaceSpec.Action(if (label.isNotBlank()) UiText.Literal(label) else UiText.Resource(R.string.surface_send), component, scope)
            }
            "TextField" -> SurfaceSpec.TextInput(
                text("value"), text("label"), text("placeholder"), bindingPath(component["value"], scope),
                multiline = text("variant") == "longText", obscured = text("variant") == "obscured",
                numeric = text("variant") == "number",
            )
            "DateTimeInput" -> SurfaceSpec.DateTime(
                text("label"), text("value"), bindingPath(component["value"], scope),
                date = text("enableDate") != "false", time = text("enableTime") == "true",
                min = text("min"), max = text("max"),
            )
            "CheckBox" -> SurfaceSpec.Toggle(text("value") == "true", text("label"), bindingPath(component["value"], scope))
            "ChoicePicker" -> SurfaceSpec.Choices(
                text("label"),
                component["options"].drawRecords().map {
                    surfaceValue(it["value"], data, scope).drawText() to surfaceValue(it["label"], data, scope).drawText()
                },
                (resolved("value") as? JsonArray).orEmpty().also { countParts(it.size) }.map { it.drawText() },
                exclusive = text("variant") == "mutuallyExclusive",
                pointer = bindingPath(component["value"], scope),
                chips = text("displayStyle") == "chips",
            )
            "Slider" -> {
                val min = text("min").toFloatOrNull() ?: 0f
                val max = text("max").toFloatOrNull() ?: 100f
                if ((max - min).isFinite() && min < max) {
                    val value = (text("value").toFloatOrNull()?.takeIf { it.isFinite() } ?: min).coerceIn(min, max)
                    SurfaceSpec.Range(
                        text("label"), value, min, max, bindingPath(component["value"], scope),
                        text("steps").toIntOrNull()?.coerceIn(0, 1000) ?: 0,
                    )
                } else SurfaceSpec.Empty
            }
            "Progress" -> SurfaceSpec.Meter(
                text("label"), text("status"),
                (resolved("value") as? JsonPrimitive)?.takeUnless { it.isString }?.content?.toDoubleOrNull()
                    ?.takeIf(Double::isFinite)?.coerceIn(0.0, 100.0)?.roundToInt(),
                bar = text("variant") != "status",
            )
            "Steps" -> if (text("variant") == "checklist") {
                SurfaceSpec.Checklist(resolved("items").drawRecords().map { item ->
                    SurfaceChecklistItem(
                        item.drawString("title") ?: item.drawString("label").orEmpty(),
                        item.drawString("status") ?: "pending", item.drawString("detail").orEmpty(),
                    )
                })
            } else {
                SurfaceSpec.Form(
                    component["steps"].drawRecords().map { step ->
                        surfaceValue(step["title"], data, scope).drawText() to node(step.optionalString("child").orEmpty(), scope, depth + 1)
                    },
                    SurfaceSpec.Action(
                        text("submitLabel").let { if (it.isNotBlank()) UiText.Literal(it) else UiText.Resource(R.string.surface_submit) },
                        component,
                        scope,
                    ),
                )
            }
            "Table" -> {
                val columns = component["columns"].drawRecords().map {
                    SurfaceTableColumn(it["key"].drawText(), it["label"].drawText(), it.drawString("align"))
                }
                val rows = resolved("rows").drawRecords(columns.size.coerceAtLeast(1))
                SurfaceSpec.Table(
                    columns,
                    rows.map { row ->
                        columns.associate { column ->
                            val cell = row[column.key] as? JsonPrimitive ?: JsonNull
                            cell.drawText()
                            column.key to cell
                        }
                    },
                    sortable = component.optionalString("sortable") == "true",
                    filterable = component.optionalString("filterable") == "true",
                    pageSize = component.optionalString("pageSize")?.toIntOrNull()?.coerceIn(1, 100),
                    caption = component["caption"]?.drawText(),
                )
            }
            "Chart" -> {
                val labels = (resolved("labels") as? JsonArray).orEmpty()
                countParts(labels.size)
                val series = resolved("series").drawRecords(labels.size.coerceAtLeast(1))
                SurfaceSpec.Chart(
                    labels.map { it.drawText() },
                    series.map { entry ->
                        val values = (entry["values"] as? JsonArray).orEmpty()
                        countParts((values.size - labels.size.coerceAtLeast(1)).coerceAtLeast(0))
                        entry["name"].drawText() to values.map { it.contentOrNull()?.toDoubleOrNull()?.takeIf(Double::isFinite) }
                    },
                    text("unit"), text("variant").ifBlank { "bar" },
                )
            }
            "Gallery" -> SurfaceSpec.Gallery(resolved("images").drawRecords(3).mapNotNull { image ->
                val url = image.drawString("url")?.takeIf { it.startsWith("https://", ignoreCase = true) } ?: return@mapNotNull null
                SurfaceGalleryImage(url, image.drawString("caption").orEmpty(), image.drawString("link"))
            })
            "Links" -> SurfaceSpec.Links(resolved("links").drawRecords(2).map { link ->
                val url = link.drawString("url").orEmpty()
                SurfacePreviewLink(
                    url, link.drawString("title") ?: url, link.drawString("description").orEmpty(),
                    link.drawString("site").orEmpty(), link.drawString("image"),
                )
            })
            "Timeline" -> SurfaceSpec.Timeline(resolved("items").drawRecords(3).map { item ->
                SurfaceTimelineItem(
                    item.drawString("date").orEmpty(), item.drawString("time").orEmpty(), item.drawString("title").orEmpty(),
                    item.drawString("detail").orEmpty(), item.drawString("location").orEmpty(),
                )
            })
            "Map" -> SurfaceSpec.Places(resolved("places").drawRecords(2).mapNotNull { place ->
                val lat = place.drawString("lat")?.toDoubleOrNull()?.takeIf { it in -90.0..90.0 } ?: return@mapNotNull null
                val lon = place.drawString("lon")?.toDoubleOrNull()?.takeIf { it in -180.0..180.0 } ?: return@mapNotNull null
                SurfacePlace(place.drawString("name").orEmpty(), lat, lon, place.drawString("note").orEmpty())
            })
            else -> SurfaceSpec.Empty
        }
        val title = text("title")
        val titled = if (title.isNotBlank() && type in setOf("Table", "Chart", "Map", "Timeline", "Gallery", "Links", "Steps")) {
            SurfaceSpec.Titled(title, body)
        } else body
        return if (component["@checks"] is JsonArray) {
            val errors = surfaceErrors(component, data, scope)
            errors.filterNotNull().forEach { it.countText() }
            SurfaceSpec.Field("$scope#$id", errors, titled)
        } else titled
    }

    fun children(children: JsonElement?, scope: String, depth: Int): List<SurfaceSpec> = when (children) {
        is JsonArray -> children.map { node(it.text(), scope, depth + 1) }
        is JsonObject -> {
            val componentId = children.optionalString("componentId")
            val path = children.optionalString("path")?.let { pointerPath(it, scope) }
            val values = path?.let { pointerGet(data, it) } as? JsonArray
            if (componentId == null || path == null || values == null) emptyList()
            else values.indices.map { node(componentId, "${path.trimEnd('/')}/$it", depth + 1) }
        }
        else -> emptyList()
    }
}

@Composable
private fun SurfaceView(
    engine: SurfaceEngine, spec: SurfaceSpec, inputModifier: Modifier = Modifier, error: String? = null,
) {
    when (spec) {
        SurfaceSpec.Empty -> Unit
        is SurfaceSpec.Stack -> {
            val target = engine.firstInvalid
            val item = remember(spec, target) {
                if (target == null) null else spec.children.indexOfFirst { target in badSurfaceFields(it) }.takeIf { it >= 0 }
            }
            SurfaceLayout(spec, item, engine.validationAttempt) { SurfaceView(engine, it) }
        }
        is SurfaceSpec.Titled -> {
            Text(spec.title, style = MaterialTheme.typography.titleSmall)
            SurfaceView(engine, spec.body)
        }
        is SurfaceSpec.Boxed -> Card { Column(Modifier.padding(8.dp)) { SurfaceView(engine, spec.child) } }
        is SurfaceSpec.Tabs -> SurfaceTabs(engine, spec)
        is SurfaceSpec.Markdown -> ReiMarkdown(spec.text, engine.api)
        is SurfaceSpec.Plain -> if (spec.small) Text(spec.text, style = MaterialTheme.typography.bodySmall) else Text(spec.text)
        is SurfaceSpec.Rule -> SurfaceDivider(spec.vertical)
        is SurfaceSpec.Glyph -> SurfaceGlyph(spec.name)
        is SurfaceSpec.Picture -> SurfacePicture(engine.api, spec)
        is SurfaceSpec.Checklist -> SurfaceChecklist(spec.items)
        is SurfaceSpec.Gallery -> SurfaceGallery(engine.api, spec.images)
        is SurfaceSpec.Links -> SurfaceLinks(engine.api, spec.links)
        is SurfaceSpec.Timeline -> SurfaceTimeline(spec.items)
        is SurfaceSpec.Places -> SurfaceMap(spec.places)
        is SurfaceSpec.Link -> SurfaceLink(spec.url, spec.label.asString())
        is SurfaceSpec.Action -> SurfaceButton(engine, spec)
        is SurfaceSpec.Field -> SurfaceCheckedField(engine, spec)
        is SurfaceSpec.DateTime -> SurfaceDateTime(
            spec, engine.interactive && spec.pointer != null && !engine.sending,
            { next -> spec.pointer?.let { engine.input(it, JsonPrimitive(next)) } },
        )
        is SurfaceSpec.TextInput -> ReiTextField(
            value = spec.value,
            onValueChange = { if (spec.pointer != null) engine.input(spec.pointer, JsonPrimitive(it)) },
            label = spec.label,
            modifier = inputModifier,
            error = error,
            placeholder = spec.placeholder.ifBlank { null },
            enabled = engine.interactive && spec.pointer != null && !engine.sending,
            singleLine = !spec.multiline,
            visualTransformation = if (spec.obscured) PasswordVisualTransformation() else VisualTransformation.None,
            keyboardOptions = when {
                spec.obscured -> KeyboardOptions(keyboardType = KeyboardType.Password, autoCorrectEnabled = false)
                spec.numeric -> KeyboardOptions(keyboardType = KeyboardType.Decimal)
                else -> KeyboardOptions.Default
            },
        )
        is SurfaceSpec.Toggle -> {
            val toggleEnabled = engine.interactive && spec.pointer != null && !engine.sending
            Row(
                Modifier
                    .fillMaxWidth()
                    .heightIn(min = 48.dp)
                    .toggleable(value = spec.checked, enabled = toggleEnabled, role = Role.Checkbox) {
                        if (spec.pointer != null) engine.input(spec.pointer, JsonPrimitive(it))
                    }
                    .padding(vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Checkbox(
                    checked = spec.checked,
                    onCheckedChange = null,
                    enabled = toggleEnabled,
                    modifier = Modifier.clearAndSetSemantics {},
                )
                Text(spec.label, Modifier.padding(start = 8.dp))
            }
        }
        is SurfaceSpec.Choices -> {
            Text(spec.label)
            val enabled = engine.interactive && spec.pointer != null && !engine.sending
            if (spec.chips) FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                spec.options.forEach { (value, label) ->
                    val selected = value in spec.selected
                    FilterChip(selected, onClick = {
                        spec.pointer?.let { engine.input(it, JsonArray(surfaceChoice(spec, value, !selected).map(::JsonPrimitive))) }
                    }, label = { Text(label) }, enabled = enabled)
                }
            } else Column(if (spec.exclusive) Modifier.selectableGroup() else Modifier) {
                spec.options.forEach { (value, label) ->
                    val isSelected = value in spec.selected
                    val updateSelection: (Boolean) -> Unit = { select ->
                        if (spec.pointer != null) {
                            val next = when {
                                !select -> spec.selected - value
                                spec.exclusive -> listOf(value)
                                else -> spec.selected + value
                            }
                            engine.input(spec.pointer, JsonArray(next.map(::JsonPrimitive)))
                        }
                    }
                    if (spec.exclusive) {
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .heightIn(min = 48.dp)
                                .selectable(selected = isSelected, enabled = enabled, role = Role.RadioButton) {
                                    updateSelection(true)
                                }
                                .padding(vertical = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            RadioButton(selected = isSelected, onClick = null, enabled = enabled, modifier = Modifier.clearAndSetSemantics {})
                            Text(label, Modifier.padding(start = 8.dp))
                        }
                    } else {
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .heightIn(min = 48.dp)
                                .toggleable(value = isSelected, enabled = enabled, role = Role.Checkbox) { select ->
                                    updateSelection(select)
                                }
                                .padding(vertical = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Checkbox(checked = isSelected, onCheckedChange = null, enabled = enabled, modifier = Modifier.clearAndSetSemantics {})
                            Text(label, Modifier.padding(start = 8.dp))
                        }
                    }
                }
            }
        }
        is SurfaceSpec.Range -> {
            val sliderLabel = spec.label.ifBlank { stringResource(R.string.surface_slider) }
            Text("$sliderLabel: ${if (spec.value % 1f == 0f) spec.value.toLong() else spec.value}")
            androidx.compose.material3.Slider(
                value = spec.value,
                onValueChange = { next ->
                    val snapped = if (spec.steps > 0) {
                        val step = (spec.max - spec.min) / spec.steps
                        spec.min + ((next - spec.min) / step).roundToInt() * step
                    } else next
                    if (spec.pointer != null) engine.input(spec.pointer, JsonPrimitive(snapped.coerceIn(spec.min, spec.max)))
                },
                modifier = Modifier.semantics { contentDescription = sliderLabel },
                enabled = engine.interactive && spec.pointer != null && !engine.sending,
                valueRange = spec.min..spec.max,
                steps = (spec.steps - 1).coerceAtLeast(0),
            )
        }
        is SurfaceSpec.Meter -> SurfaceProgress(spec)
        is SurfaceSpec.Form -> SurfaceForm(engine, spec)
        is SurfaceSpec.Table -> SurfaceTable(spec)
        is SurfaceSpec.Chart -> SurfaceChart(spec)
    }
}

@Composable
private fun SurfaceTabs(engine: SurfaceEngine, spec: SurfaceSpec.Tabs) {
    var index by remember { mutableIntStateOf(0) }
    LaunchedEffect(engine.validationAttempt) {
        val target = engine.firstInvalid
        if (target != null) spec.panes.indexOfFirst { target in badSurfaceFields(it) }.takeIf { it >= 0 }?.let { index = it }
    }
    Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        spec.titles.forEachIndexed { i, title ->
            FilterChip(selected = index == i, onClick = { index = i }, label = { Text(title) })
        }
    }
    spec.panes.getOrNull(index)?.let { SurfaceView(engine, it) }
}

@Composable
private fun SurfaceCheckedField(engine: SurfaceEngine, spec: SurfaceSpec.Field) {
    val resources = LocalResources.current
    val errors = if (spec.key in engine.revealed) spec.errors.map { it ?: resources.getString(R.string.surface_invalid_field) } else emptyList()
    val viewport = remember { BringIntoViewRequester() }
    val focus = remember { FocusRequester() }
    LaunchedEffect(engine.validationAttempt) {
        if (spec.key == engine.firstInvalid && errors.isNotEmpty()) {
            viewport.bringIntoView()
            if (spec.body is SurfaceSpec.TextInput) focus.requestFocus()
        }
    }
    Column(Modifier.bringIntoViewRequester(viewport)) {
        val body = spec.body
        if (body is SurfaceSpec.Action) {
            SurfaceButton(engine, body, beforeSend = {
                if (spec.errors.isNotEmpty()) engine.reveal(listOf(spec.key))
                spec.errors.isEmpty()
            })
        } else {
            val fieldError = errors.takeIf { it.isNotEmpty() && body is SurfaceSpec.TextInput }?.joinToString("\n")
            SurfaceView(engine, body, Modifier.focusRequester(focus), fieldError)
        }
        if (spec.body !is SurfaceSpec.TextInput) for (message in errors) {
            Text(message, color = MaterialTheme.colorScheme.error, modifier = Modifier.semantics { error(message) })
        }
    }
}

private fun badSurfaceFields(spec: SurfaceSpec): List<String> = when (spec) {
    is SurfaceSpec.Field -> (if (spec.errors.isEmpty()) emptyList() else listOf(spec.key)) + badSurfaceFields(spec.body)
    is SurfaceSpec.Stack -> spec.children.flatMap(::badSurfaceFields)
    is SurfaceSpec.Tabs -> spec.panes.flatMap(::badSurfaceFields)
    is SurfaceSpec.Boxed -> badSurfaceFields(spec.child)
    is SurfaceSpec.Titled -> badSurfaceFields(spec.body)
    else -> emptyList()
}

private fun surfaceChoice(spec: SurfaceSpec.Choices, value: String, select: Boolean): List<String> = when {
    spec.exclusive -> listOf(value)
    !select -> spec.selected - value
    else -> spec.selected + value
}

@Composable
private fun SurfaceForm(engine: SurfaceEngine, spec: SurfaceSpec.Form) {
    val id = spec.submit.source.optionalString("id").orEmpty()
    val submitted = id in engine.sent || (engine.id to id) in LocalSubmittedSurfaceActions.current
    if (submitted) {
        Text(stringResource(R.string.surface_sent), style = MaterialTheme.typography.labelLarge)
        return
    }
    var index by rememberSaveable(engine.id) { mutableIntStateOf(0) }
    val current = index.coerceAtMost(spec.steps.lastIndex)
    val (title, child) = spec.steps.getOrNull(current) ?: return
    if (spec.steps.size > 1) Text(stringResource(R.string.surface_step_title, current + 1, spec.steps.size, title),
        style = MaterialTheme.typography.labelLarge)
    else if (title.isNotBlank()) Text(title, style = MaterialTheme.typography.labelLarge)
    key(current) { SurfaceView(engine, child) }
    Row(verticalAlignment = Alignment.CenterVertically) {
        if (current > 0) TextButton(enabled = !engine.sending, onClick = { index = current - 1 }) { Text(stringResource(R.string.common_back)) }
        if (current < spec.steps.lastIndex) {
            TextButton(enabled = !engine.sending, onClick = {
                val bad = if (engine.interactive) badSurfaceFields(child) else emptyList()
                if (bad.isEmpty()) index = current + 1 else engine.reveal(bad)
            }) { Text(stringResource(R.string.common_next)) }
        } else {
            SurfaceButton(engine, spec.submit, beforeSend = {
                val invalid = spec.steps.withIndex().map { (i, step) -> i to badSurfaceFields(step.second) }
                    .firstOrNull { it.second.isNotEmpty() }
                if (invalid != null) {
                    index = invalid.first
                    engine.reveal(invalid.second)
                }
                invalid == null
            })
        }
    }
}

internal val LocalSubmittedSurfaceActions = staticCompositionLocalOf<Set<Pair<String, String>>> { emptySet() }

@Composable
private fun SurfaceButton(engine: SurfaceEngine, spec: SurfaceSpec.Action, beforeSend: () -> Boolean = { true }) {
    val scope = rememberCoroutineScope()
    val resources = LocalResources.current
    val source = spec.source
    val submitted = source.optionalString("id") in engine.sent
    Button(
        onClick = {
            if (!engine.sending && beforeSend()) {
                engine.sending = true
                engine.failure = null
                scope.launch {
                    try {
                        engine.send(source, spec.scope)
                    } catch (failure: CancellationException) {
                        throw failure
                    } catch (failure: Exception) {
                        engine.failure = failure.message ?: resources.getString(R.string.surface_action_failed)
                    } finally {
                        engine.sending = false
                    }
                }
            }
        },
        enabled = engine.interactive && !engine.sending && source["action"] != null,
    ) { Text(if (submitted) stringResource(R.string.surface_sent) else spec.label.asString()) }
}

@Composable
internal fun SurfaceLink(url: String, label: String) {
    val context = LocalContext.current
    if (isExternalMarkdownLink(url)) TextButton(onClick = { openExternalLink(context, url) }) { Text(label) }
}

private fun JsonElement?.text(): String = when (this) {
    null, JsonNull -> ""
    is JsonPrimitive -> content
    else -> toString()
}

private fun JsonElement?.contentOrNull(): String? = (this as? JsonPrimitive)?.takeUnless { it === JsonNull }?.content

private fun bindingPath(value: JsonElement?, scope: String): String? =
    (value as? JsonObject)?.get("@path").contentOrNull()?.let { pointerPath(it, scope) }

private fun pointerPath(value: String, scope: String): String = when {
    value.startsWith("/") -> value
    value.isBlank() || value == "." -> scope.ifBlank { "/" }
    else -> "${scope.trimEnd('/')}/$value"
}

private fun pointerParts(path: String) = if (path == "/" || path == "") emptyList() else
    path.trimStart('/').split('/').map { it.replace("~1", "/").replace("~0", "~") }

internal fun pointerGet(data: JsonElement, path: String): JsonElement? = pointerParts(path).fold<String, JsonElement?>(data) { node, key ->
    when (node) {
        is JsonObject -> node[key]
        is JsonArray -> key.toIntOrNull()?.let { node.getOrNull(it) }
        else -> null
    }
}

internal fun pointerSet(data: JsonElement, path: String, value: JsonElement): JsonElement {
    val keys = pointerParts(path)
    if (keys.size > SURFACE_VALUE_DEPTH) return data
    fun replace(node: JsonElement?, depth: Int): JsonElement {
        if (depth == keys.size) return value
        val key = keys[depth]
        val index = key.toIntOrNull()
        if (node is JsonArray && index != null && index in node.indices) {
            return JsonArray(node.toMutableList().apply { set(index, replace(node[index], depth + 1)) })
        }
        val objectNode = node as? JsonObject ?: JsonObject(emptyMap())
        return JsonObject(objectNode + (key to replace(objectNode[key], depth + 1)))
    }
    return replace(data, 0)
}

// Android's ICU regex rejects an unescaped `}`, which the JVM accepts, so escape every brace.
private val interpolation = Regex("\\\\?\\$\\{([^}]*)\\}")

internal fun surfaceValue(value: JsonElement?, data: JsonObject, scope: String): JsonElement? =
    surfaceValue(value, data, scope, 0)

private fun surfaceValue(value: JsonElement?, data: JsonObject, scope: String, depth: Int): JsonElement? {
    if (depth > SURFACE_VALUE_DEPTH) throw SurfaceTooLarge()
    val objectValue = value as? JsonObject ?: return value
    bindingPath(objectValue, scope)?.let { return pointerGet(data, it) }
    val call = objectValue["@call"].contentOrNull()
    val args = objectValue["args"] as? JsonObject
    return when (call) {
        "formatString" -> JsonPrimitive(formatSurfaceString(surfaceValue(args?.get("value"), data, scope, depth + 1).text(), data, scope))
        "@index" -> JsonPrimitive((scope.substringAfterLast('/').toIntOrNull() ?: 0) + (args?.optionalString("offset")?.toIntOrNull() ?: 0))
        else -> if (call == null) value else surfaceCheckCall(call, args) { surfaceValue(it, data, scope, depth + 1) }
    }
}

private fun formatSurfaceString(template: String, data: JsonObject, scope: String): String = buildString {
    if (template.length > SURFACE_TEXT_LIMIT) throw SurfaceTooLarge()
    var end = 0
    for (match in interpolation.findAll(template)) {
        val start = match.range.first
        val replacement = if (match.value.startsWith("\\")) match.value.drop(1)
        else pointerGet(data, pointerPath(match.groupValues[1].trim(), scope)).text()
        if (start - end + replacement.length > SURFACE_TEXT_LIMIT - length) throw SurfaceTooLarge()
        append(template, end, start)
        append(replacement)
        end = match.range.last + 1
    }
    if (template.length - end > SURFACE_TEXT_LIMIT - length) throw SurfaceTooLarge()
    append(template, end, template.length)
}
