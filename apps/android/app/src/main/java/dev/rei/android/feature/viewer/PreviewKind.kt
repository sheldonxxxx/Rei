package dev.rei.android.feature.viewer

/** What the viewer can show a file as. Mirrors `filePreview` in the protocol: known extensions first, then the media type. */
enum class PreviewKind { Text, Markdown, Html, Csv, Image, Pdf, Audio, Video, Office, Unsupported }

private val byExtension: Map<String, PreviewKind> = buildMap {
    fun add(names: String, kind: PreviewKind) = names.split(" ").forEach { put(it, kind) }
    add("txt log ini cfg conf env sh bash zsh py js jsx ts tsx css scss sql c h cpp hpp java go rs rb php swift toml yaml yml json jsonl xml tex diff patch eml", PreviewKind.Text)
    add("md markdown mdx", PreviewKind.Markdown)
    add("html htm", PreviewKind.Html)
    add("csv tsv", PreviewKind.Csv)
    add("png jpg jpeg gif webp avif bmp ico svg", PreviewKind.Image)
    add("pdf", PreviewKind.Pdf)
    add("mp3 wav ogg m4a aac flac", PreviewKind.Audio)
    add("mp4 webm mov ogv", PreviewKind.Video)
    add("doc docx dot dotx xls xlsx xlt xltx xlsm xltm xlsb ppt pptx pps ppsx pot potx odt ods odp rtf", PreviewKind.Office)
}

private val officeTypes = setOf(
    "application/msword", "application/vnd.ms-excel", "application/vnd.ms-powerpoint", "application/rtf", "text/rtf",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "application/vnd.oasis.opendocument.text", "application/vnd.oasis.opendocument.spreadsheet",
    "application/vnd.oasis.opendocument.presentation",
)

fun previewKind(name: String, mediaType: String): PreviewKind {
    byExtension[name.substringAfterLast('.', "").lowercase()]?.let { return it }
    val type = mediaType.substringBefore(';').trim().lowercase()
    return when {
        type in officeTypes -> PreviewKind.Office
        type == "application/pdf" -> PreviewKind.Pdf
        type.startsWith("image/") -> PreviewKind.Image
        type == "text/markdown" -> PreviewKind.Markdown
        type == "text/html" -> PreviewKind.Html
        type == "text/csv" || type == "text/tab-separated-values" -> PreviewKind.Csv
        type.startsWith("audio/") -> PreviewKind.Audio
        type.startsWith("video/") -> PreviewKind.Video
        type.startsWith("text/") -> PreviewKind.Text
        else -> PreviewKind.Unsupported
    }
}

/** The short label on a card without a thumbnail: the extension, upper case, at most eight characters. */
fun typeLabel(name: String, fallback: String = "FILE"): String =
    name.substringAfterLast('.', "").take(8).uppercase().ifEmpty { fallback }

/** The same byte sizes as web: 1.2 KiB, 3.4 MiB. */
fun fileBytes(size: Long): String = when {
    size < 1024 -> "$size B"
    size < 1024 * 1024 -> String.format(java.util.Locale.ROOT, "%.1f KiB", size / 1024.0)
    else -> String.format(java.util.Locale.ROOT, "%.1f MiB", size / 1024.0 / 1024.0)
}

private val mediaTypeExtensions: Map<String, String> = mapOf(
    "text/html" to "html",
    "application/pdf" to "pdf",
    "image/png" to "png",
    "image/jpeg" to "jpg",
    "image/gif" to "gif",
    "image/webp" to "webp",
    "image/avif" to "avif",
    "image/bmp" to "bmp",
    "image/svg+xml" to "svg",
    "image/x-icon" to "ico",
    "image/vnd.microsoft.icon" to "ico",
    "text/plain" to "txt",
    "text/markdown" to "md",
    "text/csv" to "csv",
    "text/tab-separated-values" to "tsv",
    "text/css" to "css",
    "text/javascript" to "js",
    "application/javascript" to "js",
    "application/json" to "json",
    "application/xml" to "xml",
    "text/xml" to "xml",
    "application/zip" to "zip",
    "application/gzip" to "gz",
    "audio/mpeg" to "mp3",
    "audio/wav" to "wav",
    "audio/x-wav" to "wav",
    "audio/ogg" to "ogg",
    "audio/mp4" to "m4a",
    "audio/x-m4a" to "m4a",
    "audio/aac" to "aac",
    "audio/flac" to "flac",
    "audio/webm" to "webm",
    "video/mp4" to "mp4",
    "video/webm" to "webm",
    "video/quicktime" to "mov",
    "video/ogg" to "ogv",
    "video/x-matroska" to "mkv",
    "application/msword" to "doc",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document" to "docx",
    "application/vnd.ms-excel" to "xls",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" to "xlsx",
    "application/vnd.ms-powerpoint" to "ppt",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation" to "pptx",
    "application/vnd.oasis.opendocument.text" to "odt",
    "application/vnd.oasis.opendocument.spreadsheet" to "ods",
    "application/vnd.oasis.opendocument.presentation" to "odp",
    "application/rtf" to "rtf",
    "text/rtf" to "rtf",
    "application/wasm" to "wasm",
)

