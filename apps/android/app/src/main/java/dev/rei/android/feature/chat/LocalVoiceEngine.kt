package dev.rei.android.feature.chat

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.speech.ModelDownloadListener
import android.speech.RecognitionListener
import android.speech.RecognitionSupport
import android.speech.RecognitionSupportCallback
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import androidx.annotation.RequiresApi
import androidx.annotation.StringRes
import androidx.core.content.ContextCompat
import dev.rei.android.R
import java.io.IOException
import java.util.Locale
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

enum class LocalVoiceAvailability(@StringRes val messageRes: Int) {
    Available(R.string.voice_local_available),
    RequiresNewerAndroid(R.string.voice_local_requires_android_12),
    Unavailable(R.string.voice_local_unavailable),
}

open class LocalVoiceException(message: String) : IOException(message) {
    class UnsupportedAndroid : LocalVoiceException("On-device speech recognition requires Android 12 or later.")
    class Unavailable : LocalVoiceException("On-device speech recognition is unavailable on this device.")
    class PermissionDenied : LocalVoiceException("Microphone permission was denied. Enable it for Rei in system settings.")
    class Failed(detail: String) : LocalVoiceException(detail)
}

interface LocalVoiceRecognizer {
    suspend fun finish(): String
    suspend fun cancel()
}

typealias LocalVoiceStarter = suspend (
    language: String,
    vocabulary: List<String>,
    onStatus: (String?) -> Unit,
    onInterim: (String) -> Unit,
    onLevel: (Float) -> Unit,
) -> LocalVoiceRecognizer

object LocalVoiceEngine {
    fun availability(context: Context): LocalVoiceAvailability {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
            return LocalVoiceAvailability.RequiresNewerAndroid
        }
        return if (runCatching { SpeechRecognizer.isOnDeviceRecognitionAvailable(context.applicationContext) }.getOrDefault(false)) {
            LocalVoiceAvailability.Available
        } else {
            LocalVoiceAvailability.Unavailable
        }
    }

    fun defaultStarter(context: Context): LocalVoiceStarter {
        val appContext = context.applicationContext
        return { language, vocabulary, onStatus, onInterim, onLevel ->
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
                throw LocalVoiceException.UnsupportedAndroid()
            }
            AndroidLocalVoiceRecognizer.start(
                context = appContext,
                language = language,
                vocabulary = vocabulary,
                onStatus = onStatus,
                onInterim = onInterim,
                onLevel = onLevel,
            )
        }
    }
}

/**
 * Continuous on-device dictation backed by Android 12+ [SpeechRecognizer.createOnDeviceSpeechRecognizer].
 * All [SpeechRecognizer] calls execute strictly on [Dispatchers.Main.immediate].
 */
