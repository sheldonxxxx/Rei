package dev.rei.android.feature.chat

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.rei.android.R
import dev.rei.android.shell.ReiTopBarNavigation
import dev.rei.android.ui.components.AgentAvatar
import dev.rei.android.update.UpdateBanner

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun HomeChatTopBar(
    name: String,
    avatar: String?,
    working: Boolean,
    scrolled: Boolean,
    onBack: (() -> Unit)?,
    onOpenSettings: (() -> Unit)?,
    actions: @Composable RowScope.() -> Unit,
) {
    val fontScale = LocalDensity.current.fontScale.coerceAtLeast(1f)
    Column {
        BoxWithConstraints(Modifier.fillMaxWidth().windowInsetsPadding(TopAppBarDefaults.windowInsets)) {
            val settingsBelow = maxWidth < (416 * fontScale).dp
            Column(Modifier.fillMaxWidth().padding(vertical = 4.dp)) {
                Row(Modifier.fillMaxWidth().padding(end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                    ReiTopBarNavigation(onBack)
                    Row(
                        Modifier.weight(1f).padding(start = 8.dp),
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        avatar?.let { AgentAvatar(it, size = 36.dp, working = working) }
                        Column {
                            Text(
                                name,
                                Modifier.semantics { heading() },
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                                style = MaterialTheme.typography.titleLarge,
                            )
                            Text(
                                stringResource(R.string.chat_home_heading),
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }
                    if (!settingsBelow && onOpenSettings != null) AgentSettingsAction(onOpenSettings)
                    actions()
                }
                if (settingsBelow && onOpenSettings != null) {
                    AgentSettingsAction(onOpenSettings, Modifier.align(Alignment.End).padding(end = 12.dp))
                }
            }
        }
        if (scrolled) HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
        UpdateBanner(Modifier.padding(horizontal = 12.dp, vertical = 4.dp))
    }
}

@Composable
private fun AgentSettingsAction(open: () -> Unit, modifier: Modifier = Modifier) {
    TextButton(onClick = open, modifier = modifier) { Text(stringResource(R.string.agents_settings)) }
}
