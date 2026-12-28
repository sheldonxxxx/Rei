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
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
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
import dev.rei.android.ui.theme.ReiShapes
import dev.rei.android.ui.theme.ReiTheme
import dev.rei.android.ui.theme.ThemePreference
import kotlinx.coroutines.launch

/** Reconfigurable settings screen for [AgentsChatsWidget]. Message previews default to OFF for privacy. */
class AgentsChatsConfigActivity : ComponentActivity() {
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
        val current = WidgetStore.loadAgentsChatsConfig(this, appWidgetId)

        setContent {
            val theme by container.themePreferenceStore.preference.collectAsStateWithLifecycle(ThemePreference.System)
            val scope = rememberCoroutineScope()
            var mode by remember { mutableStateOf(current.mode) }
            var showPreviews by remember { mutableStateOf(current.showPreviews) }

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
                            Text(stringResource(R.string.widget_config_agents_chats_title), style = MaterialTheme.typography.titleLarge)
                            TextButton(onClick = { finish() }) { Text(stringResource(R.string.common_cancel)) }
                        }

                        val options = listOf(
                            AgentsChatsMode.Both to R.string.widget_config_mode_both,
                            AgentsChatsMode.AgentsOnly to R.string.widget_config_mode_agents,
                            AgentsChatsMode.ChatsOnly to R.string.widget_config_mode_chats,
                        )
                        options.forEach { (value, labelRes) ->
                            Surface(
                                modifier = Modifier.fillMaxWidth().clickable { mode = value },
                                shape = ReiShapes.Card,
                                color = ReiTheme.colors.card,
                                border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                            ) {
                                Row(Modifier.padding(14.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                                    RadioButton(selected = mode == value, onClick = null)
                                    Text(stringResource(labelRes), style = MaterialTheme.typography.bodyLarge)
                                }
                            }
                        }

                        Surface(
                            modifier = Modifier.fillMaxWidth(),
                            shape = ReiShapes.Card,
                            color = ReiTheme.colors.card,
                            border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                        ) {
                            Row(
                                Modifier.padding(14.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.SpaceBetween,
                            ) {
                                Column(Modifier.weight(1f)) {
                                    Text(stringResource(R.string.widget_config_show_previews), style = MaterialTheme.typography.bodyLarge)
                                    Text(
                                        stringResource(R.string.widget_config_show_previews_hint),
                                        style = MaterialTheme.typography.bodySmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                }
                                Switch(checked = showPreviews, onCheckedChange = { showPreviews = it })
                            }
                        }

                        Button(
                            onClick = {
                                WidgetStore.saveAgentsChatsConfig(
                                    this@AgentsChatsConfigActivity,
                                    appWidgetId,
                                    AgentsChatsWidgetConfig(mode = mode, showPreviews = showPreviews),
                                )
                                scope.launch {
                                    val appContext = applicationContext
                                    WidgetUpdater.bumpRevision()
                                    runCatching {
                                        val glanceId = GlanceAppWidgetManager(appContext).getGlanceIdBy(appWidgetId)
                                        AgentsChatsWidget().update(appContext, glanceId)
                                    }
                                    WidgetUpdater.schedulePeriodicRefresh(appContext)
                                    WidgetUpdater.schedulePostConfigRefresh(appContext, appWidgetId) { ctx, gid ->
                                        AgentsChatsWidget().update(ctx, gid)
                                    }
                                    setResult(
                                        RESULT_OK,
                                        Intent().putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, appWidgetId),
                                    )
                                    finish()
                                }
                            },
                            modifier = Modifier.fillMaxWidth(),
                        ) { Text(stringResource(R.string.common_save)) }
                    }
                }
            }
        }
    }
}
