package dev.rei.android.feature.spaces

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.calculateCentroid
import androidx.compose.foundation.gestures.calculatePan
import androidx.compose.foundation.gestures.calculateZoom
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.heightIn
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import dev.rei.android.R
import dev.rei.android.ui.components.ReiIconButton
import dev.rei.android.ui.icons.ReiIcons
import dev.rei.android.ui.theme.ReiShapes
import dev.rei.android.ui.theme.tabular
import kotlin.math.roundToInt

const val SpaceMinZoom = 1f
const val SpaceMaxZoom = 4f
const val SpaceCanvasMaxZoom = 5f
const val SpaceZoomStep = 1.25f

data class SpaceZoomTransform(
    val scale: Float = SpaceMinZoom,
    val offsetX: Float = 0f,
    val offsetY: Float = 0f,
) {
    val isZoomed: Boolean get() = scale > 1.01f
    val percent: Int get() = (scale * 100f).roundToInt()
}

internal fun clampZoomOffset(
    scale: Float,
    offsetX: Float,
    offsetY: Float,
    viewportWidth: Float,
    viewportHeight: Float,
): Pair<Float, Float> {
    if (!scale.isFinite() || scale <= SpaceMinZoom || viewportWidth <= 0f || viewportHeight <= 0f) {
        return 0f to 0f
    }
    val maxX = (viewportWidth * (scale - 1f)) / 2f
    val maxY = (viewportHeight * (scale - 1f)) / 2f
    val safeX = if (offsetX.isFinite()) offsetX else 0f
    val safeY = if (offsetY.isFinite()) offsetY else 0f
    return safeX.coerceIn(-maxX, maxX) to safeY.coerceIn(-maxY, maxY)
}

internal fun applyPinchZoom(
    current: SpaceZoomTransform,
    zoomChange: Float,
    panX: Float,
    panY: Float,
    centroidX: Float,
    centroidY: Float,
    viewportWidth: Float,
    viewportHeight: Float,
    maxScale: Float = SpaceMaxZoom,
): SpaceZoomTransform {
    if (!zoomChange.isFinite() || zoomChange <= 0f) return current
    val nextScale = (current.scale * zoomChange).coerceIn(SpaceMinZoom, maxScale)
    if (nextScale <= 1.01f && zoomChange <= 1f) return SpaceZoomTransform()
    val scaleRatio = nextScale / current.scale
    val focusX = if (viewportWidth > 0f && centroidX.isFinite()) centroidX - viewportWidth / 2f else 0f
    val focusY = if (viewportHeight > 0f && centroidY.isFinite()) centroidY - viewportHeight / 2f else 0f
    val rawX = (current.offsetX - focusX) * scaleRatio + focusX + (if (panX.isFinite()) panX else 0f)
    val rawY = (current.offsetY - focusY) * scaleRatio + focusY + (if (panY.isFinite()) panY else 0f)
    val (clampedX, clampedY) = clampZoomOffset(nextScale, rawX, rawY, viewportWidth, viewportHeight)
    return SpaceZoomTransform(nextScale, clampedX, clampedY)
}

internal fun applyPan(
    current: SpaceZoomTransform,
    panX: Float,
    panY: Float,
    viewportWidth: Float,
    viewportHeight: Float,
): SpaceZoomTransform {
    if (!current.isZoomed) return current
    val dx = if (panX.isFinite()) panX else 0f
    val dy = if (panY.isFinite()) panY else 0f
    val (clampedX, clampedY) = clampZoomOffset(
        current.scale,
        current.offsetX + dx,
        current.offsetY + dy,
        viewportWidth,
        viewportHeight,
    )
    return current.copy(offsetX = clampedX, offsetY = clampedY)
}

internal fun stepZoom(
    current: SpaceZoomTransform,
    zoomIn: Boolean,
    viewportWidth: Float,
    viewportHeight: Float,
    maxScale: Float = SpaceMaxZoom,
): SpaceZoomTransform {
    val raw = if (zoomIn) current.scale * SpaceZoomStep else current.scale / SpaceZoomStep
    if (!zoomIn && raw <= 1.04f) return SpaceZoomTransform()
    val nextScale = raw.coerceIn(SpaceMinZoom, maxScale)
    val ratio = if (current.scale > 0f) nextScale / current.scale else 1f
    val (clampedX, clampedY) = clampZoomOffset(
        nextScale,
        current.offsetX * ratio,
        current.offsetY * ratio,
        viewportWidth,
        viewportHeight,
    )
    return SpaceZoomTransform(nextScale, clampedX, clampedY)
}

/**
 * Wraps Space content with pinch-to-zoom (anchored at the pinch centroid) and single-finger pan while zoomed.
 * Single-finger touches at 100% pass straight through untouched so vertical and horizontal scroll containers work
 * identically, and small taps below `touchSlop` never get swallowed while zoomed in.
 */
