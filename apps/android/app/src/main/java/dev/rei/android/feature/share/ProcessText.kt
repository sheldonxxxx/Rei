package dev.rei.android.feature.share

import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter
import java.util.Locale

/** The two extras ACTION_PROCESS_TEXT supplies. Read-only is acknowledged but never changes what Rei does. */
data class ProcessTextInput(val text: String?, val readOnly: Boolean)

fun parseProcessText(input: ProcessTextInput): String? = input.text?.trim()?.takeIf { it.isNotEmpty() }

/**
 * The Inbox block for one clipped selection. Blank lines inside the selection stay quoted, and the timestamp is local,
 * because Android does not tell a PROCESS_TEXT receiver which app or URL the text came from.
 */
fun clippedBlock(text: String, at: ZonedDateTime, locale: Locale = Locale.getDefault()): String {
    val formatter = DateTimeFormatter.ofPattern("MMM d, yyyy, HH:mm", locale)
    val quoted = text.trimEnd().lineSequence().joinToString("\n") { "> ${it}" }
    return "\n\n$quoted\n— *Clipped ${formatter.format(at)}*"
}
