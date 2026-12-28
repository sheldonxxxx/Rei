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
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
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
import dev.rei.android.data.knowledgePage
import dev.rei.android.data.offline.CachedKnowledgeNode
import dev.rei.android.data.suspendRunCatching
import dev.rei.android.ui.theme.ReiShapes
import dev.rei.android.ui.theme.ReiTheme
import dev.rei.android.ui.theme.ThemePreference
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** Configuration screen for [PinnedKnowledgeWidget]. Pins Knowledge Inbox at the top followed by pinned and cached pages. */
class KnowledgeWidgetConfigActivity : ComponentActivity() {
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
        val current = WidgetStore.loadKnowledgeConfig(this, appWidgetId)

        setContent {
            val theme by container.themePreferenceStore.preference.collectAsStateWithLifecycle(ThemePreference.System)
            val scope = rememberCoroutineScope()
            var query by remember { mutableStateOf("") }
            var nodes by remember { mutableStateOf<List<CachedKnowledgeNode>>(emptyList()) }
            var inboxNode by remember { mutableStateOf<CachedKnowledgeNode?>(null) }

            LaunchedEffect(Unit) {
                val tree = withContext(Dispatchers.IO) { container.offlineStore.knowledgeTree() }
                inboxNode = tree.firstOrNull { it.inbox }
                nodes = tree.filterNot { it.inbox }
            }

            val filtered = remember(nodes, query) {
                val q = query.trim()
                if (q.isEmpty()) nodes else nodes.filter { it.title.contains(q, ignoreCase = true) }
            }

            fun pick(targetId: String, realPageId: String?) {
                WidgetStore.saveKnowledgeConfig(
                    this@KnowledgeWidgetConfigActivity,
                    appWidgetId,
                    KnowledgeWidgetConfig(targetId),
                )
                scope.launch {
                    val appContext = applicationContext
                    val api = resolveWidgetApi(container)
                    if (api != null) {
                        WidgetStore.setSignedIn(appContext, true)
                        if (realPageId != null) {
                            withContext(Dispatchers.IO) {
                                if (container.offlineStore.knowledgeBody(realPageId) == null) {
                                    suspendRunCatching { api.knowledgePage(realPageId) }
                                        .getOrNull()
                                        ?.let { container.offlineStore.cacheKnowledgePage(it) }
                                }
                            }
                        }
                    }
                    WidgetUpdater.bumpRevision()
                    runCatching {
                        val glanceId = GlanceAppWidgetManager(appContext).getGlanceIdBy(appWidgetId)
                        PinnedKnowledgeWidget().update(appContext, glanceId)
                    }
                    WidgetUpdater.schedulePeriodicRefresh(appContext)
                    WidgetUpdater.enqueueImmediateRefresh(appContext)
                    WidgetUpdater.schedulePostConfigRefresh(appContext, appWidgetId) { ctx, gid ->
                        PinnedKnowledgeWidget().update(ctx, gid)
                    }
                    setResult(
                        RESULT_OK,
                        Intent().putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, appWidgetId),
                    )
                    finish()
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
                            Text(stringResource(R.string.widget_config_knowledge_title), style = MaterialTheme.typography.titleLarge)
                            TextButton(onClick = { finish() }) { Text(stringResource(R.string.common_cancel)) }
                        }
                        OutlinedTextField(
                            value = query,
                            onValueChange = { query = it },
                            modifier = Modifier.fillMaxWidth(),
                            placeholder = { Text(stringResource(R.string.widget_config_knowledge_search)) },
                            singleLine = true,
                        )
                        LazyColumn(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            if (query.isBlank()) {
                                item {
                                    val selected = current?.pageId == KNOWLEDGE_INBOX_SENTINEL ||
                                        (inboxNode != null && current?.pageId == inboxNode?.id)
                                    Surface(
                                        modifier = Modifier.fillMaxWidth().clickable {
                                            pick(KNOWLEDGE_INBOX_SENTINEL, inboxNode?.id)
                                        },
                                        shape = ReiShapes.Card,
                                        color = if (selected) MaterialTheme.colorScheme.secondaryContainer else ReiTheme.colors.card,
                                        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                                    ) {
                                        Row(
                                            Modifier.padding(14.dp),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.SpaceBetween,
                                        ) {
                                            Text(
                                                inboxNode?.title?.takeIf { it.isNotBlank() }
                                                    ?: stringResource(R.string.share_knowledge_inbox),
                                                style = MaterialTheme.typography.bodyLarge,
                                            )
                                            Text(
                                                stringResource(R.string.widget_config_inbox_badge),
                                                style = MaterialTheme.typography.labelSmall,
                                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                            )
                                        }
                                    }
                                }
                            }
                            items(filtered, key = { it.id }) { node ->
                                val selected = current?.pageId == node.id
                                Surface(
                                    modifier = Modifier.fillMaxWidth().clickable { pick(node.id, node.id) },
                                    shape = ReiShapes.Card,
                                    color = if (selected) MaterialTheme.colorScheme.secondaryContainer else ReiTheme.colors.card,
                                    border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                                ) {
                                    Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                        Text(node.title, style = MaterialTheme.typography.bodyLarge)
                                        if (node.description.isNotBlank()) {
                                            Text(
                                                node.description,
                                                style = MaterialTheme.typography.bodySmall,
                                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                                maxLines = 1,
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
