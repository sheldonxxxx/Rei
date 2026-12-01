package dev.rei.android.ui.components.chat

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import dev.rei.android.R
import dev.rei.android.ui.components.ReiTextField
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlin.math.atan2
import kotlin.math.roundToInt

internal data class SurfaceTableColumn(val key: String, val label: String, val align: String? = null)

internal fun surfaceCellText(cell: JsonElement?): String = (cell as? JsonPrimitive)?.takeUnless { it === JsonNull }?.content.orEmpty()

private fun numberCell(cell: JsonElement?): Double? =
    (cell as? JsonPrimitive)?.takeUnless { it.isString || it === JsonNull }?.content?.toDoubleOrNull()

private val tableTextPart = Regex("[0-9]+|[^0-9]+")

internal fun compareSurfaceCells(first: JsonElement?, second: JsonElement?): Int {
    val a = surfaceCellText(first)
    val b = surfaceCellText(second)
    if (a.isEmpty() || b.isEmpty()) return a.isEmpty().compareTo(b.isEmpty())
    val numberA = numberCell(first)
    val numberB = numberCell(second)
    if (numberA != null && numberB != null) return numberA.compareTo(numberB)
    val partsA = tableTextPart.findAll(a).toList()
    val partsB = tableTextPart.findAll(b).toList()
    for ((partA, partB) in partsA.zip(partsB)) {
        val numA = partA.value.toBigIntegerOrNull()
        val numB = partB.value.toBigIntegerOrNull()
        val order = if (numA != null && numB != null) numA.compareTo(numB) else partA.value.compareTo(partB.value, ignoreCase = true)
        if (order != 0) return order
    }
    return partsA.size.compareTo(partsB.size)
}

@Composable
internal fun SurfaceTable(spec: SurfaceSpec.Table) {
    var query by remember { mutableStateOf("") }
    var sort by remember { mutableStateOf<String?>(null) }
    var ascending by remember { mutableStateOf(true) }
    var page by remember { mutableIntStateOf(0) }
    val colWidth = (124 * LocalDensity.current.fontScale.coerceAtLeast(1f)).dp
    val alignment = remember(spec.columns, spec.rows) {
        spec.columns.associate { column ->
            val values = spec.rows.mapNotNull { it[column.key] }.filterNot { it === JsonNull }
            column.key to when (column.align) {
                "center" -> TextAlign.Center
                "start" -> TextAlign.Start
                "end" -> TextAlign.End
                else -> if (values.isNotEmpty() && values.all { numberCell(it) != null }) TextAlign.End else TextAlign.Start
            }
        }
    }
    if (spec.filterable) ReiTextField(
        query, { query = it; page = 0 }, label = stringResource(R.string.surface_filter_rows), singleLine = true,
    )
    val ordered = remember(spec.rows, spec.columns, query, sort, ascending) {
        val q = query.trim()
        val matches = if (q.isEmpty()) spec.rows else spec.rows.filter { row ->
            spec.columns.any { surfaceCellText(row[it.key]).contains(q, ignoreCase = true) }
        }
        val key = sort
        if (key == null) matches else matches.sortedWith { a, b ->
            compareSurfaceCells(a[key], b[key]) * if (ascending) 1 else -1
        }
    }
    val limit = spec.pageSize ?: 10
    val last = ((ordered.size - 1).coerceAtLeast(0)) / limit
    val current = page.coerceAtMost(last)
    Column(Modifier.horizontalScroll(rememberScrollState())) {
        Row {
            for (col in spec.columns) {
                val active = sort == col.key
                val state = stringResource(if (!active) R.string.surface_sort_none else if (ascending) R.string.surface_sort_ascending else R.string.surface_sort_descending)
                val content: @Composable () -> Unit = {
                    Text(col.label + if (!active) "" else if (ascending) " ↑" else " ↓",
                        Modifier.fillMaxWidth(), textAlign = alignment[col.key], style = MaterialTheme.typography.labelLarge)
                }
                if (spec.sortable) TextButton(
                    onClick = {
                        when {
                            !active -> { sort = col.key; ascending = true }
                            ascending -> ascending = false
                            else -> sort = null
                        }
                        page = 0
                    },
                    modifier = Modifier.width(colWidth).semantics { heading(); stateDescription = state },
                    content = { content() },
                ) else Column(Modifier.width(colWidth).padding(8.dp).semantics { heading() }) { content() }
            }
        }
        HorizontalDivider()
        ordered.drop(current * limit).take(limit).forEach { row ->
            Row {
                for (col in spec.columns) {
                    val value = surfaceCellText(row[col.key])
                    val description = stringResource(R.string.surface_chart_cell, col.label, value)
                    Text(value, Modifier.width(colWidth).padding(8.dp).semantics { contentDescription = description },
                        textAlign = alignment[col.key])
                }
            }
            HorizontalDivider()
        }
    }
    if (ordered.isEmpty()) Text(stringResource(R.string.surface_no_rows), style = MaterialTheme.typography.bodySmall)
    if (last > 0) SurfacePages(current, last, { page = it })
    spec.caption?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
}

