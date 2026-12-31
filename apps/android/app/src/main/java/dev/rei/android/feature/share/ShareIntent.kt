package dev.rei.android.feature.share

import java.net.URI

/** The fields of ACTION_SEND / ACTION_SEND_MULTIPLE, kept as plain values so parsing is testable on the JVM. */
data class ShareInput(
    val action: String?,
    val mimeType: String?,
    val subject: String?,
    val text: String?,
    val streams: List<String> = emptyList(),
    val shortcutId: String? = null,
)

data class SharePayload(
    val mimeType: String?,
    val subject: String?,
    val text: String?,
    val streams: List<String>,
    val shortcutId: String? = null,
) {
    val hasContent get() = !text.isNullOrBlank() || streams.isNotEmpty()
}

fun parseShare(input: ShareInput): SharePayload? {
    if (input.action != ACTION_SEND && input.action != ACTION_SEND_MULTIPLE) return null
    val text = input.text?.trim()?.takeIf { it.isNotEmpty() }
    val subject = input.subject?.trim()?.takeIf { it.isNotEmpty() }
    val streams = input.streams.mapNotNull { it.trim().takeIf(String::isNotEmpty) }
    if (text == null && subject == null && streams.isEmpty()) return null
    return SharePayload(input.mimeType, subject, text, streams, input.shortcutId)
}

/** Literal values keep this parsing usable in JVM tests without the Android runtime. */
const val ACTION_SEND = "android.intent.action.SEND"
const val ACTION_SEND_MULTIPLE = "android.intent.action.SEND_MULTIPLE"

/** A URL shared as text gives a page a useful title without asking for one. */
private val UrlPattern = Regex("""https?://\S+""")

fun firstUrl(text: String?): String? {
    if (text.isNullOrBlank()) return null
    return UrlPattern.find(text)?.value?.trimEnd('.', ',', ';', ')', ']', '\'', '"')
}

fun linkHost(url: String): String? = runCatching { URI(url).host }.getOrNull()?.removePrefix("www.")?.takeIf { it.isNotBlank() }

fun prefillTitle(payload: SharePayload): String? =
    payload.subject ?: firstUrl(payload.text)?.let(::linkHost) ?: payload.text
        ?.lineSequence()?.firstOrNull()?.trim()?.take(80)?.takeIf { it.isNotBlank() }

/** What goes onto a page that exists: the text, or the shared title without one. A bare photo adds nothing. */
fun appendedText(title: String, body: String, hasFiles: Boolean): String =
    body.trim().ifEmpty { if (hasFiles) "" else title.trim() }

fun prefillBody(payload: SharePayload): String = payload.text.orEmpty()

/** Rei must never copy a DocumentProvider URI that points back at its own Virtual Drive. */
fun isOwnDocumentsUri(uri: String, authority: String): Boolean =
    runCatching { URI(uri).scheme == "content" && URI(uri).authority == authority }.getOrDefault(false)

fun shortcutTarget(shortcutId: String?): ShareDestination? = when {
    shortcutId == null -> null
    shortcutId == ShortcutIds.KnowledgeInbox -> ShareDestination.Knowledge(null)
    shortcutId.startsWith(ShortcutIds.KnowledgePage) ->
        ShareDestination.Knowledge(shortcutId.removePrefix(ShortcutIds.KnowledgePage).takeIf { it.isNotBlank() })
    shortcutId.startsWith(ShortcutIds.LibraryFolder) ->
        ShareDestination.Library(shortcutId.removePrefix(ShortcutIds.LibraryFolder).takeIf { it.isNotBlank() })
    else -> null
}

sealed interface ShareDestination {
    data class Knowledge(val pageId: String?) : ShareDestination
    data class Library(val folderId: String?) : ShareDestination
    data object Chat : ShareDestination
}
