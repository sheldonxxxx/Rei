package dev.rei.android.ui.components.chat

import android.graphics.BitmapFactory
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilledTonalIconButton
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.VerticalDivider
import androidx.compose.runtime.Composable
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import dev.rei.android.R
import dev.rei.android.data.ReiApi
import dev.rei.android.data.fetchFileBytes
import dev.rei.android.data.libraryDetail
import dev.rei.android.ui.components.markdown.loadPicture
import dev.rei.android.ui.components.markdown.loadMapTile
import dev.rei.android.ui.components.markdown.mapTileClient
import dev.rei.android.ui.icons.ReiIcons
import dev.rei.android.ui.theme.ReiShapes
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlin.math.PI
import kotlin.math.floor
import kotlin.math.ln
import kotlin.math.sin

internal data class SurfaceChecklistItem(val title: String, val status: String, val detail: String)
internal data class SurfaceGalleryImage(val url: String, val caption: String, val link: String?)
internal data class SurfacePreviewLink(val url: String, val title: String, val description: String, val site: String, val image: String?)
internal data class SurfaceTimelineItem(val date: String, val time: String, val title: String, val detail: String, val location: String)
internal data class SurfacePlace(val name: String, val lat: Double, val lon: Double, val note: String)

/** A Library reference in a surface, from `file:<fileId>` or `file:<fileId>@<versionId>`. */
internal data class SurfaceFileRef(val fileId: String, val versionId: String?)

private val surfaceFileUri = Regex("^file:([A-Za-z0-9_-]+)(?:@([A-Za-z0-9_-]+))?$")

/** Parses a Library `file:` URI; only safe id characters are accepted, matching Web `parseFileUri`. */
internal fun parseSurfaceFileUri(url: String): SurfaceFileRef? {
    val match = surfaceFileUri.matchEntire(url.trim()) ?: return null
    return SurfaceFileRef(match.groupValues[1], match.groupValues[2].ifEmpty { null })
}

/** Whether a surface image/link address can be shown: public `https://` or a Library `file:` URI. */
internal fun isSurfaceDisplayUrl(url: String?): Boolean =
    url != null && (url.startsWith("https://", ignoreCase = true) || parseSurfaceFileUri(url) != null)

/** Cap for authenticated Library thumbnails decoded into a surface image. */
internal const val SURFACE_FILE_BYTE_LIMIT = 8 * 1024 * 1024

/** Loads a surface image: Library files through authenticated thumbnails, `https://` through the public image policy. */
internal suspend fun loadSurfaceImage(api: ReiApi, url: String, maxDimension: Int): ImageBitmap? {
    val file = parseSurfaceFileUri(url)
    if (file != null) return loadSurfaceFileImage(api, file, maxDimension)
    if (!url.startsWith("https://", ignoreCase = true)) return null
    return loadPicture(api, url, maxDimension)
}

private suspend fun loadSurfaceFileImage(api: ReiApi, ref: SurfaceFileRef, maxDimension: Int): ImageBitmap? =
    try {
        withContext(Dispatchers.IO) {
            val versionId = ref.versionId ?: api.libraryDetail(ref.fileId).file.current.versionId
            val file = api.fetchFileBytes(ref.fileId, versionId, thumbnail = true)
            if (file.bytes.size > SURFACE_FILE_BYTE_LIMIT) return@withContext null
            decodeSurfaceBitmap(file.bytes, maxDimension)
        }
    } catch (failure: CancellationException) {
        throw failure
    } catch (_: Exception) {
        null
    }

private fun decodeSurfaceBitmap(bytes: ByteArray, maxDimension: Int): ImageBitmap? {
    val options = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options)
    if (options.outWidth <= 0 || options.outHeight <= 0) return null
    options.inJustDecodeBounds = false
    options.inSampleSize = 1
    val limit = maxDimension.coerceAtLeast(1)
    while (maxOf(options.outWidth, options.outHeight) / options.inSampleSize > limit) {
        options.inSampleSize *= 2
    }
    return BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options)?.asImageBitmap()
}

