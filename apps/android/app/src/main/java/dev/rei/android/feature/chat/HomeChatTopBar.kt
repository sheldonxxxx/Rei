package dev.rei.android.feature.chat

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.rei.android.R
import dev.rei.android.shell.ReiTopBarNavigation
import dev.rei.android.ui.components.AgentAvatar
import dev.rei.android.ui.components.ReiIconButton
import dev.rei.android.ui.icons.ReiIcons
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
    Column {
        Row(
            Modifier
                .fillMaxWidth()
                .windowInsetsPadding(TopAppBarDefaults.windowInsets)
                .heightIn(min = 48.dp)
                .padding(end = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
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
                        style = MaterialTheme.typography.titleMedium,
                    )
                    Text(
                        stringResource(R.string.chat_home_heading),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
            if (onOpenSettings != null) {
                ReiIconButton(ReiIcons.Settings, stringResource(R.string.agents_settings), onOpenSettings)
            }
            actions()
        }
        if (scrolled) HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
        UpdateBanner(Modifier.padding(horizontal = 12.dp, vertical = 4.dp))
    }
}
