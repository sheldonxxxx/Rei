package dev.rei.android.feature.widgets

import dev.rei.android.data.SpaceDetail
import dev.rei.android.data.SpaceSummary
import dev.rei.android.data.SpaceViewKind
import dev.rei.android.data.optionalString
import dev.rei.android.ui.components.chat.SurfaceSpec
import dev.rei.android.ui.components.chat.resolveSurface
import dev.rei.android.ui.components.chat.surfaceCellText
import java.text.NumberFormat
import java.util.Locale
import kotlin.math.abs
import kotlin.math.roundToInt
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.longOrNull

data class SpaceWidgetMetric(
    val label: String,
    val value: String,
    val delta: String = "",
    val tone: String = "neutral",
)

data class SpaceWidgetMeter(
    val label: String,
    val status: String = "",
    val percent: Int? = null,
)

data class SpaceWidgetLine(
    val text: String,
    val secondary: String = "",
    val checked: Boolean? = null,
)

data class SpaceWidgetProjection(
    val title: String,
    val description: String,
    val viewKind: SpaceViewKind,
    val hasUnreadChanges: Boolean,
    val lastSyncedAt: Long?,
    val metrics: List<SpaceWidgetMetric>,
    val meters: List<SpaceWidgetMeter>,
    val lines: List<SpaceWidgetLine>,
    val fallbackText: String,
    val revision: Int = 0,
    val tags: List<String> = emptyList(),
    val hasDetail: Boolean = false,
)

private const val MAX_METRICS = 4
private const val MAX_METERS = 2
private const val MAX_LINES = 6
private const val EPOCH_MS_THRESHOLD = 1_000_000_000_000L

/**
 * Projects a Space's A2UI surface tree (or Canvas `dataModel`, prose fallback, and static HTML) into a
 * compact, Glance-friendly summary. Pure JVM function reusing [resolveSurface] so Space data expressions
 * and templates stay consistent with the app.
 */
fun projectSpaceForWidget(
    summary: SpaceSummary,
    detail: SpaceDetail?,
): SpaceWidgetProjection {
    val metrics = mutableListOf<SpaceWidgetMetric>()
    val meters = mutableListOf<SpaceWidgetMeter>()
    val lines = mutableListOf<SpaceWidgetLine>()

    val lastSyncedAt = detail?.feeds
        ?.mapNotNull { it.lastSyncedAt }
        ?.maxOrNull()
        ?: summary.updatedAt.takeIf { it > 0L }

    val cleanedFallback = if (summary.viewKind == SpaceViewKind.Canvas) {
        detail?.fallback?.let { cleanCanvasFallbackLines(it, summary.title) }.orEmpty()
    } else {
        detail?.fallback?.let(::cleanPlainLines).orEmpty()
    }

    if (summary.viewKind == SpaceViewKind.A2ui && detail != null && detail.components.isNotEmpty()) {
        val spec = runCatching {
            val byId = detail.components.associateBy { it.optionalString("id").orEmpty() }
            if ("root" in byId && !byId.containsKey("")) {
                resolveSurface(byId, detail.dataModel)
            } else {
                null
            }
        }.getOrNull()
        if (spec != null) {
            collectProjection(spec, metrics, meters, lines)
        }
    } else if (summary.viewKind == SpaceViewKind.Canvas && detail != null) {
        extractCanvasDataModel(detail.dataModel, metrics, meters, lines)
        if (lines.isEmpty() && cleanedFallback.isNotEmpty()) {
            cleanedFallback.take(3).forEach { line ->
                if (lines.size < MAX_LINES) lines += SpaceWidgetLine(text = line.take(80))
            }
        }
        if (metrics.isEmpty() && meters.isEmpty() && lines.isEmpty() && !detail.canvasHtml.isNullOrBlank()) {
            extractCanvasHtmlLines(detail.canvasHtml, summary.title).forEach { line ->
                if (lines.size < MAX_LINES) lines += SpaceWidgetLine(text = line.take(80))
            }
        }
    }

    val revisionSummary = if (summary.viewKind == SpaceViewKind.Canvas && detail != null) {
        detail.revisions
            .map { it.summary.trim() }
            .firstOrNull { it.isNotEmpty() && !isBoilerplateRevisionSummary(it) }
            .orEmpty()
    } else {
        ""
    }
    val tagsText = summary.tags.map { it.trim() }.filter { it.isNotEmpty() }.take(4).joinToString(" · ")

    val fallbackText = when {
        metrics.isEmpty() && meters.isEmpty() && lines.isEmpty() && cleanedFallback.isNotEmpty() -> {
            cleanedFallback.take(3).forEach { line ->
                if (lines.size < MAX_LINES) lines += SpaceWidgetLine(text = line.take(80))
            }
            cleanedFallback.joinToString("\n").take(240)
        }
        metrics.isEmpty() && meters.isEmpty() && lines.isEmpty() && summary.description.isNotBlank() -> {
            summary.description.trim().take(240)
        }
        metrics.isEmpty() && meters.isEmpty() && lines.isEmpty() && revisionSummary.isNotBlank() -> {
            revisionSummary.take(180)
        }
        metrics.isEmpty() && meters.isEmpty() && lines.isEmpty() && tagsText.isNotBlank() -> {
            tagsText.take(120)
        }
        else -> cleanedFallback.firstOrNull().orEmpty().take(120)
    }

    return SpaceWidgetProjection(
        title = summary.title.ifBlank { "Space" },
        description = summary.description.trim(),
        viewKind = summary.viewKind,
        hasUnreadChanges = summary.hasUnreadChanges,
        lastSyncedAt = lastSyncedAt,
        metrics = metrics,
        meters = meters,
        lines = lines,
        fallbackText = fallbackText,
        revision = summary.revision,
        tags = summary.tags,
        hasDetail = detail != null,
    )
}