/** Width measured once at the top of the surface frame so nested weighted/stretched rows never subcompose. */
internal val LocalSurfaceViewportWidth = compositionLocalOf<Dp?> { null }

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun SurfaceLayout(spec: SurfaceSpec.Stack, invalidItem: Int?, validationAttempt: Int, render: @Composable (SurfaceSpec) -> Unit) {
    var page by remember { mutableIntStateOf(0) }
    val limit = if (spec.paged || spec.children.size > 30) 24 else spec.children.size.coerceAtLeast(1)
    val last = (spec.children.lastIndex.coerceAtLeast(0)) / limit
    LaunchedEffect(validationAttempt) {
        if (invalidItem != null) page = invalidItem / limit
    }
    val current = page.coerceAtMost(last)
    val from = current * limit
    val indices = from until minOf(spec.children.size, from + limit)
    val windowWidth = with(LocalDensity.current) { LocalWindowInfo.current.containerSize.width.toDp() }.coerceAtLeast(1.dp)
    val viewport = (LocalSurfaceViewportWidth.current ?: windowWidth).coerceAtLeast(1.dp)
    val horizontal = when (spec.justify) {
        "center" -> Arrangement.Center
        "end" -> Arrangement.End
        "spaceBetween" -> Arrangement.SpaceBetween
        "spaceAround" -> Arrangement.SpaceAround
        "spaceEvenly" -> Arrangement.SpaceEvenly
        else -> Arrangement.spacedBy(10.dp)
    }
    val vertical = when (spec.align) {
        "start" -> Alignment.Top
        "end" -> Alignment.Bottom
        else -> Alignment.CenterVertically
    }
    val cross = when (spec.align) {
        "center" -> Alignment.CenterHorizontally
        "end" -> Alignment.End
        else -> Alignment.Start
    }
    Box(Modifier.widthIn(max = windowWidth)) {
        when (spec.flow) {
            "scroll" -> Row(
                Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = horizontal, verticalAlignment = vertical,
            ) {
                indices.forEach { idx ->
                    key(idx) { Column(Modifier.widthIn(max = viewport)) { render(spec.children[idx]) } }
                }
            }
            "wrap" -> FlowRow(
                Modifier.fillMaxWidth(), horizontalArrangement = horizontal, verticalArrangement = Arrangement.spacedBy(8.dp),
                itemVerticalAlignment = vertical,
            ) {
                indices.forEach { idx ->
                    key(idx) {
                        val weight = spec.weights.getOrNull(idx)
                        val align = if (spec.align == "stretch") Modifier.fillMaxRowHeight() else Modifier
                        Box(if (weight == null) align.widthIn(max = viewport) else align.weight(weight)) {
                            render(spec.children[idx])
                        }
                    }
                }
            }
            else -> Column(
                Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(4.dp), horizontalAlignment = cross,
            ) {
                indices.forEach { idx ->
                    key(idx) {
                        Column(if (spec.align.isEmpty() || spec.align == "stretch") Modifier.fillMaxWidth() else Modifier.widthIn(max = viewport)) {
                            render(spec.children[idx])
                        }
                    }
                }
            }
        }
    }
    if (last > 0) SurfacePages(current, last) { page = it }
}

@Composable
internal fun SurfaceDivider(vertical: Boolean) {
    if (vertical) VerticalDivider(Modifier.height(24.dp)) else HorizontalDivider()
}

@Composable
internal fun SurfaceGlyph(name: String) {
    val glyph = when (name) {
        "check" -> ReiIcons.Check
        "x", "close" -> ReiIcons.Close
        "clock", "calendarToday", "event" -> ReiIcons.Clock
        "pin", "mapPin", "locationOn", "place" -> ReiIcons.MapPin
        "search" -> ReiIcons.Search
        "settings" -> ReiIcons.Settings
        "home" -> ReiIcons.Chat
        "mail", "send" -> ReiIcons.Send
        "add" -> ReiIcons.Plus
        "delete" -> ReiIcons.Trash
        "edit" -> ReiIcons.Edit
        "download" -> ReiIcons.Download
        "upload" -> ReiIcons.Upload
        "share" -> ReiIcons.External
        "lock", "lockOpen" -> ReiIcons.Lock
        "favorite" -> ReiIcons.Star
        "plane", "flight" -> ReiIcons.Flight
        "train" -> ReiIcons.Train
        "bus" -> ReiIcons.Bus
        "car" -> ReiIcons.Car
        "hotel" -> ReiIcons.Hotel
        "meal" -> ReiIcons.Meal
        "activity" -> ReiIcons.Activity
        "calendar" -> ReiIcons.Meeting
        "arrowBack" -> ReiIcons.Back
        "arrowForward" -> ReiIcons.Forward
        "refresh" -> ReiIcons.Reload
        "notifications" -> ReiIcons.Bell
        "info", "help" -> ReiIcons.Info
        "alert", "warning", "error" -> ReiIcons.Alert
        "image", "photo" -> ReiIcons.Image
        "external" -> ReiIcons.External
        "star" -> ReiIcons.Star
        "file" -> ReiIcons.File
        "globe" -> ReiIcons.Globe
        else -> return
    }
    Icon(glyph, null, Modifier.size(18.dp))
}

