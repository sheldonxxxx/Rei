package dev.rei.android.feature.share

import android.content.Context
import android.content.Intent
import androidx.core.content.pm.ShortcutInfoCompat
import androidx.core.content.pm.ShortcutManagerCompat
import androidx.core.graphics.drawable.IconCompat
import dev.rei.android.R
import dev.rei.android.data.offline.CachedKnowledgeNode
import dev.rei.android.data.offline.CachedLibraryFolder
import dev.rei.android.data.offline.OfflineStore

/** A Direct Share destination. The id travels in [ShareActivity.EXTRA_SHORTCUT_ID]. */
data class DirectShareTarget(
    val id: String,
    val label: String,
    val category: String,
    val knowledgePageId: String? = null,
    val libraryFolderId: String? = null,
)

/**
 * Chooses at most four long-lived shortcuts: Knowledge Inbox, up to two pinned pages, and one folder. Pure so the cap
 * and ordering are testable without Android.
 */
fun directShareTargets(
    nodes: List<CachedKnowledgeNode>,
    folders: List<CachedLibraryFolder>,
    inboxLabel: String = "Knowledge Inbox",
    folderLabel: String = "Library",
): List<DirectShareTarget> {
    val result = mutableListOf<DirectShareTarget>()
    val inbox = nodes.firstOrNull { it.inbox }
    result += DirectShareTarget(
        id = ShortcutIds.KnowledgeInbox,
        label = inbox?.title?.takeIf { it.isNotBlank() } ?: inboxLabel,
        category = DirectShareManager.CategoryKnowledge,
        knowledgePageId = inbox?.id,
    )
    nodes.filter { it.pinned && !it.inbox }.take(2).forEach { node ->
        result += DirectShareTarget(
            id = "${ShortcutIds.KnowledgePage}${node.id}",
            label = node.title,
            category = DirectShareManager.CategoryKnowledge,
            knowledgePageId = node.id,
        )
    }
    folders.firstOrNull()?.let { folder ->
        result += DirectShareTarget(
            id = "${ShortcutIds.LibraryFolder}${folder.id}",
            label = folder.name.ifBlank { folderLabel },
            category = DirectShareManager.CategoryLibrary,
            libraryFolderId = folder.id,
        )
    }
    return result.take(4)
}

object ShortcutIds {
    const val KnowledgeInbox = "knowledge:inbox"
    const val KnowledgePage = "knowledge:"
    const val LibraryFolder = "library:"
}

object DirectShareManager {
    const val CategoryKnowledge = "dev.rei.android.category.KNOWLEDGE_TARGET"
    const val CategoryLibrary = "dev.rei.android.category.LIBRARY_TARGET"

    fun refresh(context: Context, store: OfflineStore) {
        val targets = directShareTargets(
            nodes = store.knowledgeTree(),
            folders = store.libraryFolders(),
            inboxLabel = context.getString(R.string.share_knowledge_inbox),
            folderLabel = context.getString(R.string.share_library_root),
        )
        val icon = IconCompat.createWithResource(context, R.mipmap.ic_launcher)
        val shortcuts = targets.mapIndexed { index, target ->
            ShortcutInfoCompat.Builder(context, target.id)
                .setShortLabel(target.label.take(40))
                .setLongLabel(target.label)
                .setIcon(icon)
                .setCategories(setOf(target.category))
                .setLongLived(true)
                .setRank(index)
                .setIntent(
                    Intent(context, ShareActivity::class.java)
                        .setAction(Intent.ACTION_SEND)
                        .putExtra(ShareActivity.EXTRA_SHORTCUT_ID, target.id),
                )
                .build()
        }
        // Replace the whole set so an unpinned page or renamed folder does not leave a stale target behind.
        runCatching { ShortcutManagerCompat.setDynamicShortcuts(context, shortcuts) }
    }

    fun clear(context: Context) {
        runCatching { ShortcutManagerCompat.removeAllDynamicShortcuts(context) }
    }
}