private fun isBoilerplateRevisionSummary(summary: String): Boolean {
    val norm = summary.trim().lowercase(Locale.ROOT)
    return norm == "created custom canvas workspace" ||
        norm == "updated custom canvas" ||
        norm == "updated space" ||
        norm == "updated /"
}

// ---- Canvas dataModel extraction -----------------------------------------------------------------------------------

private val KpiArrayKeys = setOf("metrics", "stats", "kpis", "cards")
private val ShallowMetricObjectKeys = setOf("summary", "stats", "totals", "overview", "kpis")
private val TechnicalKeys = setOf(
    "id", "uid", "key", "nonce", "token", "url", "href", "html", "css", "svg",
    "image", "img", "avatar", "icon", "color", "theme", "style", "config",
    "meta", "schema", "version", "revision", "createdat", "updatedat",
)
private val ProgressKeys = setOf("progress", "completion", "percent", "pct")

private fun isTechnicalKey(key: String): Boolean {
    val lower = key.lowercase(Locale.ROOT).replace("_", "")
    return lower in TechnicalKeys || lower.startsWith("draft") || key.endsWith("Id") || key.endsWith("_id")
}

private fun humanizeKey(rawKey: String): String {
    var base = rawKey.trim()
    if (base.endsWith("Usd") && base.length > 3) base = base.removeSuffix("Usd")
    else if (base.endsWith("_usd") && base.length > 4) base = base.removeSuffix("_usd")
    else if (base.endsWith("Percent") && base.length > 7) base = base.removeSuffix("Percent")
    else if (base.endsWith("_percent") && base.length > 8) base = base.removeSuffix("_percent")
    else if (base.endsWith("Pct") && base.length > 3) base = base.removeSuffix("Pct")
    else if (base.endsWith("_pct") && base.length > 4) base = base.removeSuffix("_pct")

    val spaced = base
        .replace(Regex("([a-z0-9])([A-Z])"), "$1 $2")
        .replace(Regex("[_-]+"), " ")
        .trim()
    if (spaced.isEmpty()) return rawKey
    return spaced.lowercase(Locale.ROOT).replaceFirstChar { it.titlecase(Locale.ROOT) }
}

private fun formatScalarForKey(key: String, primitive: JsonPrimitive): String? {
    val lower = key.lowercase(Locale.ROOT)
    val asBool = primitive.booleanOrNull
    if (asBool != null) return null

    if (primitive.isString) {
        val text = primitive.content.trim()
        if (text.isEmpty() || text.length > 24) return null
        if (text.contains("://") || text.contains('<') || text.startsWith("{") || text.startsWith("[")) return null
        if (text.startsWith("/") || text.startsWith("file:")) return null
        return text
    }

    val num = primitive.doubleOrNull ?: return null
    val asLong = primitive.longOrNull
    if (asLong != null && abs(asLong) > EPOCH_MS_THRESHOLD) return null

    val isUsd = lower.endsWith("usd")
    val isPercent = lower.endsWith("percent") || lower.endsWith("pct")
    return when {
        isUsd -> formatUsd(num)
        isPercent -> "${num.roundToInt()}%"
        num % 1.0 == 0.0 -> NumberFormat.getIntegerInstance(Locale.US).format(num.toLong())
        else -> String.format(Locale.US, "%.1f", num)
    }
}

