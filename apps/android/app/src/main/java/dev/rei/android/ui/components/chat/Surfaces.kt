package dev.rei.android.ui.components.chat

import android.util.Log
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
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
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.State
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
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
import dev.rei.android.data.KnowledgePageData
import dev.rei.android.data.ReiApi
import dev.rei.android.data.ReiApiException
import dev.rei.android.data.SpaceDataOp
import dev.rei.android.data.SpaceStaleRevisionException
import dev.rei.android.data.SpaceDataOpKind
import dev.rei.android.data.objects
import dev.rei.android.data.optionalString
import dev.rei.android.ui.UiText
import dev.rei.android.ui.components.LocalWorkspaceOpener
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

/** Configuration and callbacks that let one A2UI renderer serve both chat surfaces and Spaces. */
@Immutable
data class SurfaceHost(
    val hideHeader: Boolean = false,
    val interactive: Boolean = true,
    val onMutate: (suspend (SpaceDataOp) -> Unit)? = null,
    /** Receives the A2UI action envelope and the surface's live local data model (including unsaved input edits). */
    val onAction: (suspend (JsonObject, JsonObject) -> Unit)? = null,
    val loadKnowledgePage: (suspend (String) -> KnowledgePageData?)? = null,
    val openFile: ((fileId: String, versionId: String?) -> Unit)? = null,
    val openPage: ((pageId: String, anchor: String?) -> Unit)? = null,
    val openSpace: ((spaceId: String) -> Unit)? = null,
)