private val extensionMimeTypes: Map<String, String> = mapOf(
    "html" to "text/html",
    "htm" to "text/html",
    "pdf" to "application/pdf",
    "png" to "image/png",
    "jpg" to "image/jpeg",
    "jpeg" to "image/jpeg",
    "gif" to "image/gif",
    "webp" to "image/webp",
    "avif" to "image/avif",
    "bmp" to "image/bmp",
    "svg" to "image/svg+xml",
    "ico" to "image/x-icon",
    "txt" to "text/plain",
    "md" to "text/markdown",
    "markdown" to "text/markdown",
    "csv" to "text/csv",
    "tsv" to "text/tab-separated-values",
    "css" to "text/css",
    "js" to "text/javascript",
    "mjs" to "text/javascript",
    "json" to "application/json",
    "xml" to "application/xml",
    "zip" to "application/zip",
    "gz" to "application/gzip",
    "mp3" to "audio/mpeg",
    "wav" to "audio/wav",
    "ogg" to "audio/ogg",
    "m4a" to "audio/mp4",
    "aac" to "audio/aac",
    "flac" to "audio/flac",
    "mp4" to "video/mp4",
    "webm" to "video/webm",
    "mov" to "video/quicktime",
    "ogv" to "video/ogg",
    "mkv" to "video/x-matroska",
    "doc" to "application/msword",
    "docx" to "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "xls" to "application/vnd.ms-excel",
    "xlsx" to "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "ppt" to "application/vnd.ms-powerpoint",
    "pptx" to "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "odt" to "application/vnd.oasis.opendocument.text",
    "ods" to "application/vnd.oasis.opendocument.spreadsheet",
    "odp" to "application/vnd.oasis.opendocument.presentation",
    "rtf" to "application/rtf",
    "wasm" to "application/wasm",
)

private val validExtensionRegex = Regex("^[a-z0-9]{1,10}$", RegexOption.IGNORE_CASE)
private val asciiLetterRegex = Regex("[a-z]", RegexOption.IGNORE_CASE)
private val mimeTypeRegex = Regex("^[a-z0-9.+-]+/[a-z0-9.+-]+$")

private fun validExtension(name: String): String {
    val dot = name.lastIndexOf('.')
    if (dot <= 0 || dot >= name.length - 1) return ""
    val ext = name.substring(dot + 1)
    return if (validExtensionRegex.matches(ext) && asciiLetterRegex.containsMatchIn(ext)) {
        ext.lowercase(java.util.Locale.ROOT)
    } else {
        ""
    }
}

private fun normalizeMimeType(mediaType: String): String {
    val base = mediaType.substringBefore(';').trim().lowercase(java.util.Locale.ROOT)
    return if (mimeTypeRegex.matches(base)) base else ""
}

/**
 * The name to give the document renderer, which goes by the extension alone: [name], with the extension of [mediaType] added
 * when its own is not that of a document ("Invoice", "Report v1.2"). Mirrors what the web preview does.
 */
fun documentName(name: String, mediaType: String): String {
    val own = byExtension[name.substringAfterLast('.', "").lowercase()]
    if (own == PreviewKind.Pdf || own == PreviewKind.Office) return name
    val ext = mediaTypeExtensions[normalizeMimeType(mediaType)] ?: return name
    return "$name.$ext"
}

/** Ensures a suggested download filename carries an extension matching [mediaType]. Mirrors `downloadFilename` in `@rei/protocol`. */
fun downloadFilename(name: String, mediaType: String): String {
    val trimmed = name.trim().ifEmpty { "file" }
    if (validExtension(trimmed).isNotEmpty()) return trimmed
    val ext = mediaTypeExtensions[normalizeMimeType(mediaType)] ?: return trimmed
    val stem = trimmed.trimEnd('.').ifEmpty { trimmed }
    val maxStem = maxOf(1, 240 - ext.length - 1)
    return "${stem.take(maxStem)}.$ext"
}

/**
 * MIME type for `ACTION_CREATE_DOCUMENT`. Uses the filename extension when known, and the wildcard
 * type for extensions without a canonical mapping (such as `.ts` or `.yaml`) so Android's document
 * provider does not append `.txt` or `.bin` on a mismatch.
 */
fun downloadMimeType(fileName: String, mediaType: String): String {
    val ext = validExtension(fileName)
    if (ext.isNotEmpty()) return extensionMimeTypes[ext] ?: "*/*"
    val normalized = normalizeMimeType(mediaType)
    return normalized.takeIf { it.isNotEmpty() && it != "application/octet-stream" } ?: "*/*"
}