private fun formatUsd(amount: Double): String {
    val fmt = NumberFormat.getIntegerInstance(Locale.US)
    val rounded = if (amount % 1.0 == 0.0) fmt.format(amount.toLong()) else String.format(Locale.US, "%,.2f", amount)
    return if (amount < 0) "-$${rounded.removePrefix("-")}" else "$$rounded"
}

private fun extractCanvasDataModel(
    dataModel: JsonObject,
    metrics: MutableList<SpaceWidgetMetric>,
    meters: MutableList<SpaceWidgetMeter>,
    lines: MutableList<SpaceWidgetLine>,
) {
    if (dataModel.isEmpty()) return

    // 1. Explicit KPI/stat arrays first.
    for ((key, value) in dataModel) {
        if (key.lowercase(Locale.ROOT) in KpiArrayKeys && value is JsonArray) {
            extractKpiArray(value, metrics)
        }
    }

    // 2. Top-level scalar metrics and meters.
    for ((key, value) in dataModel) {
        if (isTechnicalKey(key)) continue
        if (value is JsonPrimitive) {
            val lower = key.lowercase(Locale.ROOT)
            val num = value.doubleOrNull
            if (lower in ProgressKeys && num != null && num in 0.0..100.0 && meters.size < MAX_METERS) {
                meters += SpaceWidgetMeter(label = humanizeKey(key), percent = num.roundToInt())
                continue
            }
            if (metrics.size < MAX_METRICS) {
                val formatted = formatScalarForKey(key, value) ?: continue
                metrics += SpaceWidgetMetric(
                    label = humanizeKey(key).take(36),
                    value = formatted.take(24),
                )
            }
        }
    }

    // 3. Shallow nested summary objects.
    for ((key, value) in dataModel) {
        if (metrics.size >= MAX_METRICS && meters.size >= MAX_METERS) break
        if (key.lowercase(Locale.ROOT) in ShallowMetricObjectKeys && value is JsonObject) {
            for ((subKey, subValue) in value) {
                if (isTechnicalKey(subKey) || subValue !is JsonPrimitive) continue
                val subLower = subKey.lowercase(Locale.ROOT)
                val num = subValue.doubleOrNull
                if (subLower in ProgressKeys && num != null && num in 0.0..100.0 && meters.size < MAX_METERS) {
                    meters += SpaceWidgetMeter(label = humanizeKey(subKey), percent = num.roundToInt())
                    continue
                }
                if (metrics.size < MAX_METRICS) {
                    val formatted = formatScalarForKey(subKey, subValue) ?: continue
                    metrics += SpaceWidgetMetric(
                        label = humanizeKey(subKey).take(36),
                        value = formatted.take(24),
                    )
                }
            }
        }
    }

    // 4. Collection arrays (items, tasks, expenses, events, rows, etc.).
    for ((key, value) in dataModel) {
        if (lines.size >= MAX_LINES) break
        if (key.lowercase(Locale.ROOT) in KpiArrayKeys) continue
        if (value is JsonArray && value.isNotEmpty()) {
            extractCollectionArray(value, lines)
        }
    }
}

private fun extractKpiArray(array: JsonArray, metrics: MutableList<SpaceWidgetMetric>) {
    for (element in array) {
        if (metrics.size >= MAX_METRICS) break
        val obj = element as? JsonObject ?: continue
        val label = obj.firstString("label", "title", "name") ?: continue
        val valueEl = obj["value"] ?: obj["count"] ?: obj["amount"] ?: obj["total"] ?: continue
        val valuePrim = valueEl as? JsonPrimitive ?: continue
        val valueStr = if (valuePrim.isString) valuePrim.content.trim() else formatScalarForKey("value", valuePrim)
        if (valueStr.isNullOrBlank()) continue
        val delta = obj.firstString("delta", "change").orEmpty()
        val tone = obj.firstString("tone").orEmpty().ifBlank { "neutral" }
        metrics += SpaceWidgetMetric(
            label = label.take(36),
            value = valueStr.take(24),
            delta = delta.take(24),
            tone = tone,
        )
    }
}