@RequiresApi(Build.VERSION_CODES.S)
class AndroidLocalVoiceRecognizer private constructor(
    private val recognizer: SpeechRecognizer,
    private val intent: Intent,
    private val onInterim: (String) -> Unit,
    private val onLevel: (Float) -> Unit,
) : LocalVoiceRecognizer {

    private val buffer = LocalTranscriptBuffer()
    private var stopping = false
    private var closed = false
    private var finalWaiter: CompletableDeferred<Unit>? = null
    private var fatalError: String? = null

    private fun attachAndStart() {
        recognizer.setRecognitionListener(object : RecognitionListener {
            override fun onReadyForSpeech(params: Bundle?) = Unit
            override fun onBeginningOfSpeech() = Unit
            override fun onBufferReceived(buffer: ByteArray?) = Unit
            override fun onEndOfSpeech() = Unit
            override fun onEvent(eventType: Int, params: Bundle?) = Unit

            override fun onRmsChanged(rmsdB: Float) {
                if (closed) return
                // Typical Android rmsdB spans roughly -2 dB (quiet) to 10+ dB (loud speech).
                val normalized = ((rmsdB + 2f) / 12f).coerceIn(0f, 1f)
                onLevel(normalized)
            }

            override fun onPartialResults(partialResults: Bundle?) {
                if (closed) return
                val text = bestTranscript(partialResults) ?: return
                buffer.apply(text, isFinal = false)
                onInterim(buffer.previewText)
            }

            override fun onResults(results: Bundle?) {
                if (closed) return
                val text = bestTranscript(results)
                if (!text.isNullOrEmpty()) {
                    buffer.apply(text, isFinal = true)
                    onInterim(buffer.previewText)
                }
                if (stopping) {
                    finalWaiter?.complete(Unit)
                } else {
                    restartQuietly()
                }
            }

            override fun onError(error: Int) {
                if (closed) return
                if (stopping) {
                    finalWaiter?.complete(Unit)
                    return
                }
                when (error) {
                    SpeechRecognizer.ERROR_NO_MATCH,
                    SpeechRecognizer.ERROR_SPEECH_TIMEOUT,
                    -> restartQuietly()
                    SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> {
                        fatalError = "Microphone permission was denied. Enable it for Rei in system settings."
                        finalWaiter?.complete(Unit)
                    }
                    else -> {
                        fatalError = speechErrorMessage(error)
                        finalWaiter?.complete(Unit)
                    }
                }
            }
        })
        startListeningQuietly()
    }

    private fun startListeningQuietly() {
        if (closed || stopping) return
        runCatching { recognizer.startListening(intent) }.onFailure { err ->
            fatalError = err.message ?: "Could not start on-device speech recognition."
            finalWaiter?.complete(Unit)
        }
    }

    private fun restartQuietly() {
        if (closed || stopping) return
        // Re-arm after an utterance ends so dictation keeps going until the user taps Stop.
        startListeningQuietly()
    }

    override suspend fun finish(): String = withContext(Dispatchers.Main.immediate) {
        if (closed) return@withContext buffer.finalText
        stopping = true
        val waiter = CompletableDeferred<Unit>()
        finalWaiter = waiter
        runCatching { recognizer.stopListening() }
        withTimeoutOrNull(FINAL_WAIT_MS) { waiter.await() }
        finalWaiter = null
        val text = buffer.finalText
        val err = fatalError
        destroyInternal()
        if (text.isEmpty() && err != null) {
            throw LocalVoiceException.Failed(err)
        }
        text
    }

    override suspend fun cancel() = withContext(Dispatchers.Main.immediate) {
        if (closed) return@withContext
        stopping = true
        finalWaiter?.complete(Unit)
        finalWaiter = null
        runCatching { recognizer.cancel() }
        destroyInternal()
    }

    private fun destroyInternal() {
        if (closed) return
        closed = true
        runCatching { recognizer.destroy() }
    }

    companion object {
        private const val SUPPORT_CHECK_TIMEOUT_MS = 3_000L
        private const val DOWNLOAD_TIMEOUT_MS = 45_000L
        private const val FINAL_WAIT_MS = 1_800L

        suspend fun start(
            context: Context,
            language: String,
            vocabulary: List<String>,
            onStatus: (String?) -> Unit,
            onInterim: (String) -> Unit,
            onLevel: (Float) -> Unit,
        ): AndroidLocalVoiceRecognizer {
            val granted = ContextCompat.checkSelfPermission(
                context,
                Manifest.permission.RECORD_AUDIO,
            ) == PackageManager.PERMISSION_GRANTED
            if (!granted) throw LocalVoiceException.PermissionDenied()

            if (!runCatching { SpeechRecognizer.isOnDeviceRecognitionAvailable(context) }.getOrDefault(false)) {
                throw LocalVoiceException.Unavailable()
            }

            val intent = buildIntent(context, language, vocabulary)
            return withContext(Dispatchers.Main.immediate) {
                val recognizer = runCatching {
                    SpeechRecognizer.createOnDeviceSpeechRecognizer(context)
                }.getOrElse {
                    throw LocalVoiceException.Unavailable()
                }
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    ensureLanguageModel(context, recognizer, intent, language, onStatus)
                }
                val session = AndroidLocalVoiceRecognizer(recognizer, intent, onInterim, onLevel)
                session.attachAndStart()
                session
            }
        }

        private fun buildIntent(context: Context, language: String, vocabulary: List<String>): Intent =
            Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
                putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
                putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, context.packageName)
                putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
                putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true)
                val trimmedLang = language.trim()
                if (trimmedLang.isNotEmpty()) {
                    putExtra(RecognizerIntent.EXTRA_LANGUAGE, trimmedLang)
                }
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    putExtra(
                        RecognizerIntent.EXTRA_ENABLE_FORMATTING,
                        RecognizerIntent.FORMATTING_OPTIMIZE_QUALITY,
                    )
                    val cleanVocab = vocabulary.map { it.trim() }.filter { it.isNotEmpty() }.take(200)
                    if (cleanVocab.isNotEmpty()) {
                        putStringArrayListExtra(RecognizerIntent.EXTRA_BIASING_STRINGS, ArrayList(cleanVocab))
                    }
                }
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE && trimmedLang.isEmpty()) {
                    putExtra(RecognizerIntent.EXTRA_ENABLE_LANGUAGE_DETECTION, true)
                    putExtra(
                        RecognizerIntent.EXTRA_ENABLE_LANGUAGE_SWITCH,
                        RecognizerIntent.LANGUAGE_SWITCH_BALANCED,
                    )
                }
            }

        @RequiresApi(Build.VERSION_CODES.TIRAMISU)
        private suspend fun ensureLanguageModel(
            context: Context,
            recognizer: SpeechRecognizer,
            intent: Intent,
            language: String,
            onStatus: (String?) -> Unit,
        ) {
            val targetTag = language.trim().ifEmpty { Locale.getDefault().toLanguageTag() }
            if (targetTag.isEmpty()) return
            val supportDeferred = CompletableDeferred<RecognitionSupport?>()
            val executor = ContextCompat.getMainExecutor(context)
            runCatching {
                recognizer.checkRecognitionSupport(
                    intent,
                    executor,
                    object : RecognitionSupportCallback {
                        override fun onSupportResult(recognitionSupport: RecognitionSupport) {
                            supportDeferred.complete(recognitionSupport)
                        }

                        override fun onError(error: Int) {
                            supportDeferred.complete(null)
                        }
                    },
                )
            }.onFailure {
                supportDeferred.complete(null)
            }
            val support = withTimeoutOrNull(SUPPORT_CHECK_TIMEOUT_MS) { supportDeferred.await() } ?: return
            if (matchesAnyLocale(targetTag, support.installedOnDeviceLanguages)) return
            val downloadable = matchesAnyLocale(targetTag, support.supportedOnDeviceLanguages) ||
                matchesAnyLocale(targetTag, support.pendingOnDeviceLanguages)
            if (!downloadable) return

            onStatus("Downloading speech model…")
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                val downloadDeferred = CompletableDeferred<Unit>()
                runCatching {
                    recognizer.triggerModelDownload(
                        intent,
                        executor,
                        object : ModelDownloadListener {
                            override fun onProgress(completedPercent: Int) = Unit
                            override fun onSuccess() {
                                downloadDeferred.complete(Unit)
                            }
                            override fun onScheduled() {
                                downloadDeferred.complete(Unit)
                            }
                            override fun onError(error: Int) {
                                downloadDeferred.complete(Unit)
                            }
                        },
                    )
                }.onFailure {
                    downloadDeferred.complete(Unit)
                }
                withTimeoutOrNull(DOWNLOAD_TIMEOUT_MS) { downloadDeferred.await() }
            } else {
                runCatching { recognizer.triggerModelDownload(intent) }
            }
            onStatus(null)
        }

        private fun matchesAnyLocale(targetTag: String, candidates: List<String>): Boolean {
            val target = Locale.forLanguageTag(targetTag.replace('_', '-'))
            val targetKey = target.toLanguageTag().lowercase(Locale.ROOT)
            val targetLang = target.language.lowercase(Locale.ROOT)
            return candidates.any { raw ->
                val norm = raw.replace('_', '-').lowercase(Locale.ROOT)
                norm == targetKey || (targetLang.isNotEmpty() && Locale.forLanguageTag(norm).language.lowercase(Locale.ROOT) == targetLang && target.country.isEmpty())
            }
        }

        private fun bestTranscript(bundle: Bundle?): String? {
            val matches = bundle?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
            return matches?.firstOrNull()?.takeIf { it.isNotBlank() }
        }

        private fun speechErrorMessage(error: Int): String = when (error) {
            SpeechRecognizer.ERROR_AUDIO -> "Audio recording error."
            SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED -> "This language is not supported for on-device speech recognition."
            SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE -> "The speech model for this language is not downloaded yet."
            SpeechRecognizer.ERROR_NETWORK, SpeechRecognizer.ERROR_NETWORK_TIMEOUT -> "Speech recognition could not reach the service."
            SpeechRecognizer.ERROR_RECOGNIZER_BUSY -> "Speech recognition is busy. Try again."
            SpeechRecognizer.ERROR_SERVER, SpeechRecognizer.ERROR_SERVER_DISCONNECTED -> "Speech recognition service disconnected."
            SpeechRecognizer.ERROR_TOO_MANY_REQUESTS -> "Too many speech requests. Wait a moment and try again."
            else -> "Speech recognition failed."
        }
    }
}
