package dev.rei.android.feature.widgets

import android.content.Context
import android.content.Intent
import dev.rei.android.MainActivity

/**
 * Typed deep-link destinations opened from Android home-screen widgets and launcher surfaces.
 */
sealed interface WidgetLaunchTarget {
    data class NewChat(val agentId: String? = null) : WidgetLaunchTarget
    data class OpenChat(val sessionId: String, val messageId: String? = null) : WidgetLaunchTarget
    data class OpenAgent(val agentId: String) : WidgetLaunchTarget
    data object OpenActivity : WidgetLaunchTarget
    data class OpenSpace(val spaceId: String) : WidgetLaunchTarget
    data class OpenKnowledgePage(val pageId: String) : WidgetLaunchTarget
    data class OpenLibrary(val folderId: String? = null) : WidgetLaunchTarget
    data object OpenKnowledge : WidgetLaunchTarget
}

const val ACTION_WIDGET_LAUNCH = "dev.rei.android.ACTION_WIDGET_LAUNCH"
const val EXTRA_WIDGET_KIND = "extra_kind"
const val EXTRA_WIDGET_ID = "extra_id"
const val EXTRA_WIDGET_SECONDARY_ID = "extra_secondary_id"

private const val KIND_NEW_CHAT = "new_chat"
private const val KIND_OPEN_CHAT = "open_chat"
private const val KIND_OPEN_AGENT = "open_agent"
private const val KIND_OPEN_ACTIVITY = "open_activity"
private const val KIND_OPEN_SPACE = "open_space"
private const val KIND_OPEN_KNOWLEDGE = "open_knowledge"
private const val KIND_OPEN_LIBRARY = "open_library"

/** Pure encoder so deep-link round-trips can be unit tested on the JVM without Android framework classes. */
fun encodeWidgetLaunch(target: WidgetLaunchTarget): Map<String, String> = when (target) {
    is WidgetLaunchTarget.NewChat -> buildMap {
        put(EXTRA_WIDGET_KIND, KIND_NEW_CHAT)
        target.agentId?.takeIf { it.isNotBlank() }?.let { put(EXTRA_WIDGET_ID, it) }
    }
    is WidgetLaunchTarget.OpenChat -> buildMap {
        put(EXTRA_WIDGET_KIND, KIND_OPEN_CHAT)
        put(EXTRA_WIDGET_ID, target.sessionId)
        target.messageId?.takeIf { it.isNotBlank() }?.let { put(EXTRA_WIDGET_SECONDARY_ID, it) }
    }
    is WidgetLaunchTarget.OpenAgent -> mapOf(
        EXTRA_WIDGET_KIND to KIND_OPEN_AGENT,
        EXTRA_WIDGET_ID to target.agentId,
    )
    WidgetLaunchTarget.OpenActivity -> mapOf(EXTRA_WIDGET_KIND to KIND_OPEN_ACTIVITY)
    is WidgetLaunchTarget.OpenSpace -> mapOf(
        EXTRA_WIDGET_KIND to KIND_OPEN_SPACE,
        EXTRA_WIDGET_ID to target.spaceId,
    )
    is WidgetLaunchTarget.OpenKnowledgePage -> mapOf(
        EXTRA_WIDGET_KIND to KIND_OPEN_KNOWLEDGE,
        EXTRA_WIDGET_ID to target.pageId,
    )
    is WidgetLaunchTarget.OpenLibrary -> buildMap {
        put(EXTRA_WIDGET_KIND, KIND_OPEN_LIBRARY)
        target.folderId?.takeIf { it.isNotBlank() }?.let { put(EXTRA_WIDGET_ID, it) }
    }
    WidgetLaunchTarget.OpenKnowledge -> mapOf(EXTRA_WIDGET_KIND to KIND_OPEN_KNOWLEDGE)
}

/** Pure decoder matching [encodeWidgetLaunch]. Returns null when action or required IDs are missing/invalid. */
fun decodeWidgetLaunch(action: String?, extras: Map<String, String?>): WidgetLaunchTarget? {
    if (action != ACTION_WIDGET_LAUNCH) return null
    val kind = extras[EXTRA_WIDGET_KIND]?.trim().orEmpty()
    val id = extras[EXTRA_WIDGET_ID]?.trim()?.takeIf { it.isNotEmpty() }
    val secondaryId = extras[EXTRA_WIDGET_SECONDARY_ID]?.trim()?.takeIf { it.isNotEmpty() }
    return when (kind) {
        KIND_NEW_CHAT -> WidgetLaunchTarget.NewChat(agentId = id)
        KIND_OPEN_CHAT -> id?.let { WidgetLaunchTarget.OpenChat(sessionId = it, messageId = secondaryId) }
        KIND_OPEN_AGENT -> id?.let { WidgetLaunchTarget.OpenAgent(agentId = it) }
        KIND_OPEN_ACTIVITY -> WidgetLaunchTarget.OpenActivity
        KIND_OPEN_SPACE -> id?.let { WidgetLaunchTarget.OpenSpace(spaceId = it) }
        KIND_OPEN_KNOWLEDGE -> id?.let { WidgetLaunchTarget.OpenKnowledgePage(pageId = it) } ?: WidgetLaunchTarget.OpenKnowledge
        KIND_OPEN_LIBRARY -> WidgetLaunchTarget.OpenLibrary(folderId = id)
        else -> null
    }
}

fun widgetLaunchIntent(context: Context, target: WidgetLaunchTarget): Intent =
    Intent(context, MainActivity::class.java).apply {
        action = ACTION_WIDGET_LAUNCH
        flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
        encodeWidgetLaunch(target).forEach { (key, value) -> putExtra(key, value) }
    }

fun parseWidgetLaunchIntent(intent: Intent?): WidgetLaunchTarget? {
    intent ?: return null
    if (intent.action != ACTION_WIDGET_LAUNCH) return null
    return decodeWidgetLaunch(
        action = intent.action,
        extras = mapOf(
            EXTRA_WIDGET_KIND to intent.getStringExtra(EXTRA_WIDGET_KIND),
            EXTRA_WIDGET_ID to intent.getStringExtra(EXTRA_WIDGET_ID),
            EXTRA_WIDGET_SECONDARY_ID to intent.getStringExtra(EXTRA_WIDGET_SECONDARY_ID),
        ),
    )
}