@Composable
private fun stepStatus(status: String): String = when (status) {
    "done" -> stringResource(R.string.surface_status_done)
    "pending" -> stringResource(R.string.surface_status_pending)
    "running" -> stringResource(R.string.surface_status_running)
    "failed" -> stringResource(R.string.surface_status_failed)
    "blocked" -> stringResource(R.string.surface_status_blocked)
    "skipped" -> stringResource(R.string.surface_status_skipped)
    else -> status
}

@Composable
internal fun SurfaceProgress(spec: SurfaceSpec.Meter) {
    val status = stepStatus(spec.status)
    val percent = spec.percent?.let { stringResource(R.string.surface_percent, it) }
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(spec.label, Modifier.weight(1f))
        if (status.isNotBlank() || percent != null) Text(listOfNotNull(percent, status.takeIf(String::isNotBlank)).joinToString(" · "),
            style = MaterialTheme.typography.labelMedium)
    }
    if (spec.bar) {
        val fraction = spec.percent?.div(100f) ?: 1f.takeIf { spec.status == "done" }
        if (fraction != null) LinearProgressIndicator({ fraction }, Modifier.fillMaxWidth())
        else LinearProgressIndicator(Modifier.fillMaxWidth())
    }
}

@Composable
internal fun SurfaceChecklist(items: List<SurfaceChecklistItem>) {
    SurfaceWindow(items) { item ->
        Row(Modifier.padding(vertical = 4.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            SurfaceGlyph(when (item.status) { "done" -> "check"; "failed", "blocked" -> "alert"; else -> "clock" })
            Column(Modifier.weight(1f)) {
                Text(item.title)
                if (item.detail.isNotBlank()) Text(item.detail, style = MaterialTheme.typography.bodySmall)
            }
            Text(stepStatus(item.status), style = MaterialTheme.typography.labelMedium)
        }
    }
}

@Composable
private fun <T> SurfaceWindow(items: List<T>, limit: Int = 16, render: @Composable (T) -> Unit) {
    var page by remember { mutableIntStateOf(0) }
    val last = items.lastIndex.coerceAtLeast(0) / limit
    val current = page.coerceAtMost(last)
    val start = current * limit
    for (i in start until minOf(start + limit, items.size)) {
        key(i) { render(items[i]) }
    }
    if (last > 0) SurfacePages(current, last) { page = it }
}

@Composable
internal fun SurfacePicture(api: ReiApi, spec: SurfaceSpec.Picture, host: SurfaceHost = SurfaceHost()) {
    var open by remember(spec.url) { mutableIntStateOf(-1) }
    val modifier = when (spec.variant) {
        "icon" -> Modifier.size(44.dp)
        "avatar" -> Modifier.size(56.dp).clip(androidx.compose.foundation.shape.CircleShape)
        "smallFeature" -> Modifier.widthIn(max = 192.dp).fillMaxWidth().height(116.dp)
        "largeFeature" -> Modifier.fillMaxWidth().height(250.dp)
        else -> Modifier.fillMaxWidth().height(164.dp)
    }
    SurfaceImage(api, spec.url, spec.description, modifier, if (spec.fit == "contain") ContentScale.Fit else ContentScale.Crop,
        open = { open = 0 })
    if (open == 0) {
        val link = spec.url.takeIf { parseSurfaceFileUri(it) != null }
        SurfaceGalleryViewer(api, listOf(SurfaceGalleryImage(spec.url, spec.description, link)), 0, host) { open = -1 }
    }
}

@Composable
private fun SurfaceImage(
    api: ReiApi, url: String, caption: String, modifier: Modifier, scale: ContentScale = ContentScale.Crop,
    maxDimension: Int = 800, open: (() -> Unit)? = null,
) {
    val result by produceState<Pair<Boolean, ImageBitmap?>>(false to null, api, url, maxDimension) {
        value = false to null
        value = true to loadSurfaceImage(api, url, maxDimension)
    }
    Box(
        modifier.clip(ReiShapes.Inset).background(MaterialTheme.colorScheme.surfaceContainerLow)
            .then(if (open == null) Modifier else Modifier.clickable(role = Role.Button,
                onClickLabel = stringResource(R.string.common_open_image), onClick = open)),
        contentAlignment = Alignment.Center,
    ) {
        val image = result.second
        when {
            image != null -> Image(image, caption.ifBlank { stringResource(R.string.common_image) }, Modifier.fillMaxSize(), contentScale = scale)
            !result.first -> CircularProgressIndicator(Modifier.size(22.dp), strokeWidth = 2.dp)
            else -> Icon(ReiIcons.Image, caption.ifBlank { stringResource(R.string.common_image_load_failed) })
        }
    }
}

@Composable
internal fun SurfaceGallery(api: ReiApi, images: List<SurfaceGalleryImage>, host: SurfaceHost = SurfaceHost()) {
    var open by remember { mutableIntStateOf(-1) }
    val chunks = remember(images) { images.withIndex().toList().chunked(2) }
    SurfaceWindow(chunks, limit = 6) { row ->
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            for ((i, image) in row) {
                Column(Modifier.weight(1f)) {
                    SurfaceImage(api, image.url, image.caption, Modifier.fillMaxWidth().height(112.dp), open = { open = i })
                    if (image.caption.isNotBlank()) Text(image.caption, style = MaterialTheme.typography.bodySmall)
                }
            }
        }
    }
    if (open in images.indices) SurfaceGalleryViewer(api, images, open, host) { open = -1 }
}

