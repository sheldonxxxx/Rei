package dev.rei.android.data

/** `file:<id>[@<version>]`, `page:<id>[#fragment]`, and `space:<id>`: references an agent can make into the Library, Knowledge and Spaces. */
sealed interface Reference {
    data class File(val id: String, val version: String) : Reference
    data class Page(val id: String, val fragment: String) : Reference
    data class Space(val id: String) : Reference
}

private val fileLink = Regex("^file:([A-Za-z0-9_-]+)(?:@([A-Za-z0-9_-]+))?$")
private val pageLink = Regex("^page:([A-Za-z0-9_-]+)(?:#(.*))?$")
private val spaceLink = Regex("^space:([A-Za-z0-9_-]+)$")

internal fun parseReference(url: String): Reference? {
    fileLink.matchEntire(url)?.let { return Reference.File(it.groupValues[1], it.groupValues[2]) }
    pageLink.matchEntire(url)?.let { return Reference.Page(it.groupValues[1], it.groupValues[2]) }
    spaceLink.matchEntire(url)?.let { return Reference.Space(it.groupValues[1]) }
    return null
}
