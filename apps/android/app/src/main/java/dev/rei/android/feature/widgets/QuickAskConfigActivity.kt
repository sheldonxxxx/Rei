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
import androidx.compose.material3.RadioButton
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
import dev.rei.android.data.ChatAgent
import dev.rei.android.ui.components.AgentAvatar
import dev.rei.android.ui.theme.ReiShapes
import dev.rei.android.ui.theme.ReiTheme
import dev.rei.android.ui.theme.ThemePreference
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** Reconfigurable settings screen for [QuickAskWidget] (choose default agent or a specific agent). */
class QuickAskConfigActivity : ComponentActivity() {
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
        val current = WidgetStore.loadQuickAskConfig(this, appWidgetId)

        setContent {
            val theme by container.themePreferenceStore.preference.collectAsStateWithLifecycle(ThemePreference.System)
            val scope = rememberCoroutineScope()
            var agents by remember { mutableStateOf<List<ChatAgent>>(emptyList()) }
            LaunchedEffect(Unit) {
                agents = withContext(Dispatchers.IO) { container.offlineStore.cachedAgents().first }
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
                            Text(stringResource(R.string.widget_config_quick_ask_title), style = MaterialTheme.typography.titleLarge)
                            TextButton(onClick = { finish() }) { Text(stringResource(R.string.common_cancel)) }
                        }
                        Text(
                            stringResource(R.string.widget_config_quick_ask_hint),
                            style = MaterialTheme.typography.bodyMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                        fun pick(agentId: String?) {
                            WidgetStore.saveQuickAskConfig(this@QuickAskConfigActivity, appWidgetId, QuickAskConfig(agentId))
                            scope.launch {
                                val appContext = applicationContext
                                WidgetUpdater.bumpRevision()
                                runCatching {
                                    val glanceId = GlanceAppWidgetManager(appContext).getGlanceIdBy(appWidgetId)
                                    QuickAskWidget().update(appContext, glanceId)
                                }
                                WidgetUpdater.schedulePeriodicRefresh(appContext)
                                WidgetUpdater.schedulePostConfigRefresh(appContext, appWidgetId) { ctx, gid ->
                                    QuickAskWidget().update(ctx, gid)
                                }
                                setResult(
                                    RESULT_OK,
                                    Intent().putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, appWidgetId),
                                )
                                finish()
                            }
                        }

                        LazyColumn(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            item {
                                Surface(
                                    modifier = Modifier.fillMaxWidth().clickable { pick(null) },
                                    shape = ReiShapes.Card,
                                    color = ReiTheme.colors.card,
                                    border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                                ) {
                                    Row(Modifier.padding(14.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                                        RadioButton(selected = current.agentId == null, onClick = null)
                                        Text(stringResource(R.string.widget_config_default_agent), style = MaterialTheme.typography.bodyLarge)
                                    }
                                }
                            }
                            items(agents, key = { it.id }) { agent ->
                                Surface(
                                    modifier = Modifier.fillMaxWidth().clickable { pick(agent.id) },
                                    shape = ReiShapes.Card,
                                    color = ReiTheme.colors.card,
                                    border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                                ) {
                                    Row(Modifier.padding(14.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                                        RadioButton(selected = current.agentId == agent.id, onClick = null)
                                        AgentAvatar(agent.avatar, size = 32.dp)
                                        Text(agent.name, style = MaterialTheme.typography.bodyLarge)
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
