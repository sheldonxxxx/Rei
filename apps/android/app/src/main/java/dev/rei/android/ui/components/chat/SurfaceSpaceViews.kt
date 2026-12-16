package dev.rei.android.ui.components.chat

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.error
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.unit.dp
import dev.rei.android.R
import dev.rei.android.data.KnowledgePageData
import dev.rei.android.data.ReiApi
import dev.rei.android.data.SpaceDataOp
import dev.rei.android.data.SpaceDataOpKind
import dev.rei.android.ui.components.LocalWorkspaceOpener
import dev.rei.android.ui.components.WorkspaceOpener
import dev.rei.android.ui.components.markdown.ReiMarkdown
import dev.rei.android.ui.icons.ReiIcons
import dev.rei.android.ui.theme.ReiShapes
import dev.rei.android.ui.theme.ReiTheme
import java.util.Locale
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonPrimitive

internal data class SurfaceBoardColumn(val id: String, val title: String)

internal data class SurfaceBoardItem(
    val id: String,
    val title: String,
    val subtitle: String,
    val badge: String,
    val columnId: String,
)

internal const val DEFAULT_SURFACE_PAGE_LINES = 14
internal const val MAX_SURFACE_PAGE_LINES = 500
private val SurfaceBoardColumnWidth = 268.dp

private val sectionHeading = Regex("^(#{1,6})\\s+(.+?)\\s*$")
private val sectionHeadingStart = Regex("^(#{1,6})\\s+")

/** Resolves the catalog metric tone: only the four known tokens count, anything else is neutral. */
internal fun normalizeSurfaceTone(raw: String): String = raw.trim().let { tone ->
    when (tone) {
        "positive", "attention", "negative", "neutral" -> tone
        else -> "neutral"
    }
}

/** Joins an absolute JSON Pointer with a child path, keeping a single slash between them. */
internal fun surfaceChildPath(base: String, suffix: String): String {
    val head = base.trimEnd('/')
    val tail = suffix.trimStart('/')
    return if (head.isEmpty()) "/$tail" else "$head/$tail"
}

/**
 * Extracts the body of [section] (or the first [maxLines] lines when no section is given) from a Knowledge page,
 * ported from Web `PageEmbedView.tsx`: heading match is case-insensitive and substring-based, and the section ends at
 * the next heading of the same or higher level.
 */
internal fun extractPageSection(body: String, section: String?, maxLines: Int): String {
    val lines = body.replace("\r\n", "\n").split("\n")
    val limit = maxLines.coerceAtLeast(0)
    if (section.isNullOrBlank()) return lines.take(limit).joinToString("\n")
    val target = section.trim().lowercase(Locale.ROOT)
    var start = -1
    var headingLevel = 0
    for (i in lines.indices) {
        val match = sectionHeading.matchEntire(lines[i]) ?: continue
        val headingText = match.groupValues[2].trim().lowercase(Locale.ROOT)
        if (headingText == target || headingText.contains(target)) {
            start = i
            headingLevel = match.groupValues[1].length
            break
        }
    }
    if (start == -1) return lines.take(limit).joinToString("\n")
    val out = mutableListOf(lines[start])
    var i = start + 1
    while (i < lines.size && out.size < limit) {
        val match = sectionHeadingStart.find(lines[i])
        if (match != null && match.groupValues[1].length <= headingLevel) break
        out.add(lines[i])
        i++
    }
    return out.joinToString("\n")
}

/** Renders Markdown through [ReiMarkdown], routing file/page/space references to the host before the shell opener. */
@Composable
internal fun SurfaceMarkdown(api: ReiApi, host: SurfaceHost, text: String) {
    val current = LocalWorkspaceOpener.current
    val hasHostOpener = host.openFile != null || host.openPage != null || host.openSpace != null
    if (!hasHostOpener) {
        ReiMarkdown(text, api)
        return
    }
    val opener = object : WorkspaceOpener {
        override fun openFile(fileId: String, versionId: String?) {
            val target = host.openFile
            if (target != null) target(fileId, versionId) else current?.openFile(fileId, versionId)
        }

        override fun openPage(pageId: String, anchor: String?) {
            val target = host.openPage
            if (target != null) target(pageId, anchor) else current?.openPage(pageId, anchor)
        }

        override fun openSpace(spaceId: String) {
            val target = host.openSpace
            if (target != null) target(spaceId) else current?.openSpace(spaceId)
        }

        override fun newPage(parentId: String?) {
            current?.newPage(parentId)
        }
    }
    CompositionLocalProvider(LocalWorkspaceOpener provides opener) {
        ReiMarkdown(text, api)
    }
}

