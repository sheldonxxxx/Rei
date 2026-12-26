package dev.rei.android.feature.widgets

import dev.rei.android.data.SpaceDetail
import dev.rei.android.data.SpaceSummary
import dev.rei.android.data.SpaceViewKind
import dev.rei.android.data.optionalString
import dev.rei.android.ui.components.chat.SurfaceSpec
import dev.rei.android.ui.components.chat.resolveSurface
import dev.rei.android.ui.components.chat.surfaceCellText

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
)

private const val MAX_METRICS = 4
private const val MAX_METERS = 2
private const val MAX_LINES = 6

/**
 * Projects a Space's A2UI surface tree (or Canvas fallback) into a compact, Glance-friendly summary.
 * Pure JVM function reusing [resolveSurface] so Space data expressions and templates stay consistent with the app.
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
    }

    val cleanedFallback = detail?.fallback?.let(::cleanPlainLines).orEmpty()
    val fallbackText = when {
        metrics.isEmpty() && meters.isEmpty() && lines.isEmpty() && cleanedFallback.isNotEmpty() -> {
            cleanedFallback.take(3).forEach { line ->
                if (lines.size < MAX_LINES) lines += SpaceWidgetLine(text = line)
            }
            cleanedFallback.joinToString("\n").take(240)
        }
        metrics.isEmpty() && meters.isEmpty() && lines.isEmpty() && summary.description.isNotBlank() -> {
            summary.description.trim().take(240)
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
    )
}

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