@Composable
private fun SurfaceGalleryViewer(api: ReiApi, images: List<SurfaceGalleryImage>, start: Int, host: SurfaceHost, dismiss: () -> Unit) {
    val pager = rememberPagerState(initialPage = start) { images.size }
    val scope = rememberCoroutineScope()
    Dialog(onDismissRequest = dismiss, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Surface(Modifier.fillMaxSize()) {
            Column(Modifier.padding(12.dp)) {
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Text(stringResource(R.string.surface_image_of, pager.currentPage + 1, images.size), Modifier.weight(1f))
                    TextButton(onClick = dismiss) { Text(stringResource(R.string.common_close)) }
                }
                HorizontalPager(pager, Modifier.weight(1f)) { index ->
                    val item = images[index]
                    Column(Modifier.fillMaxSize()) {
                        SurfaceImage(api, item.url, item.caption, Modifier.fillMaxWidth().weight(1f), ContentScale.Fit, maxDimension = 1800)
                        if (item.caption.isNotBlank()) Text(item.caption, Modifier.padding(8.dp))
                        item.link?.let { link ->
                            val label = if (parseSurfaceFileUri(link) != null) stringResource(R.string.surface_open_file) else stringResource(R.string.surface_open_image_link)
                            SurfaceLink(link, label, host)
                        }
                    }
                }
                if (images.size > 1) SurfacePages(pager.currentPage, images.lastIndex) { index ->
                    scope.launch { pager.animateScrollToPage(index) }
                }
            }
        }
    }
}