private class SurfaceEngine(
    val api: ReiApi,
    val id: String,
    val revision: Int,
    val sessionId: String?,
    val interactive: Boolean,
    private val draft: SurfaceDraft,
    private val hostState: State<SurfaceHost>,
    /** The draft outlives this composition, so the step belongs with it and not in the saved UI state. */
    val keptStep: Boolean = false,
) {
    val host: SurfaceHost get() = hostState.value
    var data by draft::data
    var step by draft::step
    var failure by mutableStateOf<String?>(null)
    var sending by mutableStateOf(false)
    var sent by draft::sent
    var revealed by mutableStateOf(emptySet<String>())
    var firstInvalid by mutableStateOf<String?>(null)
    var validationAttempt by mutableIntStateOf(0)
    private var request by draft::request

    fun reveal(fields: List<String>) {
        revealed = revealed + fields
        firstInvalid = fields.firstOrNull()
        validationAttempt++
    }

    private fun resolvedContext(event: JsonObject, scope: String): JsonObject {
        val resolved = (event["context"] as? JsonObject)?.mapValues { (_, value) ->
            surfaceValue(value, data, scope)
        }.orEmpty()
        return JsonObject(resolved.filterValues { it != null }.mapValues { it.value!! })
    }

    private fun actionEnvelope(
        name: String,
        sourceId: String,
        context: JsonObject,
        userMessage: String?,
        timestamp: String?,
    ): JsonObject = buildJsonObject {
        put("version", "1.0")
        put("action", buildJsonObject {
            put("name", name)
            put("surfaceId", id)
            put("sourceComponentId", sourceId)
            put("context", context)
            if (timestamp != null) put("timestamp", timestamp)
            if (!userMessage.isNullOrBlank()) put("userMessage", userMessage)
        })
    }

    suspend fun send(source: JsonObject, scope: String) {
        val event = (source["action"] as? JsonObject)?.get("event") as? JsonObject ?: return
        val name = event.optionalString("name") ?: return
        val sourceId = source.optionalString("id") ?: return
        val context = resolvedContext(event, scope)
        val userMessage = surfaceValue(event["userMessage"], data, scope).text().takeIf { it.isNotBlank() }
        val actionHost = host.onAction
        if (actionHost != null) {
            actionHost(actionEnvelope(name, sourceId, context, userMessage, Instant.now().toString()), data)
            sent = sent + sourceId
            return
        }
        val sid = sessionId ?: return
        val envelope = buildJsonObject {
            put("revision", revision)
            put("dataModel", data)
            put("action", actionEnvelope(name, sourceId, context, userMessage, null))
        }
        val payload = request?.takeIf { it.first == envelope }?.second ?: buildJsonObject {
            envelope.forEach { (key, value) -> put(key, value) }
            put("requestId", UUID.randomUUID().toString())
            val actionEnvelopeObject = envelope["action"] as JsonObject
            val action = actionEnvelopeObject["action"] as JsonObject
            val timestamped = JsonObject(action + ("timestamp" to JsonPrimitive(Instant.now().toString())))
            put("action", JsonObject(actionEnvelopeObject + ("action" to timestamped)))
        }
        request = envelope to payload
        api.request("POST", listOf("api", "sessions", sid, "surfaces", id, "actions"), payload, oneShot = true)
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
    val hostState = rememberUpdatedState(SurfaceHost())
    val interactive = !readOnly && id != null && owner == currentSessionId && state in setOf("live", "idle")
    val initial = create?.get("dataModel")
    val drafts = LocalSurfaceDrafts.current
    val engine = remember(api, id, revision, owner, interactive, initial, drafts) {
        val start = (initial as? JsonObject) ?: JsonObject(emptyMap())
        // One that takes no input shows what the agent sent, not what was never sent back.
        val kept = if (interactive && id != null) drafts?.get(id, revision, start) else null
        SurfaceEngine(
            api, id.orEmpty(), revision, owner, interactive,
            kept ?: SurfaceDraft(revision, start),
            hostState,
            keptStep = kept != null,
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
    SurfaceFrame(engine, title, state, drawable, spec, fallback) {
        if (detail && id != null) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                ReiIconButton(ReiIcons.Info, stringResource(R.string.surface_inspect), { inspect = true })
            }
        }
    }
    if (inspect && id != null) SurfaceInspector(api, owner, id, title) { inspect = false }
}

/**
 * Draws one A2UI Space surface tree (current revision or a history snapshot) through the shared resolver, renderers,
 * draw-budget guards and fallback. [host] supplies direct mutations, agent actions, Knowledge pages and
 * Library/Knowledge/Space navigation; [SurfaceHost.hideHeader] lets a screen draw its own title.
 */
@Composable
fun SpaceSurfaceView(
    api: ReiApi,
    surfaceId: String,
    title: String,
    revision: Int,
    components: List<JsonObject>,
    dataModel: JsonObject,
    modifier: Modifier = Modifier,
    fallback: String = "",
    host: SurfaceHost = SurfaceHost(),
    state: String = "live",
) {
    val hostState = rememberUpdatedState(host)
    val interactive = host.interactive && state in setOf("live", "idle")
    val engine = remember(api, surfaceId, revision, components, dataModel, interactive) {
        SurfaceEngine(api, surfaceId, revision, null, interactive, SurfaceDraft(revision, dataModel), hostState)
    }
    val drawable = state != "removed"
    val spec = remember(drawable, components, engine.data) {
        if (!drawable) null else try {
            if (components.size > SURFACE_PART_LIMIT) throw SurfaceTooLarge()
            val byId = components.associateBy { it.stringComponentId() }
            check("root" in byId && byId.size == components.size) { "Invalid surface component IDs." }
            val hasUnknownTypes = byId.values.any { it.optionalString("component") !in surfaceTypes }
            resolveSurface(byId, engine.data) to hasUnknownTypes
        } catch (failure: Exception) {
            Log.w("Surfaces", "Surface revision $revision could not be drawn (${failure.javaClass.simpleName})")
            null
        }
    }
    SurfaceFrame(
        engine = engine,
        title = title.take(SURFACE_TEXT_LIMIT),
        state = state,
        drawable = drawable,
        spec = spec,
        fallback = fallback.take(SURFACE_TEXT_LIMIT),
        modifier = modifier,
    )
}

@Composable
private fun SurfaceFrame(
    engine: SurfaceEngine,
    title: String,
    state: String,
    drawable: Boolean,
    spec: Pair<SurfaceSpec, Boolean>?,
    fallback: String,
    modifier: Modifier = Modifier,
    footer: @Composable () -> Unit = {},
) {
    val host = engine.host
    Surface(
        modifier.fillMaxWidth(),
        shape = ReiShapes.Card,
        color = ReiTheme.colors.card,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
    ) {
        BoxWithConstraints(Modifier.fillMaxWidth()) {
            CompositionLocalProvider(LocalSurfaceViewportWidth provides maxWidth) {
                Column(Modifier.padding(start = 14.dp, end = 4.dp, top = 12.dp, bottom = 4.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    if (!host.hideHeader) {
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
                        engine.failure?.let {
                            Text(it, color = MaterialTheme.colorScheme.error, modifier = Modifier.semantics { error(it) })
                        }
                    }
                    footer()
                }
            }
        }
    }
}

private fun JsonObject.stringComponentId() =
    optionalString("id")?.takeIf { it.isNotBlank() } ?: error("Missing surface component ID.")

private val surfaceTypes = setOf(
    "Column", "Row", "List", "Card", "Text", "Divider", "Image", "Icon", "Button", "TextField", "CheckBox",
    "ChoicePicker", "Slider", "DateTimeInput", "Tabs", "Table", "Chart", "Map", "Timeline", "Links", "Gallery", "Progress", "Steps",
    "Markdown", "Metric", "Board", "PageEmbed",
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
    data class Metric(val label: String, val value: String, val delta: String, val tone: String) : SurfaceSpec
    data class Board(
        val title: String, val columns: List<SurfaceBoardColumn>, val items: List<SurfaceBoardItem>, val itemsPath: String?,
    ) : SurfaceSpec
    data class PageEmbed(val pageId: String, val section: String?, val maxLines: Int) : SurfaceSpec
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
            "Image" -> text("url").takeIf(::isSurfaceDisplayUrl)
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
                val url = image.drawString("url")?.takeIf(::isSurfaceDisplayUrl) ?: return@mapNotNull null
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
            "Markdown" -> text("text").takeIf { it.isNotBlank() }?.let { SurfaceSpec.Markdown(it) } ?: SurfaceSpec.Empty
            "Metric" -> SurfaceSpec.Metric(
                label = text("label"),
                value = text("value"),
                delta = text("delta"),
                tone = normalizeSurfaceTone(text("tone")),
            )
            "Board" -> {
                val columns = resolved("columns").drawRecords().map { column ->
                    SurfaceBoardColumn(column.drawString("id").orEmpty(), column.drawString("title").orEmpty())
                }
                val items = resolved("items").drawRecords().map { item ->
                    SurfaceBoardItem(
                        id = item.drawString("id").orEmpty(),
                        title = item.drawString("title").orEmpty(),
                        subtitle = item.drawString("subtitle").orEmpty(),
                        badge = item.drawString("badge").orEmpty(),
                        columnId = item.drawString("columnId").orEmpty(),
                    )
                }
                SurfaceSpec.Board(
                    title = text("title"),
                    columns = columns,
                    items = items,
                    itemsPath = bindingPath(component["items"], scope),
                )
            }
            "PageEmbed" -> {
                val rawMax = (resolved("maxLines") as? JsonPrimitive)
                    ?.takeUnless { it.isString || it === JsonNull }?.content?.toIntOrNull()
                val maxLines = rawMax?.takeIf { it > 0 }?.coerceAtMost(MAX_SURFACE_PAGE_LINES) ?: DEFAULT_SURFACE_PAGE_LINES
                SurfaceSpec.PageEmbed(
                    pageId = text("pageId"),
                    section = text("section").takeIf { it.isNotBlank() },
                    maxLines = maxLines,
                )
            }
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
    engine: SurfaceEngine, spec: SurfaceSpec, modifier: Modifier = Modifier, error: String? = null,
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
        is SurfaceSpec.Markdown -> SurfaceMarkdown(engine.api, engine.host, spec.text)
        is SurfaceSpec.Plain -> if (spec.small) Text(spec.text, style = MaterialTheme.typography.bodySmall) else Text(spec.text)
        is SurfaceSpec.Rule -> SurfaceDivider(spec.vertical)
        is SurfaceSpec.Glyph -> SurfaceGlyph(spec.name)
        is SurfaceSpec.Picture -> SurfacePicture(engine.api, spec, engine.host)
        is SurfaceSpec.Checklist -> SurfaceChecklist(spec.items)
        is SurfaceSpec.Gallery -> SurfaceGallery(engine.api, spec.images, engine.host)
        is SurfaceSpec.Links -> SurfaceLinks(engine.api, spec.links, engine.host)
        is SurfaceSpec.Metric -> SurfaceMetric(spec)
        is SurfaceSpec.Board -> SurfaceBoard(spec, engine.host, engine.interactive)
        is SurfaceSpec.PageEmbed -> SurfacePageEmbed(engine.api, engine.host, spec)
        is SurfaceSpec.Timeline -> SurfaceTimeline(spec.items)
        is SurfaceSpec.Places -> SurfaceMap(spec.places)
        is SurfaceSpec.Link -> SurfaceLink(spec.url, spec.label.asString(), engine.host)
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
            modifier = modifier,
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
        is SurfaceSpec.Toggle -> SurfaceToggle(engine, spec)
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
    var saved by rememberSaveable(engine.id) { mutableIntStateOf(0) }
    val index = if (engine.keptStep) engine.step else saved
    fun goTo(step: Int) = if (engine.keptStep) engine.step = step else saved = step
    val current = index.coerceAtMost(spec.steps.lastIndex)
    val (title, child) = spec.steps.getOrNull(current) ?: return
    if (spec.steps.size > 1) Text(stringResource(R.string.surface_step_title, current + 1, spec.steps.size, title),
        style = MaterialTheme.typography.labelLarge)
    else if (title.isNotBlank()) Text(title, style = MaterialTheme.typography.labelLarge)
    key(current) { SurfaceView(engine, child) }
    Row(verticalAlignment = Alignment.CenterVertically) {
        if (current > 0) TextButton(enabled = !engine.sending, onClick = { goTo(current - 1) }) { Text(stringResource(R.string.common_back)) }
        if (current < spec.steps.lastIndex) {
            TextButton(enabled = !engine.sending, onClick = {
                val bad = if (engine.interactive) badSurfaceFields(child) else emptyList()
                if (bad.isEmpty()) goTo(current + 1) else engine.reveal(bad)
            }) { Text(stringResource(R.string.common_next)) }
        } else {
            SurfaceButton(engine, spec.submit, beforeSend = {
                val invalid = spec.steps.withIndex().map { (i, step) -> i to badSurfaceFields(step.second) }
                    .firstOrNull { it.second.isNotEmpty() }
                if (invalid != null) {
                    goTo(invalid.first)
                    engine.reveal(invalid.second)
                }
                invalid == null
            })
        }
    }
}

internal val LocalSubmittedSurfaceActions = staticCompositionLocalOf<Set<Pair<String, String>>> { emptySet() }

@Composable
private fun SurfaceToggle(engine: SurfaceEngine, spec: SurfaceSpec.Toggle) {
    val scope = rememberCoroutineScope()
    val stale = stringResource(R.string.surface_stale_revision)
    val actionFailed = stringResource(R.string.surface_action_failed)
    val mutate = engine.host.onMutate
    val direct = mutate != null && engine.interactive && spec.pointer != null
    var pending by remember { mutableStateOf(false) }
    var mutateError by remember { mutableStateOf<String?>(null) }
    val toggleEnabled = engine.interactive && spec.pointer != null && !pending && (direct || !engine.sending)
    Column {
        Row(
            Modifier
                .fillMaxWidth()
                .heightIn(min = 48.dp)
                .toggleable(value = spec.checked, enabled = toggleEnabled, role = Role.Checkbox) { next ->
                    val pointer = spec.pointer
                    if (pointer != null) {
                        if (mutate != null && engine.interactive) {
                            val doMutate = mutate
                            if (!pending) {
                                val previous = spec.checked
                                pending = true
                                mutateError = null
                                engine.input(pointer, JsonPrimitive(next))
                                scope.launch {
                                    try {
                                        doMutate(SpaceDataOp(SpaceDataOpKind.Toggle, pointer))
                                    } catch (failure: CancellationException) {
                                        throw failure
                                    } catch (failure: Exception) {
                                        engine.input(pointer, JsonPrimitive(previous))
                                        mutateError = surfaceFailureMessage(failure, stale, actionFailed)
                                    } finally {
                                        pending = false
                                    }
                                }
                            }
                        } else {
                            engine.input(pointer, JsonPrimitive(next))
                        }
                    }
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
            if (pending) CircularProgressIndicator(
                Modifier.padding(start = 8.dp).size(16.dp),
                strokeWidth = 2.dp,
            )
        }
        mutateError?.let { message ->
            Text(
                message,
                color = MaterialTheme.colorScheme.error,
                style = MaterialTheme.typography.bodySmall,
                modifier = Modifier.semantics { error(message) },
            )
        }
    }
}

@Composable
private fun SurfaceButton(engine: SurfaceEngine, spec: SurfaceSpec.Action, beforeSend: () -> Boolean = { true }) {
    val scope = rememberCoroutineScope()
    val source = spec.source
    val event = (source["action"] as? JsonObject)?.get("event") as? JsonObject
    val actionName = event?.optionalString("name")
    val mutate = engine.host.onMutate
    val stale = stringResource(R.string.surface_stale_revision)
    val actionFailed = stringResource(R.string.surface_action_failed)
    if (actionName == "rei:mutate" && mutate != null) {
        val doMutate = mutate
        var busy by remember { mutableStateOf(false) }
        var mutateError by remember { mutableStateOf<String?>(null) }
        Column {
            Button(
                onClick = {
                    val mutationEvent = event
                    if (!busy && engine.interactive && beforeSend()) {
                        busy = true
                        mutateError = null
                        scope.launch {
                            try {
                                doMutate(resolveReiMutate(mutationEvent, engine.data, spec.scope))
                            } catch (failure: CancellationException) {
                                throw failure
                            } catch (failure: Exception) {
                                mutateError = surfaceFailureMessage(failure, stale, actionFailed)
                            } finally {
                                busy = false
                            }
                        }
                    }
                },
                enabled = engine.interactive && !busy && source["action"] != null,
            ) { Text(spec.label.asString()) }
            mutateError?.let { message ->
                Text(
                    message,
                    color = MaterialTheme.colorScheme.error,
                    style = MaterialTheme.typography.bodySmall,
                    modifier = Modifier.semantics { error(message) },
                )
            }
        }
        return
    }
    val submitted = source.optionalString("id") in engine.sent
    Button(
        onClick = {
            if (!engine.sending && engine.interactive && beforeSend()) {
                engine.sending = true
                engine.failure = null
                scope.launch {
                    try {
                        engine.send(source, spec.scope)
                    } catch (failure: CancellationException) {
                        throw failure
                    } catch (failure: Exception) {
                        engine.failure = surfaceFailureMessage(failure, stale, actionFailed)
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
internal fun SurfaceLink(url: String, label: String, host: SurfaceHost? = null) {
    val context = LocalContext.current
    val opener = LocalWorkspaceOpener.current
    val file = parseSurfaceFileUri(url)
    when {
        isExternalMarkdownLink(url) -> TextButton(onClick = { openExternalLink(context, url) }) { Text(label) }
        file != null -> {
            val fileRef = file
            TextButton(onClick = {
                val target = host?.openFile
                if (target != null) target(fileRef.fileId, fileRef.versionId) else opener?.openFile(fileRef.fileId, fileRef.versionId)
            }) { Text(label) }
        }
    }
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

/** Maps a mutation or action failure to readable text; stale revision conflicts use the shared refresh message. */
internal fun surfaceFailureMessage(failure: Throwable, stale: String, fallback: String): String {
    if (failure is SpaceStaleRevisionException) return stale
    if (failure is ReiApiException && (failure.status == 409 || failure.code == "stale_revision" || failure.code == "stale_surface")) {
        return stale
    }
    val message = failure.message?.trim().orEmpty()
    return when {
        message == stale -> stale
        message.isNotBlank() -> message
        else -> fallback
    }
}

private const val SURFACE_DEEP_LIMIT = 8

/** Resolves dynamic `@path` / `@call` leaves recursively inside nested objects and arrays, up to depth 8 like Web. */
internal fun resolveDeep(value: JsonElement?, data: JsonObject, scope: String, depth: Int = 0): JsonElement? {
    if (depth > SURFACE_DEEP_LIMIT || value == null || value === JsonNull || value is JsonPrimitive) return value
    if (value is JsonArray) return JsonArray(value.map { resolveDeep(it, data, scope, depth + 1) ?: JsonNull })
    if (value is JsonObject) {
        val path = (value["@path"] as? JsonPrimitive)?.takeIf { it.isString }?.content
        val call = (value["@call"] as? JsonPrimitive)?.takeIf { it.isString }?.content
        if (path != null || call != null) return surfaceValue(value, data, scope)
        return JsonObject(value.mapValues { (_, child) ->
            resolveDeep(child, data, scope, depth + 1) ?: JsonNull
        })
    }
    return value
}

/** Resolves a `rei:mutate` Button event's `event.context` into a direct [SpaceDataOp] against [data] and [scope]. */
internal fun resolveReiMutate(event: JsonObject, data: JsonObject, scope: String): SpaceDataOp {
    val raw = event["context"] as? JsonObject ?: JsonObject(emptyMap())
    val op = SpaceDataOpKind.fromWire(resolveDeep(raw["op"], data, scope).text())
    val path = pointerPath(resolveDeep(raw["path"], data, scope).text(), scope)
    val value = if (raw.containsKey("value")) resolveDeep(raw["value"], data, scope) else null
    val rawClear = resolveDeep(raw["clearPath"], data, scope)
    val clearPath = (rawClear as? JsonPrimitive)
        ?.takeIf { it.isString && it.content.isNotEmpty() }
        ?.content
        ?.let { pointerPath(it, scope) }
    return SpaceDataOp(op, path, value, clearPath)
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
