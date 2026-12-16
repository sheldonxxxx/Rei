package dev.rei.android.feature.spaces

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import dev.rei.android.R
import dev.rei.android.data.SpaceDetail
import dev.rei.android.ui.components.ReiSheet
import dev.rei.android.ui.components.StatusBanner
import dev.rei.android.ui.components.StatusKind
import dev.rei.android.ui.components.copyToClipboard
import dev.rei.android.ui.icons.ReiIcons
import dev.rei.android.ui.theme.ReiShapes
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement

private val SourceJson = Json { prettyPrint = true }

/**
 * Shown above a Canvas that references curated CDN libraries while `canvasAllowCdn` is still off. [onAllow] lets the
 * owner opt this Space in (the caller sends the PATCH); the hosts are listed verbatim so it is clear what will load.
 */
@Composable
fun CanvasCdnOptInBanner(hosts: List<String>, onAllow: () -> Unit, modifier: Modifier = Modifier) {
    if (hosts.isEmpty()) return
    Surface(
        modifier = modifier.fillMaxWidth(),
        shape = ReiShapes.Card,
        color = MaterialTheme.colorScheme.surfaceContainerHigh,
        contentColor = MaterialTheme.colorScheme.onSurface,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
    ) {
        Column(
            Modifier.padding(horizontal = 14.dp, vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.Top) {
                Icon(
                    ReiIcons.Globe,
                    contentDescription = null,
                    modifier = Modifier.padding(top = 2.dp).size(20.dp),
                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(
                        stringResource(R.string.spaces_canvas_cdn_referenced, hosts.joinToString(", ")),
                        style = MaterialTheme.typography.titleSmall,
                    )
                    Text(
                        stringResource(R.string.spaces_canvas_cdn_blocked),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
            FilledTonalButton(
                onClick = onAllow,
                modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
            ) {
                Text(stringResource(R.string.spaces_canvas_cdn_allow))
            }
        }
    }
}

/**
 * **Space options → Inspect source**: the raw `canvasHtml` (with a clipboard copy) and the pretty-printed
 * `dataModel` JSON, read-only.
 */
@Composable
fun SpaceSourceSheet(detail: SpaceDetail, onDismiss: () -> Unit) {
    val context = LocalContext.current
    val html = detail.canvasHtml.orEmpty()
    val htmlLabel = stringResource(R.string.spaces_canvas_source_html_label)
    val dataJson = remember(detail.dataModel) { SourceJson.encodeToString(JsonElement.serializer(), detail.dataModel) }
    var copied by remember(html) { mutableStateOf(false) }
    ReiSheet(onDismiss = onDismiss, title = stringResource(R.string.spaces_canvas_source_title)) {
        Column(
            Modifier.fillMaxWidth().padding(horizontal = 24.dp).verticalScroll(rememberScrollState()).padding(bottom = 16.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Text(
                stringResource(R.string.spaces_canvas_source_description),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            SourceHeading(htmlLabel)
            SourceCode(html.ifBlank { stringResource(R.string.spaces_canvas_source_html_empty) })
            SourceHeading(stringResource(R.string.spaces_canvas_source_data_label))
            SourceCode(dataJson)
            FlowRow(
                Modifier.fillMaxWidth().padding(top = 4.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                OutlinedButton(
                    onClick = {
                        copyToClipboard(context, htmlLabel, html)
                        copied = true
                    },
                    modifier = Modifier.heightIn(min = 48.dp),
                ) {
                    Icon(if (copied) ReiIcons.Check else ReiIcons.Copy, contentDescription = null, modifier = Modifier.size(18.dp))
                    Spacer(Modifier.width(6.dp))
                    Text(stringResource(if (copied) R.string.spaces_canvas_source_copied else R.string.spaces_canvas_source_copy_html))
                }
                Button(onClick = onDismiss, modifier = Modifier.heightIn(min = 48.dp)) {
                    Text(stringResource(R.string.common_close))
                }
            }
        }
    }
}

@Composable
private fun SourceHeading(text: String) {
    Text(
        text,
        Modifier.semantics { heading() },
        style = MaterialTheme.typography.titleSmall,
    )
}

@Composable
private fun SourceCode(code: String) {
    Surface(
        Modifier.fillMaxWidth(),
        shape = ReiShapes.Inset,
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
    ) {
        SelectionContainer {
            Text(
                code,
                Modifier.fillMaxWidth().padding(12.dp),
                fontFamily = FontFamily.Monospace,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurface,
            )
        }
    }
}

/** The Canvas's dismissible runtime error banner, with the Show/Hide text version toggle and Dismiss. */
@Composable
internal fun CanvasRuntimeErrorBanner(
    message: String,
    showTextVersion: Boolean,
    onToggleTextVersion: () -> Unit,
    onDismiss: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Surface(
        modifier = modifier.fillMaxWidth().semantics { liveRegion = LiveRegionMode.Assertive },
        shape = ReiShapes.Card,
        color = MaterialTheme.colorScheme.errorContainer,
        contentColor = MaterialTheme.colorScheme.onErrorContainer,
    ) {
        Column(
            Modifier.padding(start = 14.dp, end = 8.dp, top = 10.dp, bottom = 4.dp),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.Top) {
                Icon(ReiIcons.Alert, contentDescription = null, modifier = Modifier.padding(top = 2.dp).size(20.dp))
                Text(
                    stringResource(R.string.spaces_canvas_runtime_error, message),
                    Modifier.weight(1f),
                    style = MaterialTheme.typography.bodyMedium,
                )
            }
            FlowRow(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(0.dp, Alignment.End),
                verticalArrangement = Arrangement.spacedBy(0.dp),
            ) {
                TextButton(onClick = onToggleTextVersion, modifier = Modifier.heightIn(min = 48.dp)) {
                    Text(
                        stringResource(
                            if (showTextVersion) R.string.spaces_canvas_hide_text_version else R.string.spaces_canvas_show_text_version,
                        ),
                    )
                }
                TextButton(onClick = onDismiss, modifier = Modifier.heightIn(min = 48.dp)) {
                    Text(stringResource(R.string.spaces_canvas_dismiss))
                }
            }
        }
    }
}

/** The plain-text version of a Canvas: what it shows when the WebView cannot run, and the Show text version panel. */
@Composable
internal fun CanvasTextVersion(fallback: String, modifier: Modifier = Modifier) {
    Surface(
        modifier = modifier.fillMaxWidth(),
        shape = ReiShapes.Inset,
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
    ) {
        SelectionContainer {
            Text(
                fallback.ifBlank { stringResource(R.string.spaces_canvas_no_fallback) },
                Modifier.fillMaxWidth().padding(12.dp),
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurface,
            )
        }
    }
}

/** Error state for a Canvas that could not start (no WebView, fetch failure, or a crashed renderer): message, Retry, text version. */
@Composable
internal fun CanvasFallbackState(
    message: String,
    fallback: String,
    onRetry: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        StatusBanner(message, kind = StatusKind.Error)
        Button(onClick = onRetry, modifier = Modifier.heightIn(min = 48.dp)) {
            Icon(ReiIcons.Reload, contentDescription = null, modifier = Modifier.size(18.dp))
            Spacer(Modifier.width(6.dp))
            Text(stringResource(R.string.common_try_again))
        }
        CanvasTextVersion(fallback)
    }
}

/** A quiet placeholder while the Canvas frame is fetched. */
@Composable
internal fun CanvasLoadingState(modifier: Modifier = Modifier) {
    Column(
        modifier.fillMaxWidth().heightIn(min = 220.dp).semantics { liveRegion = LiveRegionMode.Polite },
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
    ) {
        CircularProgressIndicator(Modifier.size(28.dp), strokeWidth = 3.dp)
        Spacer(Modifier.height(10.dp))
        Text(
            stringResource(R.string.spaces_canvas_loading),
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}
