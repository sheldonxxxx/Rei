package dev.rei.android.feature.chat

import dev.rei.android.data.MessageMention
import dev.rei.android.data.editMentions
import dev.rei.android.data.objects
import dev.rei.android.data.optionalString
import kotlin.math.min
import kotlin.math.sqrt
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

/** Wire protocol constants and JSON encoding/decoding for `/api/voice/transcribe`. */
object VoiceWire {
    const val SAMPLE_RATE = 16_000
    const val CHANNELS = 1
    /** 100 ms of 16 kHz mono 16-bit signed little-endian PCM. */
    const val CHUNK_BYTES = 3_200
    const val CLOSE_DENIED = 4401

    const val STOP_PAYLOAD = """{"type":"stop"}"""
    const val CANCEL_PAYLOAD = """{"type":"cancel"}"""

    private val json = Json { ignoreUnknownKeys = true }

    fun startPayload(sessionId: String?): String = buildJsonObject {
        put("type", "start")
        put("sampleRate", SAMPLE_RATE)
        put("channels", CHANNELS)
        put("encoding", "pcm_s16le")
        if (!sessionId.isNullOrEmpty()) put("sessionId", sessionId)
    }.toString()

    fun decode(raw: String): VoiceServerEvent? {
        val obj = runCatching { json.parseToJsonElement(raw) as? JsonObject }.getOrNull() ?: return null
        return when (obj.optionalString("type")) {
            "ready" -> {
                val provider = obj.optionalString("provider") ?: return null
                val model = obj.optionalString("model") ?: return null
                val streaming = obj["streaming"]?.jsonPrimitive?.booleanOrNull ?: return null
                val mode = obj.optionalString("mode") ?: return null
                VoiceServerEvent.Ready(provider, model, streaming, mode)
            }
            "interim" -> {
                val text = (obj["text"] as? JsonPrimitive)?.takeIf { it.isString }?.content ?: return null
                VoiceServerEvent.Interim(text)
            }
            "final" -> {
                val text = (obj["text"] as? JsonPrimitive)?.takeIf { it.isString }?.content ?: return null
                val language = obj.optionalString("language")?.takeIf { it.isNotEmpty() }
                val durationMs = obj["durationMs"]?.jsonPrimitive?.intOrNull ?: 0
                VoiceServerEvent.Final(text, language, durationMs)
            }
            "error" -> {
                val code = obj.optionalString("code") ?: return null
                val message = obj.optionalString("message") ?: return null
                val retryable = obj["retryable"]?.jsonPrimitive?.booleanOrNull ?: false
                VoiceServerEvent.Error(code, message, retryable)
            }
            else -> null
        }
    }

    fun formatElapsed(ms: Int): String {
        val totalSeconds = (ms / 1000).coerceAtLeast(0)
        val minutes = totalSeconds / 60
        val seconds = totalSeconds % 60
        return "$minutes:${seconds.toString().padStart(2, '0')}"
    }
}

sealed interface VoiceServerEvent {
    data class Ready(val provider: String, val model: String, val streaming: Boolean, val mode: String) : VoiceServerEvent
    data class Interim(val text: String) : VoiceServerEvent
    data class Final(val text: String, val language: String?, val durationMs: Int) : VoiceServerEvent
    data class Error(val code: String, val message: String, val retryable: Boolean) : VoiceServerEvent
}

data class PcmChunk(val data: ByteArray, val level: Float) {
    override fun equals(other: Any?): Boolean {
        if (this === other) return true
        if (other !is PcmChunk) return false
        return level == other.level && data.contentEquals(other.data)
    }

    override fun hashCode(): Int = 31 * data.contentHashCode() + level.hashCode()
}

/** Buffers arbitrary-sized Int16LE PCM slabs and emits fixed 100 ms chunks with normalized RMS levels (0f..1f). */
class VoicePcmAccumulator(val chunkBytes: Int = VoiceWire.CHUNK_BYTES) {
    private var buffer = ByteArray(0)

