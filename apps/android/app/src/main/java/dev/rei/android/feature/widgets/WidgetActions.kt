package dev.rei.android.feature.widgets

import android.content.Context
import androidx.glance.GlanceId
import androidx.glance.action.ActionParameters
import androidx.glance.appwidget.action.ActionCallback
import dev.rei.android.ReiApplication
import dev.rei.android.data.offline.KnowledgeWritePayload
import dev.rei.android.data.offline.OfflinePayloads
import dev.rei.android.data.offline.OutboxOp
import dev.rei.android.data.offline.SyncScheduler
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/**
 * Triggers a background refresh from a widget's refresh icon button.
 */
class RefreshWidgetAction : ActionCallback {
    override suspend fun onAction(
        context: Context,
        glanceId: GlanceId,
        parameters: ActionParameters,
    ) {
        WidgetUpdater.enqueueImmediateRefresh(context)
        val kind = parameters[KindKey] ?: KindAll
        when (kind) {
            KindActivity -> ActivityWidget().update(context, glanceId)
            KindSpace -> PinnedSpaceWidget().update(context, glanceId)
            KindChats -> AgentsChatsWidget().update(context, glanceId)
            KindKnowledge -> PinnedKnowledgeWidget().update(context, glanceId)
            else -> WidgetUpdater.refreshAll(context)
        }
    }

    companion object {
        val KindKey = ActionParameters.Key<String>("widget_kind")
        const val KindAll = "all"
        const val KindActivity = "activity"
        const val KindSpace = "space"
        const val KindChats = "chats"
        const val KindKnowledge = "knowledge"
    }
}

/**
 * Toggles a single GFM checklist item on a pinned Knowledge page directly from the home screen.
 * Writes through the existing offline draft + `OutboxOp.KnowledgeSave` coalescing queue.
 */
class ToggleKnowledgeTaskAction : ActionCallback {
    override suspend fun onAction(
        context: Context,
        glanceId: GlanceId,
        parameters: ActionParameters,
    ) {
        val pageId = parameters[PageIdKey] ?: return
        val lineIndex = parameters[LineIndexKey] ?: return
        if (!WidgetStore.isSignedIn(context)) return

        val app = context.applicationContext as? ReiApplication ?: return
        val store = app.container.offlineStore
        val changed = withContext(Dispatchers.IO) {
            val node = store.knowledgeNode(pageId) ?: return@withContext false
            val body = store.knowledgeBody(pageId) ?: return@withContext false
            if (node.locked || body.conflictServerBody != null) return@withContext false
            val updated = toggleTaskAtLine(body.body, lineIndex) ?: return@withContext false

            val payload = OfflinePayloads.knowledge(
                KnowledgeWritePayload(
                    title = node.title,
                    description = node.description,
                    body = updated,
                    tags = body.tags,
                ),
            )
            store.writeKnowledgeDraft(
                pageId = node.id,
                title = node.title,
                description = node.description,
                body = updated,
                tags = body.tags,
                baseRevision = body.baseRevision,
            )
            val existingSave = store.outboxForPage(node.id).firstOrNull { it.op == OutboxOp.KnowledgeSave }
            if (existingSave != null) {
                store.rewritePayload(existingSave.id, OutboxOp.KnowledgeSave, payload, body.baseRevision.toString(), node.id)
            } else {
                store.enqueue(OutboxOp.KnowledgeSave, node.id, body.baseRevision.toString(), payload)
            }
            true
        }
        if (changed) {
            SyncScheduler.enqueue(context)
            PinnedKnowledgeWidget().update(context, glanceId)
        }
    }

    companion object {
        val PageIdKey = ActionParameters.Key<String>("page_id")
        val LineIndexKey = ActionParameters.Key<Int>("line_index")
    }
}
