package dev.rei.android.feature.chat

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.unit.dp
import dev.rei.android.R
import dev.rei.android.data.ContextUsage
import dev.rei.android.data.ContextUsageRow
import dev.rei.android.data.ReiApi
import dev.rei.android.data.contextUsage
import dev.rei.android.feature.settings.count
import dev.rei.android.feature.settings.rememberResource
import dev.rei.android.ui.components.EmptyState
import dev.rei.android.ui.components.ReiSheet
import dev.rei.android.ui.components.SettingsGroup
import dev.rei.android.ui.components.StatusBanner
import dev.rei.android.ui.components.StatusKind
import dev.rei.android.ui.icons.ReiIcons
import dev.rei.android.ui.theme.ReiShapes
import dev.rei.android.ui.theme.tabular
import java.text.NumberFormat

@Composable
internal fun ChatContextUsageSheet(api: ReiApi, sessionId: String, onClose: () -> Unit) {
    val resource = rememberResource("chat.context.usage", api to sessionId) { api.contextUsage(sessionId) }
    LaunchedEffect(sessionId) {
        if (resource.value != null && !resource.loading) resource.reload()
    }
    ReiSheet(onDismiss = onClose, title = stringResource(R.string.chat_context_usage)) {
        Column(
            Modifier.fillMaxWidth().heightIn(max = 540.dp).verticalScroll(rememberScrollState())
                .padding(start = 20.dp, end = 20.dp, bottom = 16.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            val error = resource.error
            val usage = resource.value
            when {
                resource.loading && usage == null -> {
                    LinearProgressIndicator(Modifier.fillMaxWidth().clearAndSetSemantics {})
                    Text(stringResource(R.string.composer_context_loading), style = MaterialTheme.typography.bodyMedium)
                }
                error != null -> StatusBanner(
                    error.asString(), kind = StatusKind.Error,
                    actionLabel = stringResource(R.string.common_try_again), onAction = resource::reload,
                )
                usage != null -> ContextUsageContent(usage)
            }
        }
    }
}

@Composable
private fun ContextUsageContent(usage: ContextUsage) {
    val counts = listOfNotNull(
        usage.inputTokens?.let { R.string.chat_context_input_label to it },
        usage.outputTokens?.let { R.string.chat_context_output_label to it },
        usage.cachedTokens?.let { R.string.chat_context_cached_label to it },
    )
    if (usage.usedTokens == null && counts.isEmpty() && usage.categories.isEmpty()) {
        EmptyState(ReiIcons.Usage, stringResource(R.string.chat_context_unavailable))
        return
    }

    usage.usedTokens?.let { ContextWindowSummary(it, usage.maxTokens) }
    if (counts.isNotEmpty()) {
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            ContextHeading(R.string.chat_context_latest_call)
            SettingsGroup {
                counts.forEachIndexed { index, (label, tokens) ->
                    if (index > 0) HorizontalDivider(Modifier.padding(horizontal = 14.dp))
                    ContextCountRow(stringResource(label), tokens)
                }
            }
        }
    }
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        ContextHeading(R.string.chat_context_estimated)
        if (usage.categories.isEmpty()) {
            Text(
                stringResource(R.string.chat_context_breakdown_unavailable),
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        } else {
            SettingsGroup {
                usage.categories.forEachIndexed { index, category ->
                    if (index > 0) HorizontalDivider(Modifier.padding(horizontal = 14.dp))
                    ContextCategory(category)
                }
            }
        }
        if (usage.opaque) Text(
            stringResource(R.string.chat_context_opaque),
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

@Composable
private fun ContextWindowSummary(used: Long, max: Long?) {
    val limit = max?.takeIf { it > 0 }
    val fraction = limit?.let { used.toDouble() / it }
    val colors = MaterialTheme.colorScheme
    val meterColor = when {
        fraction == null -> colors.primary
        fraction >= 1 -> colors.error
        fraction >= 0.8 -> colors.tertiary
        else -> colors.primary
    }
    Surface(Modifier.fillMaxWidth(), shape = ReiShapes.Card, color = colors.surfaceContainerHighest) {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            if (limit == null || fraction == null) {
                Text(stringResource(R.string.chat_context_used, count(used)), style = MaterialTheme.typography.titleLarge.tabular())
            } else {
                Text(
                    NumberFormat.getPercentInstance().format(fraction),
                    style = MaterialTheme.typography.headlineLarge.tabular(),
                    color = meterColor,
                )
                LinearProgressIndicator(
                    progress = { fraction.toFloat().coerceIn(0f, 1f) },
                    modifier = Modifier.fillMaxWidth().height(8.dp).clearAndSetSemantics {},
                    color = meterColor,
                    trackColor = colors.surfaceContainerLowest,
                )
                Text(
                    stringResource(R.string.chat_context_total, count(used), count(limit)),
                    style = MaterialTheme.typography.bodyMedium.tabular(),
                    color = colors.onSurfaceVariant,
                )
            }
        }
    }
}

@Composable
private fun ContextHeading(label: Int) {
    Text(stringResource(label), Modifier.semantics { heading() }, style = MaterialTheme.typography.titleSmall)
}

@Composable
private fun ContextCategory(category: ContextUsageRow) {
    if (category.details.isEmpty()) {
        ContextCountRow(category.label, category.tokens)
        return
    }
    var expanded by rememberSaveable(category.label) { mutableStateOf(false) }
    val action = stringResource(if (expanded) R.string.common_collapse else R.string.common_expand)
    val state = stringResource(if (expanded) R.string.common_expanded else R.string.common_collapsed)
    ContextCountRow(
        category.label,
        category.tokens,
        modifier = Modifier.heightIn(min = 48.dp).clickable(role = Role.Button, onClickLabel = action) { expanded = !expanded }
            .semantics { stateDescription = state },
        expanded = expanded,
    )
    if (expanded) category.details.forEach { row ->
        ContextCountRow(row.label, row.tokens, Modifier.padding(start = 24.dp), secondary = true)
    }
}

@Composable
private fun ContextCountRow(
    label: String,
    tokens: Long,
    modifier: Modifier = Modifier,
    secondary: Boolean = false,
    expanded: Boolean? = null,
) {
    val colors = MaterialTheme.colorScheme
    Row(
        modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 9.dp),
        horizontalArrangement = Arrangement.spacedBy(10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (expanded != null) Icon(
            ReiIcons.Chevron, contentDescription = null,
            modifier = Modifier.size(16.dp).rotate(if (expanded) 180f else 0f), tint = colors.onSurfaceVariant,
        )
        Text(
            label, Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium,
            color = if (secondary) colors.onSurfaceVariant else colors.onSurface,
        )
        Text(
            count(tokens), style = MaterialTheme.typography.labelLarge.tabular(),
            color = colors.onSurfaceVariant,
        )
    }
}