@Composable
internal fun SurfacePages(page: Int, last: Int, change: (Int) -> Unit) {
    FlowRow(itemVerticalAlignment = androidx.compose.ui.Alignment.CenterVertically) {
        TextButton(enabled = page > 0, onClick = { change(page - 1) }) { Text(stringResource(R.string.common_previous)) }
        Text(stringResource(R.string.surface_page_of, page + 1, last + 1), style = MaterialTheme.typography.bodySmall)
        TextButton(enabled = page < last, onClick = { change(page + 1) }) { Text(stringResource(R.string.common_next)) }
    }
}

private data class PieSlice(val index: Int, val start: Float, val sweep: Float)

private fun pieSlices(values: List<Double?>, count: Int): List<PieSlice> {
    val maximum = values.take(count).filterNotNull().maxOrNull()?.coerceAtLeast(0.0) ?: 0.0
    if (maximum == 0.0) return emptyList()
    val positive = values.take(count).map { (it ?: 0.0).coerceAtLeast(0.0) / maximum }
    val total = positive.sum()
    if (total == 0.0) return emptyList()
    var angle = 0f
    return positive.mapIndexedNotNull { index, value ->
        if (value == 0.0) null else {
            val sweep = (360 * value / total).toFloat()
            PieSlice(index, angle, sweep).also { angle += sweep }
        }
    }
}