private fun extractCollectionArray(array: JsonArray, lines: MutableList<SpaceWidgetLine>) {
    for (element in array) {
        if (lines.size >= MAX_LINES) break
        when (element) {
            is JsonPrimitive -> if (element.isString) {
                val text = element.content.trim()
                if (text.isNotEmpty() && !text.contains("://")) {
                    lines += SpaceWidgetLine(text = text.take(72))
                }
            }
            is JsonObject -> {
                val primary = element.firstString("title", "name", "label", "text", "subject", "summary")
                    ?: continue
                val secondary = extractItemSecondary(element)
                val checked = extractItemChecked(element)
                lines += SpaceWidgetLine(
                    text = primary.take(72),
                    secondary = secondary.take(32),
                    checked = checked,
                )
            }
            else -> Unit
        }
    }
}

private val SecondaryKeys = listOf(
    "status", "value", "amount", "usd", "price", "date", "due", "time", "detail", "subtitle", "category", "artist", "count",
)

private fun extractItemSecondary(obj: JsonObject): String {
    for (key in SecondaryKeys) {
        val el = obj[key] ?: continue
        if (el === JsonNull) continue
        if (el is JsonPrimitive) {
            val formatted = if (key == "usd") {
                el.doubleOrNull?.let(::formatUsd) ?: el.content.trim().takeIf { it.isNotEmpty() }
            } else if (el.isString) {
                el.content.trim().takeIf { it.isNotEmpty() && it.length <= 32 && !it.contains("://") }
            } else {
                formatScalarForKey(key, el)
            }
            if (!formatted.isNullOrBlank()) return formatted
        }
    }
    return ""
}

private fun extractItemChecked(obj: JsonObject): Boolean? {
    for (key in listOf("done", "completed", "checked", "isDone")) {
        val el = obj[key] as? JsonPrimitive ?: continue
        el.booleanOrNull?.let { return it }
    }
    val status = obj.firstString("status")?.lowercase(Locale.ROOT) ?: return null
    return when (status) {
        "done", "complete", "completed" -> true
        else -> null
    }
}

private fun JsonObject.firstString(vararg keys: String): String? {
    for (key in keys) {
        val el = this[key] as? JsonPrimitive ?: continue
        if (el.isString) {
            val text = el.content.trim()
            if (text.isNotEmpty()) return text
        }
    }
    return null
}

// ---- Canvas fallback & HTML extraction -----------------------------------------------------------------------------

private fun cleanCanvasFallbackLines(text: String, title: String): List<String> {
    val normalizedTitle = title.trim().lowercase(Locale.ROOT)
    val out = mutableListOf<String>()
    var jsonDepth = 0

    for (raw in text.replace("\r\n", "\n").lineSequence()) {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) continue

        if (jsonDepth > 0) {
            jsonDepth = (jsonDepth + jsonNestingDelta(trimmed)).coerceAtLeast(0)
            continue
        }
        if (looksLikeJsonBlockStart(trimmed)) {
            val delta = jsonNestingDelta(trimmed)
            if (delta > 0) jsonDepth = delta
            continue
        }

        val cleaned = trimmed
            .replace(MarkdownHeadingPrefix, "")
            .replace(MarkdownBulletPrefix, "")
            .let(::stripInlineMarkdown)
        if (cleaned.isEmpty()) continue
        if (normalizedTitle.isNotEmpty() && cleaned.lowercase(Locale.ROOT) == normalizedTitle) continue
        if (isPlaceholderLine(cleaned)) continue
        out += cleaned
    }
    return out
}

private fun looksLikeJsonBlockStart(line: String): Boolean {
    if (line.startsWith("{") || line.startsWith("[")) return true
    return false
}

private fun jsonNestingDelta(line: String): Int {
    var depth = 0
    var inString = false
    var escaped = false
    for (ch in line) {
        when {
            escaped -> escaped = false
            ch == '\\' && inString -> escaped = true
            ch == '"' -> inString = !inString
            !inString && (ch == '{' || ch == '[') -> depth++
            !inString && (ch == '}' || ch == ']') -> depth--
        }
    }
    return depth
}