    fun append(pcm: ByteArray): List<PcmChunk> {
        if (pcm.isEmpty()) return emptyList()
        buffer += pcm
        val out = ArrayList<PcmChunk>(buffer.size / chunkBytes + 1)
        var offset = 0
        while (buffer.size - offset >= chunkBytes) {
            val chunk = buffer.copyOfRange(offset, offset + chunkBytes)
            out += PcmChunk(chunk, normalizedLevel(chunk))
            offset += chunkBytes
        }
        if (offset > 0) {
            buffer = if (offset == buffer.size) ByteArray(0) else buffer.copyOfRange(offset, buffer.size)
        }
        return out
    }

    fun flush(): PcmChunk? {
        if (buffer.isEmpty()) return null
        val alignedSize = buffer.size and 1.inv()
        buffer = if (alignedSize == 0) {
            buffer = ByteArray(0)
            return null
        } else {
            val chunk = buffer.copyOfRange(0, alignedSize)
            buffer = ByteArray(0)
            return PcmChunk(chunk, normalizedLevel(chunk))
        }
    }

    companion object {
        fun normalizedLevel(pcm16LE: ByteArray): Float {
            val sampleCount = pcm16LE.size / 2
            if (sampleCount <= 0) return 0f
            var sumSq = 0.0
            var i = 0
            while (i < sampleCount) {
                val lo = pcm16LE[i * 2].toInt() and 0xFF
                val hi = pcm16LE[i * 2 + 1].toInt() shl 8
                val sample = (lo or hi).toShort()
                val norm = sample.toDouble() / 32768.0
                sumSq += norm * norm
                i++
            }
            val rms = sqrt(sumSq / sampleCount)
            return min(1.0, rms * 3.5).toFloat()
        }
    }
}

/** Accumulates finalized and volatile segments from local on-device speech recognition. */
class LocalTranscriptBuffer {
    private val finalized = mutableListOf<String>()
    var volatileSegment: String = ""
        private set

    val finalizedSegments: List<String> get() = finalized.toList()

    fun apply(text: String, isFinal: Boolean) {
        val trimmed = text.trim()
        if (isFinal) {
            if (trimmed.isNotEmpty()) finalized += trimmed
            volatileSegment = ""
        } else {
            volatileSegment = trimmed
        }
    }

    val previewText: String
        get() {
            val parts = if (volatileSegment.isEmpty()) finalized else finalized + volatileSegment
            return joinSegments(parts)
        }

    val finalText: String
        get() {
            val committed = joinSegments(finalized)
            return committed.ifEmpty { previewText }
        }

    companion object {
        fun joinSegments(segments: List<String>): String {
            val nonEmpty = segments.filter { it.isNotEmpty() }
            if (nonEmpty.isEmpty()) return ""
            val sb = StringBuilder(nonEmpty[0])
            for (i in 1 until nonEmpty.size) {
                val next = nonEmpty[i]
                val left = Character.codePointBefore(sb, sb.length)
                val right = Character.codePointAt(next, 0)
                if (!(isCjkOrFullwidth(left) && isCjkOrFullwidth(right))) {
                    sb.append(' ')
                }
                sb.append(next)
            }
            return sb.toString()
        }

        private fun isCjkOrFullwidth(cp: Int): Boolean =
            cp in 0x3000..0x303F ||  // CJK Symbols and Punctuation
                cp in 0x3040..0x30FF ||  // Hiragana & Katakana
                cp in 0x3400..0x4DBF ||  // CJK Unified Ideographs Extension A
                cp in 0x4E00..0x9FFF ||  // CJK Unified Ideographs
                cp in 0xF900..0xFAFF ||  // CJK Compatibility Ideographs
                cp in 0xFF00..0xFFEF ||  // Halfwidth and Fullwidth Forms
                cp in 0x20000..0x2EBEF   // CJK Unified Ideographs Extensions B-F
    }
}

data class VoiceSpliceResult(
    val inserted: String,
    val text: String,
    val mentions: List<MessageMention>,
    val cursor: Int,
)

