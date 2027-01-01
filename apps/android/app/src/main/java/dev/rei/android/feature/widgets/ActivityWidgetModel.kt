package dev.rei.android.feature.widgets

import dev.rei.android.feature.activity.ActivityFeed
import dev.rei.android.feature.activity.ApprovalRow
import dev.rei.android.feature.activity.FailureRow
import dev.rei.android.feature.activity.ReportRow
import dev.rei.android.feature.activity.RunningRow
import dev.rei.android.feature.activity.TakeoverRow
import dev.rei.android.feature.activity.WaitingRow
import dev.rei.android.ui.UiText
import kotlinx.serialization.Serializable

@Serializable
enum class WidgetActivityKind {
    Approval,
    Takeover,
    Failure,
    Waiting,
    Running,
    Report;

    val needsAttention: Boolean
        get() = this == Approval || this == Takeover || this == Failure || this == Waiting
}

@Serializable
data class WidgetActivityItem(
    val key: String,
    val kind: WidgetActivityKind,
    val title: String,
    val subtitle: String,
    val sessionId: String? = null,
    val timestampMs: Long? = null,
)

@Serializable
data class WidgetActivitySnapshot(
    val needsCount: Int = 0,
    val runningCount: Int = 0,
    val items: List<WidgetActivityItem> = emptyList(),
    val updatedAt: Long = 0L,
)

private const val SameActivityAgeMs = 5 * 60_000L

/** Whether [next] is worth storing over [saved]: it shows something else, or the age on the widget would be too far behind. */
internal fun activityChanged(saved: WidgetActivitySnapshot?, next: WidgetActivitySnapshot): Boolean =
    saved == null || saved.copy(updatedAt = next.updatedAt) != next || next.updatedAt - saved.updatedAt >= SameActivityAgeMs

/**
 * Projects [ActivityFeed] into a compact home-screen snapshot.
 * Ordering strictly prioritizes items needing user attention, then running work, then recent reports.
 */
fun buildActivityWidgetSnapshot(
    feed: ActivityFeed,
    agentNames: Map<String, String>,
    resolveText: (UiText) -> String,
    nowMs: Long,
    maxItems: Int = 6,
): WidgetActivitySnapshot {
    val items = mutableListOf<WidgetActivityItem>()
    for (row in feed.needs) {
        if (items.size >= maxItems) break
        when (row) {
            is ApprovalRow -> {
                val approval = row.approval
                val agent = agentNames[approval.agentId]?.takeIf { it.isNotBlank() }
                val title = approval.summary.ifBlank { approval.operation }.take(80)
                val subtitle = listOfNotNull(
                    agent,
                    approval.destination?.takeIf { it.isNotBlank() },
                    approval.sessionTitle.takeIf { it.isNotBlank() && agent == null },
                ).joinToString(" · ").ifBlank { approval.tool }
                items += WidgetActivityItem(
                    key = row.key,
                    kind = WidgetActivityKind.Approval,
                    title = title,
                    subtitle = subtitle.take(80),
                    sessionId = row.sessionId,
                    timestampMs = approval.createdAt.takeIf { it > 0L },
                )
            }
            is TakeoverRow -> items += WidgetActivityItem(
                key = row.key,
                kind = WidgetActivityKind.Takeover,
                title = resolveText(row.title).take(80),
                subtitle = "Browser takeover",
                sessionId = row.sessionId,
            )
            is FailureRow -> items += WidgetActivityItem(
                key = row.key,
                kind = WidgetActivityKind.Failure,
                title = resolveText(row.title).take(80),
                subtitle = resolveText(row.detail).take(80),
                sessionId = row.sessionId,
            )
            is WaitingRow -> items += WidgetActivityItem(
                key = row.key,
                kind = WidgetActivityKind.Waiting,
                title = row.title.take(80),
                subtitle = "Waiting for reply",
                sessionId = row.sessionId,
            )
            else -> Unit
        }
    }
    for (row in feed.running) {
        if (items.size >= maxItems) break
        if (row is RunningRow) {
            items += WidgetActivityItem(
                key = row.key,
                kind = WidgetActivityKind.Running,
                title = resolveText(row.title).take(80),
                subtitle = resolveText(row.detail).take(80),
                sessionId = row.sessionId,
                timestampMs = row.startedAt,
            )
        }
    }
    for (row in feed.done) {
        if (items.size >= maxItems) break
        if (row is ReportRow) {
            val headline = row.report
                .lineSequence()
                .map { it.trim().removePrefix("#").trim() }
                .firstOrNull { it.isNotEmpty() }
                .orEmpty()
                .take(80)
            items += WidgetActivityItem(
                key = row.key,
                kind = WidgetActivityKind.Report,
                title = row.title.take(80),
                subtitle = headline.ifBlank { "Report ready" },
                sessionId = row.sessionId,
                timestampMs = row.at.takeIf { it > 0L },
            )
        }
    }
    return WidgetActivitySnapshot(
        needsCount = feed.needsCount,
        runningCount = feed.running.size,
        items = items,
        updatedAt = nowMs,
    )
}