private val HtmlCommentRegex = Regex("<!--[\\s\\S]*?-->")
private val HtmlDropBlockRegex = Regex(
    "<(script|style|svg|noscript|template|button|input|select|option|textarea)\\b[^>]*>[\\s\\S]*?</\\1>",
    RegexOption.IGNORE_CASE,
)
private val HtmlVoidInputRegex = Regex("<input\\b[^>]*>", RegexOption.IGNORE_CASE)
private val HtmlTableCellBoundaryRegex = Regex("</t[dh]>\\s*<t[dh]\\b[^>]*>", RegexOption.IGNORE_CASE)
private val HtmlBlockBreakRegex = Regex(
    "</?(?:h[1-6]|p|li|tr|div|br|section|article|header|footer|ul|ol|table|thead|tbody|main|aside|blockquote)\\b[^>]*>",
    RegexOption.IGNORE_CASE,
)
private val HtmlTagRegex = Regex("<[^>]+>")
private val WhitespaceRunRegex = Regex("\\s+")
private val NumericEntityRegex = Regex("&#(x[0-9a-fA-F]+|[0-9]+);")
private val PunctuationOnlyRegex = Regex("^[\\p{Punct}\\s·—–…•-]+$")

private val PlaceholderLines = setOf(
    "—", "-", "–", "...", "…",
    "syncing…", "syncing...", "syncing",
    "loading…", "loading...", "loading",
    "custom canvas space ready.",
)

private fun isPlaceholderLine(text: String): Boolean {
    val norm = text.trim().lowercase(Locale.ROOT)
    return norm.isEmpty() || norm in PlaceholderLines || PunctuationOnlyRegex.matches(text)
}

private fun extractCanvasHtmlLines(html: String, title: String): List<String> {
    val normalizedTitle = title.trim().lowercase(Locale.ROOT)
    val stripped = html
        .replace(HtmlCommentRegex, " ")
        .replace(HtmlDropBlockRegex, " ")
        .replace(HtmlVoidInputRegex, " ")
        .replace(HtmlTableCellBoundaryRegex, " · ")
        .replace(HtmlBlockBreakRegex, "\n")
        .replace(HtmlTagRegex, " ")

    val seen = LinkedHashSet<String>()
    for (raw in stripped.lineSequence()) {
        val decoded = decodeHtmlEntities(raw).replace(WhitespaceRunRegex, " ").trim()
        if (isPlaceholderLine(decoded)) continue
        if (normalizedTitle.isNotEmpty() && decoded.lowercase(Locale.ROOT) == normalizedTitle) continue
        seen += decoded
        if (seen.size >= MAX_LINES) break
    }
    return seen.toList()
}

private fun decodeHtmlEntities(text: String): String {
    if ('&' !in text) return text
    return text
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
        .replace("&nbsp;", " ")
        .replace("&mdash;", "—")
        .replace("&ndash;", "–")
        .replace("&hellip;", "…")
        .replace(NumericEntityRegex) { match ->
            val raw = match.groupValues[1]
            val codePoint = if (raw.startsWith("x", ignoreCase = true)) {
                raw.substring(1).toIntOrNull(16)
            } else {
                raw.toIntOrNull(10)
            }
            if (codePoint != null && codePoint in 1..0x10FFFF) {
                String(Character.toChars(codePoint))
            } else {
                match.value
            }
        }
}

// ---- A2UI projection -----------------------------------------------------------------------------------------------