@Composable
fun ZoomableSpaceViewport(
    transform: SpaceZoomTransform,
    onTransformChange: (SpaceZoomTransform) -> Unit,
    onViewportSizeChange: (IntSize) -> Unit = {},
    resetKey: Any = Unit,
    modifier: Modifier = Modifier,
    content: @Composable BoxScope.() -> Unit,
) {
    var viewportSize by remember { mutableStateOf(IntSize.Zero) }
    val latestTransform by rememberUpdatedState(transform)
    val latestOnChange by rememberUpdatedState(onTransformChange)

    Box(
        modifier
            .clipToBounds()
            .onSizeChanged {
                viewportSize = it
                onViewportSizeChange(it)
            }
            .pointerInput(resetKey) {
                val touchSlop = viewConfiguration.touchSlop
                awaitEachGesture {
                    awaitFirstDown(requireUnconsumed = false)
                    var dragging = false
                    var accumulatedPan = Offset.Zero
                    do {
                        val event = awaitPointerEvent(PointerEventPass.Initial)
                        val pressedCount = event.changes.count { it.pressed }
                        val current = latestTransform
                        val width = viewportSize.width.toFloat()
                        val height = viewportSize.height.toFloat()
                        if (pressedCount >= 2) {
                            val zoom = event.calculateZoom()
                            val pan = event.calculatePan()
                            val centroid = event.calculateCentroid(useCurrent = true)
                            if (zoom != 1f || pan != Offset.Zero) {
                                latestOnChange(
                                    applyPinchZoom(
                                        current = current,
                                        zoomChange = zoom,
                                        panX = pan.x,
                                        panY = pan.y,
                                        centroidX = centroid.x,
                                        centroidY = centroid.y,
                                        viewportWidth = width,
                                        viewportHeight = height,
                                    ),
                                )
                                event.changes.forEach { if (it.position != it.previousPosition) it.consume() }
                                dragging = true
                            }
                        } else if (pressedCount == 1 && current.isZoomed) {
                            val pan = event.calculatePan()
                            if (dragging) {
                                if (pan != Offset.Zero) {
                                    latestOnChange(applyPan(current, pan.x, pan.y, width, height))
                                }
                                event.changes.forEach { if (it.position != it.previousPosition) it.consume() }
                            } else {
                                accumulatedPan += pan
                                if (accumulatedPan.getDistance() > touchSlop) {
                                    dragging = true
                                    latestOnChange(applyPan(current, accumulatedPan.x, accumulatedPan.y, width, height))
                                    event.changes.forEach { if (it.position != it.previousPosition) it.consume() }
                                }
                            }
                        }
                    } while (event.changes.any { it.pressed })
                }
            },
    ) {
        Box(
            Modifier
                .fillMaxSize()
                .graphicsLayer(
                    scaleX = transform.scale,
                    scaleY = transform.scale,
                    translationX = transform.offsetX,
                    translationY = transform.offsetY,
                ),
            content = content,
        )
    }
}

/** Floating pill for stepping or resetting Space zoom in one-handed and TalkBack flows. */
@Composable
fun SpaceZoomControls(
    scale: Float,
    maxScale: Float,
    onZoomIn: () -> Unit,
    onZoomOut: () -> Unit,
    onReset: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val safeScale = if (scale.isFinite()) scale else SpaceMinZoom
    val percent = (safeScale * 100f).roundToInt().coerceAtLeast(100)
    val zoomed = safeScale > 1.01f
    val canZoomIn = safeScale < maxScale - 0.01f
    val resetDesc = stringResource(R.string.space_zoom_reset, percent)

    Surface(
        modifier = modifier.testTag("space-zoom-controls"),
        shape = ReiShapes.Pill,
        color = MaterialTheme.colorScheme.surfaceContainerHigh,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
        shadowElevation = 2.dp,
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            if (zoomed) {
                ReiIconButton(
                    ReiIcons.Minus,
                    stringResource(R.string.space_zoom_out),
                    onZoomOut,
                    enabled = true,
                )
                TextButton(
                    onClick = onReset,
                    modifier = Modifier
                        .heightIn(min = 48.dp)
                        .semantics { contentDescription = resetDesc },
                    contentPadding = PaddingValues(horizontal = 10.dp),
                ) {
                    Text(
                        stringResource(R.string.space_zoom_percent, percent),
                        style = MaterialTheme.typography.labelLarge.tabular(),
                    )
                }
            }
            ReiIconButton(
                ReiIcons.Plus,
                stringResource(R.string.space_zoom_in),
                onZoomIn,
                enabled = canZoomIn,
            )
        }
    }
}