@Composable
internal fun SurfaceChart(spec: SurfaceSpec.Chart) {
    if (spec.labels.isEmpty() || spec.series.isEmpty()) return
    val scheme = MaterialTheme.colorScheme
    val palette = listOf(scheme.primary, scheme.tertiary, scheme.secondary, scheme.error, scheme.inversePrimary)
    var hidden by remember { mutableStateOf(emptySet<Int>()) }
    var active by remember { mutableIntStateOf(-1) }
    var showData by remember { mutableStateOf(false) }
    val pie = spec.variant == "pie"
    val shown = spec.series.indices.filter { if (pie) it == 0 else it !in hidden }
    val slices = remember(spec.series, spec.labels.size) { pieSlices(spec.series.first().second, spec.labels.size) }
    val values = shown.flatMap { spec.series[it].second.filterNotNull() }
    val high = (values.maxOrNull() ?: 0.0).coerceAtLeast(0.0)
    val low = (values.minOrNull() ?: 0.0).coerceAtMost(0.0)
    val density = maxOf(high, -low).takeIf { it > 0.0 } ?: 1.0
    val top = high / density
    val extent = (top - low / density).takeIf { it > 0.0 } ?: 1.0
    val chartDescription = stringResource(when (spec.variant) {
        "line" -> R.string.surface_chart_line
        "pie" -> R.string.surface_chart_pie
        else -> R.string.surface_chart_bar
    })
    if (!pie && spec.series.size > 1) FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        spec.series.forEachIndexed { index, (name, _) ->
            FilterChip(index !in hidden, onClick = {
                hidden = if (index in hidden) hidden - index else if (shown.size > 1) hidden + index else hidden
            }, label = { Text(name) }, leadingIcon = { SurfaceChartSwatch(palette[index % palette.size]) })
        }
    }
    if (spec.unit.isNotBlank()) Text(spec.unit, style = MaterialTheme.typography.labelMedium)
    val selected = spec.labels.getOrNull(active)
    val choices = if (pie) slices.map(PieSlice::index) else spec.labels.indices.toList()
    val previousPoint = stringResource(R.string.surface_chart_previous)
    val nextPoint = stringResource(R.string.surface_chart_next)
    fun selectPoint(move: Int): Boolean {
        if (choices.isEmpty()) return false
        val current = choices.indexOf(active)
        val target = if (current == -1) {
            if (move > 0) 0 else choices.lastIndex
        } else Math.floorMod(current + move, choices.size)
        active = choices[target]
        return true
    }
    Canvas(Modifier.fillMaxWidth().height(168.dp).semantics {
        contentDescription = chartDescription
        customActions = listOf(
            CustomAccessibilityAction(previousPoint) { selectPoint(-1) },
            CustomAccessibilityAction(nextPoint) { selectPoint(1) },
        )
    }
        .pointerInput(spec.variant, spec.labels.size, slices) {
            detectTapGestures { point ->
                active = if (pie) {
                    val delta = point - Offset(size.width / 2f, size.height / 2f)
                    val angle = ((atan2(delta.y, delta.x) * 180 / Math.PI + 450) % 360).toFloat()
                    if (delta.getDistance() > (minOf(size.width, size.height) / 2f - 3.dp.toPx())) -1
                    else slices.firstOrNull { angle >= it.start && angle < it.start + it.sweep }?.index ?: -1
                } else if (spec.variant == "line") {
                    ((point.x / size.width - .05f) / .90f * (spec.labels.size - 1)).roundToInt().coerceIn(spec.labels.indices)
                } else (point.x / size.width * spec.labels.size).toInt().coerceIn(spec.labels.indices)
            }
        },
    ) {
        if (pie) {
            val diameter = size.minDimension - 6.dp.toPx()
            val top = center - Offset(diameter / 2f, diameter / 2f)
            for (slice in slices) {
                drawArc(palette[slice.index % palette.size], slice.start - 90f, slice.sweep, true,
                    topLeft = top, size = Size(diameter, diameter), alpha = if (active < 0 || slice.index == active) 1f else .48f)
            }
        } else {
            val verticalPadding = 8.dp.toPx()
            fun y(n: Double) = verticalPadding + ((top - n / density) / extent).toFloat() * (size.height - 2 * verticalPadding)
            val baseline = y(0.0)
            drawLine(scheme.outlineVariant, Offset(0f, baseline), Offset(size.width, baseline))
            val groupWidth = size.width / spec.labels.size
            shown.forEachIndexed { group, series ->
                val color = palette[series % palette.size]
                val samples = spec.series[series].second
                var previous: Offset? = null
                for (index in spec.labels.indices) {
                    val value = samples.getOrNull(index)
                    if (value == null) { previous = null; continue }
                    if (spec.variant == "line") {
                        val x = if (spec.labels.size == 1) size.width / 2f else size.width * (.05f + .90f * index / spec.labels.lastIndex)
                        val point = Offset(x, y(value))
                        previous?.let { drawLine(color, it, point, strokeWidth = 2.dp.toPx()) }
                        drawCircle(color, if (active == index) 5.dp.toPx() else 2.5.dp.toPx(), point)
                        previous = point
                    } else {
                        val width = groupWidth * .76f / shown.size
                        val x = index * groupWidth + groupWidth * .12f + width * group
                        drawRect(color, Offset(x, minOf(y(value), baseline)), Size(width * .86f, kotlin.math.abs(baseline - y(value))),
                            alpha = if (active < 0 || active == index) 1f else .48f)
                    }
                }
            }
        }
    }
    if (!pie) {
        val middle = spec.labels.size / 2
        val indexes = listOf(0, middle, spec.labels.lastIndex).distinct()
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            for (i in indexes) Text(spec.labels[i].take(24), modifier = Modifier.weight(1f, fill = false), style = MaterialTheme.typography.labelSmall)
        }
    } else if (slices.isEmpty()) {
        Text(stringResource(R.string.surface_no_rows), style = MaterialTheme.typography.bodySmall)
    } else {
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            for (slice in slices.take(8)) {
                FilterChip(active == slice.index, onClick = { active = if (active == slice.index) -1 else slice.index },
                    label = { Text(spec.labels[slice.index]) },
                    leadingIcon = { SurfaceChartSwatch(palette[slice.index % palette.size]) })
            }
        }
    }
    if (selected != null) {
        val numbers = shown.joinToString(" · ") { i ->
            val (name, samples) = spec.series[i]
            val amount = chartNumber(samples.getOrNull(active), spec.unit)
            if (shown.size > 1) "$name: $amount" else amount
        }
        val share = slices.firstOrNull { it.index == active }?.let { " (${(it.sweep / 3.6f).roundToInt()}%)" }.orEmpty()
        Text("$selected: $numbers${if (pie) share else ""}", Modifier.semantics { liveRegion = LiveRegionMode.Polite },
            style = MaterialTheme.typography.bodyMedium)
    }
    TextButton(onClick = { showData = !showData }) { Text(stringResource(if (showData) R.string.surface_hide_data else R.string.surface_show_data)) }
    if (showData) {
        SurfaceTable(SurfaceSpec.Table(
            listOf(SurfaceTableColumn("label", chartDescription)) +
                shown.map { SurfaceTableColumn(it.toString(), listOf(spec.series[it].first, spec.unit).filter(String::isNotBlank).joinToString(" "), "end") },
            spec.labels.mapIndexed { index, label ->
                mapOf("label" to JsonPrimitive(label)) + shown.associate {
                    it.toString() to (spec.series[it].second.getOrNull(index)?.let { value -> JsonPrimitive(displayChartNumber(value)) } ?: JsonNull)
                }
            },
            sortable = false, filterable = false, pageSize = 10, caption = null,
        ))
    }
}

@Composable
private fun SurfaceChartSwatch(color: Color) {
    Box(Modifier.size(9.dp).background(color, CircleShape))
}

private fun chartNumber(value: Double?, unit: String): String {
    val number = value?.let(::displayChartNumber) ?: "–"
    return listOf(number, unit).filter(String::isNotBlank).joinToString(" ")
}

private fun displayChartNumber(value: Double): String =
    if (value % 1.0 == 0.0 && value >= Long.MIN_VALUE.toDouble() && value < Long.MAX_VALUE.toDouble()) {
        value.toLong().toString()
    } else value.toString()