private fun collectProjection(
    spec: SurfaceSpec,
    metrics: MutableList<SpaceWidgetMetric>,
    meters: MutableList<SpaceWidgetMeter>,
    lines: MutableList<SpaceWidgetLine>,
) {
    when (spec) {
        SurfaceSpec.Empty,
        is SurfaceSpec.Rule,
        is SurfaceSpec.Glyph,
        is SurfaceSpec.Picture,
        is SurfaceSpec.Gallery,
        is SurfaceSpec.Places,
        is SurfaceSpec.DateTime,
        is SurfaceSpec.TextInput,
        is SurfaceSpec.Choices,
        is SurfaceSpec.Range,
        is SurfaceSpec.Action,
        is SurfaceSpec.Chart,
        is SurfaceSpec.Form,
        is SurfaceSpec.PageEmbed,
        -> Unit

        is SurfaceSpec.Stack -> spec.children.forEach { collectProjection(it, metrics, meters, lines) }
        is SurfaceSpec.Boxed -> collectProjection(spec.child, metrics, meters, lines)
        is SurfaceSpec.Titled -> collectProjection(spec.body, metrics, meters, lines)
        is SurfaceSpec.Field -> collectProjection(spec.body, metrics, meters, lines)
        is SurfaceSpec.Tabs -> spec.panes.firstOrNull()?.let { collectProjection(it, metrics, meters, lines) }

        is SurfaceSpec.Metric -> if (metrics.size < MAX_METRICS) {
            metrics += SpaceWidgetMetric(
                label = spec.label.trim().take(36),
                value = spec.value.trim().take(24),
                delta = spec.delta.trim().take(24),
                tone = spec.tone,
            )
        }

        is SurfaceSpec.Meter -> if (meters.size < MAX_METERS) {
            meters += SpaceWidgetMeter(
                label = spec.label.trim().take(48),
                status = spec.status.trim().take(24),
                percent = spec.percent,
            )
        }

        is SurfaceSpec.Toggle -> if (lines.size < MAX_LINES && spec.label.isNotBlank()) {
            lines += SpaceWidgetLine(text = spec.label.trim().take(72), checked = spec.checked)
        }

        is SurfaceSpec.Checklist -> spec.items.take(4).forEach { item ->
            if (lines.size < MAX_LINES && item.title.isNotBlank()) {
                val done = item.status.equals("done", ignoreCase = true) ||
                    item.status.equals("complete", ignoreCase = true) ||
                    item.status.equals("completed", ignoreCase = true)
                lines += SpaceWidgetLine(
                    text = item.title.trim().take(72),
                    secondary = item.detail.trim().take(40),
                    checked = done,
                )
            }
        }

        is SurfaceSpec.Table -> spec.rows.take(3).forEach { row ->
            if (lines.size < MAX_LINES) {
                val parts = spec.columns.take(2).mapNotNull { col ->
                    surfaceCellText(row[col.key]).trim().takeIf { it.isNotEmpty() }
                }
                if (parts.isNotEmpty()) {
                    lines += SpaceWidgetLine(
                        text = parts.first().take(52),
                        secondary = parts.getOrNull(1).orEmpty().take(32),
                    )
                }
            }
        }

        is SurfaceSpec.Board -> {
            if (spec.columns.isNotEmpty()) {
                val counts = spec.items.groupingBy { it.columnId }.eachCount()
                spec.columns.take(4).forEach { col ->
                    if (lines.size < MAX_LINES) {
                        lines += SpaceWidgetLine(
                            text = col.title.trim().take(48),
                            secondary = (counts[col.id] ?: 0).toString(),
                        )
                    }
                }
            }
        }

        is SurfaceSpec.Timeline -> spec.items.take(3).forEach { item ->
            if (lines.size < MAX_LINES && item.title.isNotBlank()) {
                val whenLabel = listOf(item.date.trim(), item.time.trim()).filter { it.isNotEmpty() }.joinToString(" ")
                lines += SpaceWidgetLine(text = item.title.trim().take(60), secondary = whenLabel.take(28))
            }
        }

        is SurfaceSpec.Links -> spec.links.take(3).forEach { link ->
            if (lines.size < MAX_LINES && link.title.isNotBlank()) {
                lines += SpaceWidgetLine(text = link.title.trim().take(60), secondary = link.site.trim().take(28))
            }
        }

        is SurfaceSpec.Markdown -> cleanPlainLines(spec.text).forEach { line ->
            if (lines.size < MAX_LINES) lines += SpaceWidgetLine(text = line.take(80))
        }

        is SurfaceSpec.Plain -> if (lines.size < MAX_LINES && spec.text.isNotBlank()) {
            val cleaned = stripInlineMarkdown(spec.text)
            if (cleaned.isNotEmpty()) lines += SpaceWidgetLine(text = cleaned.take(80))
        }

        is SurfaceSpec.Link -> if (lines.size < MAX_LINES) {
            val label = spec.label.toString().takeIf { it.isNotBlank() } ?: spec.url
            if (label.isNotBlank()) lines += SpaceWidgetLine(text = label.take(64))
        }
    }
}

private val MarkdownHeadingPrefix = Regex("^#{1,6}\\s+")
private val MarkdownBulletPrefix = Regex("^[-*+]\\s+")
private val MarkdownLinkRegex = Regex("""\[([^\]]+)\]\([^)]*\)""")
private val MarkdownMarkerRegex = Regex("[*_`~]+")

private fun cleanPlainLines(text: String): List<String> =
    text.replace("\r\n", "\n")
        .lineSequence()
        .map { raw ->
            raw.trim()
                .replace(MarkdownHeadingPrefix, "")
                .replace(MarkdownBulletPrefix, "")
                .let(::stripInlineMarkdown)
        }
        .filter { it.isNotEmpty() }
        .toList()

private fun stripInlineMarkdown(value: String): String =
    value.replace(MarkdownLinkRegex, "$1")
        .replace(MarkdownMarkerRegex, "")
        .trim()