/**
 * Inserts dictated text into an existing draft with smart boundary spaces, keeping mention ranges atomic and shifting
 * UTF-16 mention offsets to match the web and macOS clients.
 */
fun spliceVoiceText(
    draft: String,
    selectionStart: Int,
    selectionEnd: Int,
    spoken: String,
    mentions: List<MessageMention> = emptyList(),
): VoiceSpliceResult {
    val trimmed = spoken.trim()
    if (trimmed.isEmpty()) {
        val safeCursor = selectionEnd.coerceIn(0, draft.length)
        return VoiceSpliceResult("", draft, mentions, safeCursor)
    }
    var start = selectionStart.coerceIn(0, draft.length)
    var end = selectionEnd.coerceIn(start, draft.length)
    for (mention in mentions) {
        if ((start > mention.start && start < mention.end) || (start <= mention.start && end > mention.start)) {
            start = minOf(start, mention.start)
        }
        if ((end > mention.start && end < mention.end) || (start < mention.end && end >= mention.end)) {
            end = maxOf(end, mention.end)
        }
    }
    start = start.coerceIn(0, draft.length)
    end = end.coerceIn(start, draft.length)
    val before = draft.substring(0, start)
    val after = draft.substring(end)
    val needLead = before.isNotEmpty() && !before.last().isWhitespace()
    val needTrail = after.isNotEmpty() && !after.first().isWhitespace()
    val inserted = "${if (needLead) " " else ""}$trimmed${if (needTrail) " " else ""}"
    val nextText = draft.replaceRange(start, end, inserted)
    val nextMentions = editMentions(mentions, start, end, inserted.length)
    return VoiceSpliceResult(inserted, nextText, nextMentions, start + inserted.length)
}

data class VoiceModelOption(
    val id: String,
    val providerName: String,
    val model: String,
    val streaming: Boolean,
)

data class VoiceSettingsModel(
    val voiceModel: String? = null,
    val mode: String = "smart",
    val language: String = "",
    val vocabulary: List<String> = emptyList(),
    val autoSend: Boolean = false,
    val models: List<VoiceModelOption> = emptyList(),
)

fun parseVoiceSettings(obj: JsonObject): VoiceSettingsModel {
    val voiceModel = obj["voiceModel"]?.let { elem ->
        (elem as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.takeIf { it.isNotEmpty() }
    }
    val mode = if (obj.optionalString("mode") == "verbatim") "verbatim" else "smart"
    val language = obj.optionalString("language").orEmpty()
    val vocabulary = (obj["vocabulary"] as? JsonArray)?.mapNotNull { elem ->
        (elem as? JsonPrimitive)?.takeIf { it.isString }?.content?.takeIf { it.isNotBlank() }
    }.orEmpty()
    val autoSend = obj["autoSend"]?.jsonPrimitive?.booleanOrNull ?: false
    val models = obj.objects("models").mapNotNull { item ->
        val id = item.optionalString("id")?.takeIf { it.isNotEmpty() } ?: return@mapNotNull null
        VoiceModelOption(
            id = id,
            providerName = item.optionalString("providerName").orEmpty(),
            model = item.optionalString("model").orEmpty(),
            streaming = item["streaming"]?.jsonPrimitive?.booleanOrNull ?: false,
        )
    }
    return VoiceSettingsModel(
        voiceModel = voiceModel,
        mode = mode,
        language = language,
        vocabulary = vocabulary,
        autoSend = autoSend,
        models = models,
    )
}

fun voiceSettingsBody(
    voiceModel: String?,
    mode: String,
    language: String,
    vocabulary: List<String>,
    autoSend: Boolean,
): JsonObject = buildJsonObject {
    put("voiceModel", if (voiceModel.isNullOrBlank()) JsonNull else JsonPrimitive(voiceModel))
    put("mode", if (mode == "verbatim") "verbatim" else "smart")
    put("language", language.trim())
    put("vocabulary", JsonArray(vocabulary.map { JsonPrimitive(it) }))
    put("autoSend", autoSend)
}