/** Engawa KPI tile: label, value, optional delta and tone, always paired with readable tone semantics. */
@Composable
internal fun SurfaceMetric(spec: SurfaceSpec.Metric) {
    val toneLabel = stringResource(when (spec.tone) {
        "positive" -> R.string.surface_metric_tone_positive
        "attention" -> R.string.surface_metric_tone_attention
        "negative" -> R.string.surface_metric_tone_negative
        else -> R.string.surface_metric_tone_neutral
    })
    val accent = when (spec.tone) {
        "positive" -> ReiTheme.colors.supportingTextStrong
        "attention" -> MaterialTheme.colorScheme.onTertiaryContainer
        "negative" -> MaterialTheme.colorScheme.error
        else -> MaterialTheme.colorScheme.onSurface
    }
    val deltaColor = when (spec.tone) {
        "positive" -> ReiTheme.colors.supportingTextStrong
        "attention" -> MaterialTheme.colorScheme.onTertiaryContainer
        "negative" -> MaterialTheme.colorScheme.error
        else -> MaterialTheme.colorScheme.onSurfaceVariant
    }
    Surface(
        Modifier.fillMaxWidth(),
        shape = ReiShapes.Inset,
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
    ) {
        Column(
            Modifier.fillMaxWidth()
                .semantics(mergeDescendants = true) { stateDescription = toneLabel }
                .padding(horizontal = 14.dp, vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            if (spec.label.isNotBlank()) {
                Text(
                    spec.label,
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            Text(spec.value, style = MaterialTheme.typography.headlineSmall, color = accent)
            if (spec.delta.isNotBlank() || spec.tone != "neutral") {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                    if (spec.delta.isNotBlank()) {
                        Text(spec.delta, style = MaterialTheme.typography.labelMedium, color = deltaColor)
                    }
                    if (spec.tone != "neutral") {
                        Text(toneLabel, style = MaterialTheme.typography.labelSmall, color = deltaColor)
                    }
                }
            }
        }
    }
}

/** Horizontally scrollable bounded columns of cards; direct column moves when bound to a data path in a live Space. */
@Composable
internal fun SurfaceBoard(spec: SurfaceSpec.Board, host: SurfaceHost, interactive: Boolean) {
    val scope = rememberCoroutineScope()
    val stale = stringResource(R.string.surface_stale_revision)
    val actionFailed = stringResource(R.string.surface_action_failed)
    val mutate = host.onMutate
    val itemsPath = spec.itemsPath
    val canMove = itemsPath != null && mutate != null && interactive && spec.columns.size > 1
    var movingIndex by remember { mutableStateOf<Int?>(null) }
    var failure by remember { mutableStateOf<Pair<Int, String>?>(null) }
    fun move(index: Int, targetId: String) {
        val doMutate = mutate ?: return
        val basePath = itemsPath ?: return
        if (!canMove || movingIndex != null) return
        val current = spec.items.getOrNull(index) ?: return
        if (current.columnId == targetId) return
        movingIndex = index
        failure = null
        scope.launch {
            try {
                doMutate(
                    SpaceDataOp(
                        SpaceDataOpKind.Set,
                        surfaceChildPath(basePath, "$index/columnId"),
                        JsonPrimitive(targetId),
                    ),
                )
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                failure = index to surfaceFailureMessage(error, stale, actionFailed)
            } finally {
                movingIndex = null
            }
        }
    }
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        if (spec.title.isNotBlank()) Text(spec.title, style = MaterialTheme.typography.titleSmall)
        Row(
            Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
            verticalAlignment = Alignment.Top,
        ) {
            for (column in spec.columns) {
                val cards = spec.items.withIndex().filter { it.value.columnId == column.id }
                val countLabel = stringResource(R.string.surface_board_count, cards.size, column.title)
                Surface(
                    Modifier.width(SurfaceBoardColumnWidth),
                    shape = ReiShapes.Inset,
                    color = MaterialTheme.colorScheme.surfaceContainerLow,
                    border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                ) {
                    Column(Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Row(
                            Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Text(
                                column.title,
                                Modifier.weight(1f).semantics { heading() },
                                style = MaterialTheme.typography.titleSmall,
                            )
                            Text(
                                cards.size.toString(),
                                style = MaterialTheme.typography.labelMedium,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                modifier = Modifier.semantics { contentDescription = countLabel },
                            )
                        }
                        if (cards.isEmpty()) {
                            Text(
                                stringResource(R.string.surface_board_empty),
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                        for ((index, item) in cards) {
                            key(index) {
                                SurfaceBoardCard(
                                    item = item,
                                    column = column,
                                    columns = spec.columns,
                                    canMove = canMove,
                                    moving = movingIndex == index,
                                    message = failure?.takeIf { it.first == index }?.second,
                                    onMove = { targetId -> move(index, targetId) },
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun SurfaceBoardCard(
    item: SurfaceBoardItem,
    column: SurfaceBoardColumn,
    columns: List<SurfaceBoardColumn>,
    canMove: Boolean,
    moving: Boolean,
    message: String?,
    onMove: (String) -> Unit,
) {
    val moveLabel = stringResource(R.string.surface_board_move, item.title)
    val currentLabel = stringResource(R.string.surface_board_in_column, column.title)
    val movingLabel = stringResource(R.string.surface_board_moving)
    Surface(
        Modifier.fillMaxWidth(),
        shape = ReiShapes.Inset,
        color = MaterialTheme.colorScheme.surface,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
    ) {
        Column(Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(
                Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.Top,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(item.title, Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium)
                if (item.badge.isNotBlank()) {
                    Surface(shape = ReiShapes.Pill, color = MaterialTheme.colorScheme.secondaryContainer) {
                        Text(
                            item.badge,
                            Modifier.padding(horizontal = 8.dp, vertical = 2.dp),
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSecondaryContainer,
                        )
                    }
                }
            }
            if (item.subtitle.isNotBlank()) {
                Text(
                    item.subtitle,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            if (canMove) {
                var menu by remember { mutableStateOf(false) }
                Box {
                    OutlinedButton(
                        onClick = { menu = true },
                        enabled = !moving,
                        modifier = Modifier.heightIn(min = 48.dp).semantics {
                            contentDescription = moveLabel
                            stateDescription = if (moving) movingLabel else currentLabel
                        },
                    ) {
                        if (moving) {
                            CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp)
                            Text(movingLabel, Modifier.padding(start = 8.dp))
                        } else {
                            Text(stringResource(R.string.surface_board_move_label))
                        }
                    }
                    DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                        for (target in columns) {
                            val targetLabel = stringResource(R.string.surface_board_move_to, target.title)
                            DropdownMenuItem(
                                text = { Text(target.title) },
                                onClick = {
                                    menu = false
                                    onMove(target.id)
                                },
                                enabled = target.id != item.columnId && !moving,
                                modifier = Modifier.heightIn(min = 48.dp).semantics { contentDescription = targetLabel },
                            )
                        }
                    }
                }
            }
            if (message != null) {
                Text(
                    message,
                    color = MaterialTheme.colorScheme.error,
                    style = MaterialTheme.typography.bodySmall,
                    modifier = Modifier.semantics { error(message) },
                )
            }
        }
    }
}

/** Read-only live embed of a Knowledge page or one heading section inside a quiet card. */
@Composable
internal fun SurfacePageEmbed(api: ReiApi, host: SurfaceHost, spec: SurfaceSpec.PageEmbed) {
    val opener = LocalWorkspaceOpener.current
    val loader by rememberUpdatedState(host.loadKnowledgePage)
    val canLoad = loader != null && spec.pageId.isNotBlank()
    var page by remember(spec.pageId) { mutableStateOf<KnowledgePageData?>(null) }
    var loading by remember(spec.pageId, canLoad) { mutableStateOf(canLoad) }
    var failed by remember(spec.pageId) { mutableStateOf(false) }
    LaunchedEffect(spec.pageId, canLoad) {
        page = null
        failed = false
        val fetch = loader
        if (fetch == null || spec.pageId.isBlank()) {
            loading = false
            return@LaunchedEffect
        }
        loading = true
        try {
            page = fetch.invoke(spec.pageId)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            page = null
            failed = true
        } finally {
            loading = false
        }
    }
    val pageTitle = page?.title?.takeIf { it.isNotBlank() } ?: spec.pageId
    val openLabel = stringResource(R.string.surface_page_open, pageTitle)
    Surface(
        Modifier.fillMaxWidth(),
        shape = ReiShapes.Inset,
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
    ) {
        Column(Modifier.fillMaxWidth().padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(
                Modifier.fillMaxWidth()
                    .heightIn(min = 48.dp)
                    .clickable(role = Role.Button, onClickLabel = openLabel) {
                        val open = host.openPage
                        if (open != null) open(spec.pageId, spec.section) else opener?.openPage(spec.pageId, spec.section)
                    }
                    .semantics { contentDescription = openLabel }
                    .padding(vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(
                    ReiIcons.Knowledge,
                    null,
                    Modifier.size(18.dp),
                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Column(Modifier.weight(1f)) {
                    Text(pageTitle, style = MaterialTheme.typography.titleSmall)
                    if (spec.section != null) {
                        Text(
                            "· ${spec.section}",
                            style = MaterialTheme.typography.labelMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
            }
            when {
                loading -> Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp)
                    Text(
                        stringResource(R.string.surface_page_loading),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                failed -> Text(
                    stringResource(R.string.surface_page_unavailable),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                page != null -> {
                    val snippet = remember(page, spec.section, spec.maxLines) {
                        extractPageSection(page?.body.orEmpty(), spec.section, spec.maxLines)
                    }
                    if (snippet.isNotBlank()) {
                        SurfaceMarkdown(api, host, snippet)
                    } else {
                        Text(
                            stringResource(R.string.surface_page_open_hint),
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
                else -> Text(
                    stringResource(R.string.surface_page_open_hint),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
    }
}
