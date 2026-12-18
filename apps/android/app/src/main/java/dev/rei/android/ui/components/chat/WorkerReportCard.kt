package dev.rei.android.ui.components.chat

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import dev.rei.android.R
import dev.rei.android.data.AttachmentRef
import dev.rei.android.data.ReiApi
import dev.rei.android.data.ReportMemorySuggestion
import dev.rei.android.data.WorkerReport
import dev.rei.android.ui.components.markdown.ReiMarkdown
import dev.rei.android.ui.icons.ReiIcons
import dev.rei.android.ui.theme.ReiShapes
import dev.rei.android.ui.theme.ReiTheme

@Composable
internal fun WorkerReportCard(
    report: WorkerReport,
    api: ReiApi?,
    onOpenSession: (String) -> Unit,
    onOpenFile: (AttachmentRef) -> Unit,
    onDisclosureChanged: (Boolean) -> Unit,
    highlighted: Boolean = false,
    assetsOnly: Boolean = false,
) {
    var expanded by rememberSaveable { mutableStateOf(false) }
    var memoryExpanded by rememberSaveable { mutableStateOf(false) }
    val colors = MaterialTheme.colorScheme
    val typography = MaterialTheme.typography
    val title = report.title.ifBlank { stringResource(R.string.chat_report_untitled) }
    val (icon, outcome) = when (report.outcome) {
        WorkerReport.Outcome.Completed -> ReiIcons.Check to R.string.chat_report_completed
        WorkerReport.Outcome.Failed -> ReiIcons.Alert to R.string.chat_report_failed
        WorkerReport.Outcome.Cancelled -> ReiIcons.Square to R.string.chat_report_cancelled
    }
    val hasSummary = report.summary.isNotBlank()
    val source = report.sessionId
    if (assetsOnly) {
        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
            WorkerReportAssets(report, onOpenFile, memoryExpanded) {
                memoryExpanded = !memoryExpanded
                onDisclosureChanged(memoryExpanded)
            }
        }
        return
    }
    Surface(
        modifier = Modifier.fillMaxWidth(),
        shape = ReiShapes.Bubble,
        color = lerp(ReiTheme.colors.muted.copy(alpha = 0.5f).compositeOver(colors.surface), colors.tertiaryContainer, rememberFlash(highlighted)),
        contentColor = colors.onSurface,
        border = BorderStroke(1.dp, colors.outlineVariant),
    ) {
        val assets = report.files.isNotEmpty() || report.memorySuggestions.isNotEmpty()
        Column(Modifier.padding(start = 14.dp, end = 6.dp, bottom = if (assets || (hasSummary && expanded)) 10.dp else 0.dp)) {
            // One line where it fits; the buttons go under the title where it does not.
            FlowRow(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                itemVerticalAlignment = Alignment.CenterVertically,
            ) {
                Row(
                    Modifier.heightIn(min = 44.dp).padding(end = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(
                        icon,
                        contentDescription = null,
                        modifier = Modifier.size(16.dp),
                        tint = if (report.outcome == WorkerReport.Outcome.Failed) colors.error else colors.onSurfaceVariant,
                    )
                    Text(stringResource(outcome, title), style = typography.titleSmall)
                }
                FlowRow(Modifier.actionRow().padding(start = 12.dp)) {
                    if (hasSummary) {
                        TextButton(
                            onClick = {
                                expanded = !expanded
                                onDisclosureChanged(expanded || memoryExpanded)
                            },
                            modifier = Modifier.heightIn(min = 48.dp),
                        ) {
                            Text(stringResource(if (expanded) R.string.chat_report_hide_result else R.string.chat_report_show_result))
                        }
                    }
                    if (source != null) {
                        TextButton(onClick = { onOpenSession(source) }, modifier = Modifier.heightIn(min = 48.dp)) {
                            Text(stringResource(R.string.chat_report_open_session))
                        }
                    }
                }
            }
            if (hasSummary && expanded) {
                ReiMarkdown(report.summary.trim(), api, Modifier.padding(end = 8.dp))
                if (report.resultChars != null && report.resultChars > report.summary.length) {
                    val notice = if (source != null) R.string.chat_report_truncated_open else R.string.chat_report_truncated
                    Text(stringResource(notice), style = typography.bodySmall, color = colors.onSurfaceVariant)
                }
            }
            WorkerReportAssets(report, onOpenFile, memoryExpanded) {
                memoryExpanded = !memoryExpanded
                onDisclosureChanged(expanded || memoryExpanded)
            }
        }
    }
}

@Composable
private fun WorkerReportAssets(
    report: WorkerReport,
    onOpenFile: (AttachmentRef) -> Unit,
    expanded: Boolean,
    onToggle: () -> Unit,
) {
    val typography = MaterialTheme.typography
    val colors = MaterialTheme.colorScheme
    report.files.forEach { file ->
        AttachmentLabel(file.name, file.reference?.let { reference -> { onOpenFile(reference) } })
        file.unavailable?.let { Text(it, style = typography.bodySmall, color = colors.onSurfaceVariant) }
    }
    if (report.memorySuggestions.isNotEmpty()) {
        TextButton(onClick = onToggle, modifier = Modifier.heightIn(min = 48.dp)) {
            val count = report.memorySuggestions.size
            val label = if (expanded) R.plurals.chat_report_hide_memory else R.plurals.chat_report_show_memory
            Text(pluralStringResource(label, count, count))
        }
        if (expanded) report.memorySuggestions.forEach { suggestion ->
            ReportMemoryEdit(suggestion)
        }
    }
}


@Composable
private fun ReportMemoryEdit(suggestion: ReportMemorySuggestion) {
    val operation = when (suggestion.operation) {
        ReportMemorySuggestion.Operation.Add -> R.string.chat_report_memory_add
        ReportMemorySuggestion.Operation.Replace -> R.string.chat_report_memory_change
        ReportMemorySuggestion.Operation.Remove -> R.string.chat_report_memory_remove
    }
    val doc = if (suggestion.profile) R.string.chat_report_memory_profile else R.string.chat_report_memory_agent
    Text(stringResource(operation, stringResource(doc)), style = MaterialTheme.typography.titleSmall)
    if (suggestion.operation != ReportMemorySuggestion.Operation.Add) {
        suggestion.current?.let { Text(stringResource(R.string.chat_report_memory_before, it)) }
    }
    if (suggestion.operation != ReportMemorySuggestion.Operation.Remove) {
        suggestion.text?.let { Text(stringResource(R.string.chat_report_memory_after, it)) }
    }
}
