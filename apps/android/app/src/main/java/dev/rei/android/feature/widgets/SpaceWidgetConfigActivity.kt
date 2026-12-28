package dev.rei.android.feature.widgets

import android.appwidget.AppWidgetManager
import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.glance.appwidget.GlanceAppWidgetManager
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import dev.rei.android.R
import dev.rei.android.ReiApplication
import dev.rei.android.data.SpaceSummary
import dev.rei.android.data.SpaceViewKind
import dev.rei.android.data.space
import dev.rei.android.data.spaces
import dev.rei.android.data.suspendRunCatching
import dev.rei.android.ui.theme.ReiShapes
import dev.rei.android.ui.theme.ReiTheme
import dev.rei.android.ui.theme.ThemePreference
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

/** Configuration screen for [PinnedSpaceWidget]. */
class SpaceWidgetConfigActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        val appWidgetId = intent?.getIntExtra(
            AppWidgetManager.EXTRA_APPWIDGET_ID,
            AppWidgetManager.INVALID_APPWIDGET_ID,
        ) ?: AppWidgetManager.INVALID_APPWIDGET_ID
        setResult(RESULT_CANCELED)
        if (appWidgetId == AppWidgetManager.INVALID_APPWIDGET_ID) {
            finish()
            return
        }

        val container = (application as ReiApplication).container
        val current = WidgetStore.loadSpaceConfig(this, appWidgetId)

        setContent {
            val theme by container.themePreferenceStore.preference.collectAsStateWithLifecycle(ThemePreference.System)
            val scope = rememberCoroutineScope()
            var spaces by remember { mutableStateOf<List<SpaceSummary>>(emptyList()) }
            var loading by remember { mutableStateOf(true) }
            var savingSpaceId by remember { mutableStateOf<String?>(null) }

            LaunchedEffect(Unit) {
                spaces = withContext(Dispatchers.IO) {
                    container.offlineStore.cachedSpaces(status = "active")
                        .sortedWith(compareByDescending<SpaceSummary> { it.pinned }.thenBy { it.title.lowercase() })
                }
                loading = false
                val api = resolveWidgetApi(container)
                if (api != null) {
                    WidgetStore.setSignedIn(this@SpaceWidgetConfigActivity, true)
                    val fresh = withContext(Dispatchers.IO) {
                        suspendRunCatching { api.spaces(status = "active").spaces }.getOrNull()
                    }
                    if (fresh != null) {
                        withContext(Dispatchers.IO) { container.offlineStore.cacheSpaces("active", fresh) }
                        spaces = fresh.sortedWith(compareByDescending<SpaceSummary> { it.pinned }.thenBy { it.title.lowercase() })
                    }
                }
            }

            ReiTheme(theme) {
                Scaffold(
                    modifier = Modifier.fillMaxSize().safeDrawingPadding(),
                    containerColor = MaterialTheme.colorScheme.background,
                ) { padding ->
                    Column(
                        Modifier.fillMaxSize().padding(padding).padding(horizontal = 20.dp, vertical = 16.dp),
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
                            Text(stringResource(R.string.widget_config_space_title), style = MaterialTheme.typography.titleLarge)
                            TextButton(
                                onClick = { finish() },
                                enabled = savingSpaceId == null,
                            ) { Text(stringResource(R.string.common_cancel)) }
                        }
                        if (!loading && spaces.isEmpty()) {
                            Text(
                                stringResource(R.string.widget_config_space_empty),
                                style = MaterialTheme.typography.bodyMedium,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        } else {
                            LazyColumn(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                items(spaces, key = { it.id }) { space ->
                                    val selected = current?.spaceId == space.id
                                    val isSaving = savingSpaceId == space.id
                                    Surface(
                                        modifier = Modifier.fillMaxWidth().clickable(enabled = savingSpaceId == null) {
                                            savingSpaceId = space.id
                                            scope.launch {
                                                val appContext = applicationContext
                                                withContext(Dispatchers.IO) {
                                                    runCatching { container.offlineStore.upsertCachedSpace(space) }
                                                }
                                                WidgetStore.saveSpaceConfig(
                                                    appContext,
                                                    appWidgetId,
                                                    SpaceWidgetConfig(space.id),
                                                )
                                                val api = resolveWidgetApi(container)
                                                var effectiveDetail = withContext(Dispatchers.IO) {
                                                    container.offlineStore.cachedSpaceDetail(space.id)
                                                }
                                                if (api != null) {
                                                    WidgetStore.setSignedIn(appContext, true)
                                                    if (effectiveDetail == null || effectiveDetail.space.revision < space.revision) {
                                                        val fetched = withContext(Dispatchers.IO) {
                                                            withTimeoutOrNull(4_000L) {
                                                                suspendRunCatching { api.space(space.id) }.getOrNull()
                                                            }?.also { container.offlineStore.cacheSpaceDetail(it) }
                                                        }
                                                        if (fetched != null) effectiveDetail = fetched
                                                    }
                                                }
                                                val canvasDetail = effectiveDetail
                                                if (canvasDetail != null &&
                                                    canvasDetail.space.viewKind == SpaceViewKind.Canvas &&
                                                    !canvasDetail.canvasHtml.isNullOrBlank()
                                                ) {
                                                    val viewport = resolveWidgetCanvasViewport(appContext, appWidgetId)
                                                    withTimeoutOrNull(4_500L) {
                                                        CanvasWidgetSnapshotter.renderAndCache(
                                                            appContext,
                                                            canvasDetail,
                                                            viewport,
                                                            renderBothThemes = false,
                                                        )
                                                    }
                                                    CanvasWidgetSnapshotter.ensureRenderedAsync(appContext, canvasDetail, viewport)
                                                }
                                                WidgetUpdater.bumpRevision()
                                                runCatching {
                                                    val glanceId = GlanceAppWidgetManager(appContext).getGlanceIdBy(appWidgetId)
                                                    PinnedSpaceWidget().update(appContext, glanceId)
                                                }
                                                WidgetUpdater.schedulePeriodicRefresh(appContext)
                                                WidgetUpdater.enqueueImmediateRefresh(appContext)
                                                WidgetUpdater.schedulePostConfigRefresh(appContext, appWidgetId) { ctx, gid ->
                                                    PinnedSpaceWidget().update(ctx, gid)
                                                }
                                                setResult(
                                                    RESULT_OK,
                                                    Intent().putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, appWidgetId),
                                                )
                                                finish()
                                            }
                                        },
                                        shape = ReiShapes.Card,
                                        color = if (selected) MaterialTheme.colorScheme.secondaryContainer else ReiTheme.colors.card,
                                        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                                    ) {
                                        Row(
                                            Modifier.padding(14.dp),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                                        ) {
                                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                                Text(space.title, style = MaterialTheme.typography.bodyLarge)
                                                if (space.description.isNotBlank()) {
                                                    Text(
                                                        space.description,
                                                        style = MaterialTheme.typography.bodySmall,
                                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                                        maxLines = 1,
                                                    )
                                                }
                                            }
                                            if (isSaving) {
                                                CircularProgressIndicator(
                                                    modifier = Modifier.size(16.dp),
                                                    strokeWidth = 2.dp,
                                                )
                                            } else {
                                                Text(
                                                    if (space.viewKind == SpaceViewKind.A2ui) "A2UI" else "Canvas",
                                                    style = MaterialTheme.typography.labelSmall,
                                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                                )
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}
