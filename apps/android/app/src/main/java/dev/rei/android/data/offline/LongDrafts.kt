package dev.rei.android.data.offline

import android.os.Bundle
import androidx.lifecycle.SavedStateHandle
import java.io.File
import java.util.UUID

/**
 * Keeps long unsaved text out of Android's saved state. The system stops the app when a screen saves more than about 1 MB,
 * and a page or a skill can be that long. Short text is saved as it is. Long text goes to a file in [dir], and the saved
 * state holds the file's name.
 */
class LongDrafts(private val dir: File) {
    /** What to save for [text]: the text itself, or the name of the file it was written to ([name]). */
    fun pack(name: String, text: String): String {
        if (text.length <= MaxSavedChars) return "=$text"
        dir.mkdirs()
        File(dir, name).writeText(text)
        return "@$name"
    }

    /** The text behind [packed]. Empty when its file is gone. */
    fun unpack(packed: String): String {
        if (!packed.startsWith("@")) return packed.removePrefix("=")
        return runCatching { File(dir, File(packed.drop(1)).name).readText() }.getOrDefault("")
    }

    fun remove(name: String) {
        File(dir, name).deleteQuietly()
    }

    companion object {
        const val MaxSavedChars = 30_000
        fun newName(): String = UUID.randomUUID().toString()
    }
}

/** One text a view model keeps in [handle] while it is being edited. Long text goes through [drafts] when the app is put away. */
internal class SavedText(private val handle: SavedStateHandle, private val key: String, private val drafts: LongDrafts?) {
    private val longKey = "${key}_long"
    private val restored: String? = drafts?.let { handle.get<Bundle>(longKey)?.getString(Packed) }
    private val name = restored?.removePrefix("@") ?: LongDrafts.newName()
    private var long: String? = restored?.let { drafts?.unpack(it) }

    init {
        if (drafts != null) handle.setSavedStateProvider(longKey) {
            Bundle().apply { long?.let { putString(Packed, drafts.pack(name, it)) } }
        }
    }

    var value: String?
        get() = long ?: handle.get<String>(key)
        set(next) {
            if (drafts != null && next != null && next.length > LongDrafts.MaxSavedChars) {
                long = next
                handle.remove<String>(key)
                return
            }
            if (long != null) drafts?.remove(name)
            long = null
            if (next == null) handle.remove<String>(key) else handle[key] = next
        }

    private companion object {
        const val Packed = "packed"
    }
}