@Composable
internal fun SurfaceLinks(api: ReiApi, links: List<SurfacePreviewLink>, host: SurfaceHost = SurfaceHost()) {
    SurfaceWindow(links) { link ->
        Row(Modifier.fillMaxWidth().padding(vertical = 4.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            val preview = link.image
            if (isSurfaceDisplayUrl(preview)) {
                SurfaceImage(api, preview.orEmpty(), "", Modifier.size(52.dp), maxDimension = 200)
            }
            Column(Modifier.weight(1f)) {
                SurfaceLink(link.url, link.title, host)
                if (link.site.isNotBlank()) Text(link.site, style = MaterialTheme.typography.labelMedium)
                if (link.description.isNotBlank()) Text(link.description, style = MaterialTheme.typography.bodySmall)
            }
        }
    }
}

@Composable
internal fun SurfaceTimeline(items: List<SurfaceTimelineItem>) {
    val entries = remember(items) {
        items.mapIndexed { index, item -> item to (index == 0 || items[index - 1].date != item.date) }
    }
    SurfaceWindow(entries) { (item, startsDay) ->
        if (startsDay && item.date.isNotBlank()) Text(item.date, Modifier.padding(top = 6.dp).semantics { heading() },
            style = MaterialTheme.typography.labelLarge)
        Row(Modifier.fillMaxWidth().padding(vertical = 5.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            SurfaceGlyph("clock")
            Column {
                Text(listOf(item.time, item.title).filter(String::isNotBlank).joinToString(" · "))
                if (item.detail.isNotBlank()) Text(item.detail, style = MaterialTheme.typography.bodySmall)
                if (item.location.isNotBlank()) Text(item.location, style = MaterialTheme.typography.bodySmall)
            }
        }
    }
}

private data class MapPoint(val x: Double, val y: Double)
private fun project(place: SurfacePlace, zoom: Int): MapPoint {
    val world = 256.0 * (1 shl zoom)
    val s = sin(place.lat.coerceIn(-85.0511288, 85.0511288) * PI / 180)
    return MapPoint((place.lon + 180) / 360 * world, (.5 - ln((1 + s) / (1 - s)) / (4 * PI)) * world)
}

@Composable
internal fun SurfaceMap(places: List<SurfacePlace>) {
    if (places.isEmpty()) return
    val context = LocalContext.current
    val client = remember(context) { mapTileClient(context.applicationContext) }
    var selected by remember { mutableIntStateOf(-1) }
    val density = LocalDensity.current
    val fallbackWidth = LocalSurfaceViewportWidth.current ?: 320.dp
    var measuredWidthPx by remember { mutableIntStateOf(0) }
    val w = (if (measuredWidthPx > 0) with(density) { measuredWidthPx.toDp().value } else fallbackWidth.value).coerceAtLeast(1f)
    val h = 218f
    Box(
        Modifier
            .fillMaxWidth()
            .height(218.dp)
            .onSizeChanged { measuredWidthPx = it.width }
            .clip(ReiShapes.Inset)
            .background(MaterialTheme.colorScheme.surfaceContainerHigh)
            .clipToBounds(),
    ) {
        val zoom = remember(places, w, h) {
            if (places.all { it.lat == places.first().lat && it.lon == places.first().lon }) 14
            else (16 downTo 1).firstOrNull { z ->
                val points = places.map { project(it, z) }
                points.maxOf { it.x } - points.minOf { it.x } < w - 44 &&
                    points.maxOf { it.y } - points.minOf { it.y } < h - 44
            } ?: 0
        }
        val points = remember(places, zoom) { places.map { project(it, zoom) } }
        val x = (points.minOf { it.x } + points.maxOf { it.x } - w) / 2
        val y = (points.minOf { it.y } + points.maxOf { it.y } - h) / 2
        val count = 1 shl zoom
        val tiles = mutableListOf<Triple<ImageBitmap, Double, Double>>()
        for (ty in floor(y / 256).toInt()..floor((y + h) / 256).toInt()) {
            if (ty !in 0 until count) continue
            for (tx in floor(x / 256).toInt()..floor((x + w) / 256).toInt()) {
                val tile by produceState<ImageBitmap?>(null, client, Triple(zoom, tx, ty)) {
                    value = null
                    value = loadMapTile(client, zoom, Math.floorMod(tx, count), ty)
                }
                tile?.let { tiles.add(Triple(it, tx * 256 - x, ty * 256 - y)) }
            }
        }
        Canvas(Modifier.matchParentSize()) {
            for ((image, tileX, tileY) in tiles) {
                val left = tileX.dp.roundToPx()
                val top = tileY.dp.roundToPx()
                val right = (tileX + 256).dp.roundToPx()
                val bottom = (tileY + 256).dp.roundToPx()
                drawImage(image, dstOffset = IntOffset(left, top), dstSize = IntSize(right - left, bottom - top))
            }
        }
        // Keep the marker layer bounded. All places remain reachable through the list below.
        val markerIndices = (if (selected !in points.indices) points.indices.take(48) else (points.indices.take(47) + selected).distinct())
        for (i in markerIndices) {
            val point = points[i]
            val name = stringResource(R.string.surface_map_place, i + 1, places[i].name)
            FilledTonalIconButton(
                onClick = { selected = if (selected == i) -1 else i },
                modifier = Modifier.offset((point.x - x - 16).coerceIn(0.0, (w - 32).coerceAtLeast(0f).toDouble()).dp,
                    (point.y - y - 16).coerceIn(0.0, (h - 32).coerceAtLeast(0f).toDouble()).dp)
                    .size(36.dp).semantics { contentDescription = name; this.selected = selected == i },
            ) { Text((i + 1).toString(), style = MaterialTheme.typography.labelSmall) }
        }
        Box(Modifier.align(Alignment.BottomEnd).background(MaterialTheme.colorScheme.surface.copy(alpha = .90f))) {
            SurfaceLink("https://www.openstreetmap.org/copyright", stringResource(R.string.surface_map_attribution))
        }
    }
    if (selected in places.indices) Text(places[selected].name, style = MaterialTheme.typography.labelLarge)
    SurfaceWindow(places.withIndex().toList()) { (i, place) ->
        Column(Modifier.fillMaxWidth().padding(vertical = 4.dp)) {
            Text("${i + 1}. ${place.name}", Modifier.clickable { selected = if (selected == i) -1 else i })
            if (place.note.isNotBlank()) Text(place.note, style = MaterialTheme.typography.bodySmall)
            SurfaceLink("https://www.openstreetmap.org/?mlat=${place.lat}&mlon=${place.lon}#map=16/${place.lat}/${place.lon}",
                stringResource(R.string.surface_map_open))
        }
    }
}
