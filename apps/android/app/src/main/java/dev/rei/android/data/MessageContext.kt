package dev.rei.android.data

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

enum class BusySendMode(val wire: String) {
    Steer("steer"), Queue("queue");

    val alternative get() = if (this == Steer) Queue else Steer
}

@Serializable
data class MessageMention(val kind: String, val id: String, val label: String, val start: Int, val end: Int) {
    fun at(offset: Int) = copy(start = start + offset, end = end + offset)
}

internal fun mentionsJson(mentions: List<MessageMention>) = JsonArray(mentions.map {
    buildJsonObject {
        put("kind", it.kind)
        put("id", it.id)
        put("label", it.label)
        put("start", it.start)
        put("end", it.end)
    }
})

internal suspend fun ReiApi.busySendMode(): BusySendMode {
    val behavior = request("GET", listOf("api", "settings", "behavior"))["settings"] as? JsonObject
    return if ((behavior?.get("chat") as? JsonObject)?.optionalString("whenBusy") == "queue") BusySendMode.Queue else BusySendMode.Steer
}

/** A single text replacement keeps references outside that range, offset in the same UTF-16 units as the API. */
internal fun editMentions(mentions: List<MessageMention>, start: Int, end: Int, insertedLength: Int): List<MessageMention> =
    mentions.mapNotNull { mention ->
        when {
            mention.end <= start -> mention
            mention.start >= end -> mention.at(insertedLength - (end - start))
            else -> null
        }
    }

internal fun updateMentions(before: String, after: String, mentions: List<MessageMention>): List<MessageMention> {
    if (before == after || mentions.isEmpty()) return mentions
    val start = before.commonPrefixWith(after).length
    val tail = before.substring(start).commonSuffixWith(after.substring(start)).length
    return editMentions(mentions, start, before.length - tail, after.length - tail - start)
}
