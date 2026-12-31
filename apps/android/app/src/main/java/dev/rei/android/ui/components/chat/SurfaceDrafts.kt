package dev.rei.android.ui.components.chat

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import kotlinx.serialization.json.JsonObject

/** What the owner filled in on one revision of a surface, and how far through its steps they are. */
internal class SurfaceDraft(val revision: Int, val initial: JsonObject) {
    var data by mutableStateOf(initial)
    var step by mutableIntStateOf(0)
    var sent by mutableStateOf(emptySet<String>())

    /** The last send that got no answer, kept so that a retry carries the same request id. */
    var request: Pair<JsonObject, JsonObject>? = null
}

/**
 * The open forms' answers, held outside the transcript: a row that scrolls away, or a phone that turns, drops everything
 * its composition remembered. A new revision of a surface starts over, as its fields may have changed.
 */
class SurfaceDrafts {
    private val drafts = object : LinkedHashMap<String, SurfaceDraft>(16, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, SurfaceDraft>?) = size > 40
    }

    internal fun get(surfaceId: String, revision: Int, initial: JsonObject): SurfaceDraft =
        drafts[surfaceId]?.takeIf { it.revision == revision && it.initial == initial }
            ?: SurfaceDraft(revision, initial).also { drafts[surfaceId] = it }
}

/** The chat's [SurfaceDrafts]; null where a surface keeps its input only while it is on screen. */
internal val LocalSurfaceDrafts = staticCompositionLocalOf<SurfaceDrafts?> { null }
