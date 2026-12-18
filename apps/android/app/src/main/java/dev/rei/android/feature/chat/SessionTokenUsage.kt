package dev.rei.android.feature.chat

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import dev.rei.android.R
import dev.rei.android.data.ReiApi
import dev.rei.android.data.suspendRunCatching
import dev.rei.android.feature.settings.Breakdown
import dev.rei.android.feature.settings.SessionUsage
import dev.rei.android.feature.settings.cacheHitText
import dev.rei.android.feature.settings.compactCount
import dev.rei.android.feature.settings.sessionUsageData
import dev.rei.android.ui.theme.ReiShapes

/**
 * What this chat used in tokens, from the model calls Rei recorded for it: the totals, then by purpose and by model. Loads when
 * the chat is inspected and again whenever it gains a run. Shows nothing while loading or if the figures cannot be loaded.
 */
@Composable
internal fun SessionTokenUsage(api: ReiApi, sessionId: String, runCount: Int, modifier: Modifier = Modifier) {
    val usage by produceState<SessionUsage?>(null, sessionId, runCount) {
        value = suspendRunCatching { sessionUsageData(api.request("GET", listOf("api", "sessions", sessionId, "usage"))) }.getOrNull()
    }
    val data = usage ?: return
    Column(modifier.padding(horizontal = 16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        SectionLabel(stringResource(R.string.chat_inspect_token_usage))
        val totals = data.summary
        if (totals.calls == 0L) {
            Text(
                stringResource(R.string.chat_inspect_token_usage_empty),
                style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            return@Column
        }
        Surface(
            shape = ReiShapes.Card,
            color = MaterialTheme.colorScheme.surfaceContainerLow,
            border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
        ) {
            Facts(
                listOf(
                    stringResource(R.string.settings_usage_total_input) to totals.inputTotal.text.asString(),
                    stringResource(R.string.settings_usage_cached_input) to totals.inputCached.text.asString(),
                    stringResource(R.string.settings_usage_uncached_input) to totals.inputUncached.text.asString(),
                    stringResource(R.string.settings_usage_output) to totals.outputTotal.text.asString(),
                    stringResource(R.string.settings_usage_total_processed) to totals.totalProcessed.text.asString(),
                    stringResource(R.string.settings_usage_cache_hit) to cacheHitText(totals.cacheHitPercent).asString(),
                    stringResource(R.string.settings_usage_model_calls) to compactCount(totals.calls),
                ),
                Modifier.padding(14.dp),
            )
        }
        if (totals.callsUnreported > 0) {
            Text(
                stringResource(R.string.settings_usage_unreported_calls, compactCount(totals.callsUnreported)),
                style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        if (data.byPurpose.size > 1) Breakdown(stringResource(R.string.settings_usage_by_purpose), data.byPurpose, cacheHit = false)
        Breakdown(stringResource(R.string.settings_usage_by_model), data.byModel, cacheHit = true)
        Text(
            stringResource(R.string.chat_inspect_token_usage_note),
            style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}
