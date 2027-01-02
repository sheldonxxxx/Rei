package dev.rei.android.feature.chat

import androidx.compose.runtime.Immutable
import dev.rei.android.data.ReiApi
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString.Companion.toByteString

enum class VoiceStatus {
    Idle,
    Connecting,
    Listening,
    Finalizing,
}

enum class VoiceEngineMode {
    Server,
    OnDevice,
}

@Immutable
data class VoiceUiState(
    val status: VoiceStatus = VoiceStatus.Idle,
    val streaming: Boolean = true,
    val interimText: String = "",
    val level: Float = 0f,
    val elapsedMs: Int = 0,
    val error: String? = null,
    val keepablePreview: String? = null,
    val notice: String? = null,
) {
    val active: Boolean get() = status != VoiceStatus.Idle
}

/**
 * Manages one push-to-start -> live preview -> push-to-stop dictation session against either `/api/voice/transcribe`
 * ([VoiceEngineMode.Server]) or Android's on-device `SpeechRecognizer` ([VoiceEngineMode.OnDevice]).
 */
class VoiceSession(
    private val api: ReiApi,
    private val sessionId: String?,
    private val scope: CoroutineScope,
    private val onFinal: (String) -> Unit,
    private val startCapture: VoiceCaptureStarter,
    private val startLocal: LocalVoiceStarter,
    private val softLimitMs: Long = SOFT_LIMIT_MS,
    private val hardLimitMs: Long = HARD_LIMIT_MS,
    private val clockMs: () -> Long = System::currentTimeMillis,
) {
    var engine: VoiceEngineMode = VoiceEngineMode.Server
    var language: String = ""
    var vocabulary: List<String> = emptyList()

    private val mutableState = MutableStateFlow(VoiceUiState())
    val state: StateFlow<VoiceUiState> = mutableState.asStateFlow()

    private val attempt = AtomicInteger(0)
    private var socket: WebSocket? = null
    private var capture: VoiceAudioCapture? = null
    private var localRecognizer: LocalVoiceRecognizer? = null
    private var timerJob: Job? = null
    private var startedAtMs: Long = 0L
    private var softWarned = false
    private var isReady = false
    private val pendingChunks = ArrayDeque<ByteArray>()

    fun start() {
        if (mutableState.value.status != VoiceStatus.Idle) return
        val myAttempt = attempt.incrementAndGet()
        isReady = false
        softWarned = false
        synchronized(pendingChunks) { pendingChunks.clear() }
        val prevLocal = localRecognizer
        localRecognizer = null
        if (prevLocal != null) {
            scope.launch { prevLocal.cancel() }
        }
        mutableState.value = VoiceUiState(status = VoiceStatus.Connecting)

        if (engine == VoiceEngineMode.OnDevice) {
            startOnDevice(myAttempt)
            return
        }

        scope.launch {
            val mic = try {
                startCapture { chunk, level ->
                    if (attempt.get() != myAttempt) return@startCapture
                    mutableState.update { it.copy(level = level) }
                    val ws = socket
                    if (isReady && ws != null) {
                        ws.send(chunk.toByteString())
                    } else {
                        synchronized(pendingChunks) {
                            if (pendingChunks.size < MAX_PENDING_CHUNKS) {
                                pendingChunks.addLast(chunk)
                            }
                        }
                    }
                }
            } catch (error: Exception) {
                if (attempt.get() != myAttempt) return@launch
                mutableState.value = VoiceUiState(error = error.message ?: "Could not start the microphone.")
                return@launch
            }
            if (attempt.get() != myAttempt) {
                mic.stop()
                return@launch
            }
            capture = mic
            openSocket(myAttempt)
        }
    }

    private fun startOnDevice(myAttempt: Int) {
        scope.launch {
            val recognizer = try {
                startLocal(
                    language,
                    vocabulary,
                    { statusNotice ->
                        if (attempt.get() == myAttempt) {
                            mutableState.update { it.copy(notice = statusNotice) }
                        }
                    },
                    { preview ->
                        if (attempt.get() == myAttempt) {
                            mutableState.update { it.copy(interimText = preview) }
                        }
                    },
                    { level ->
                        if (attempt.get() == myAttempt) {
                            mutableState.update { it.copy(level = level) }
                        }
                    },
                )
            } catch (error: Exception) {
                if (attempt.get() != myAttempt) return@launch
                fail(error.message ?: "Could not start on-device speech recognition.", myAttempt)
                return@launch
            }
            if (attempt.get() != myAttempt) {
                recognizer.cancel()
                return@launch
            }
            localRecognizer = recognizer
            isReady = true
            startedAtMs = clockMs()
            mutableState.update {
                it.copy(status = VoiceStatus.Listening, streaming = true, notice = null)
            }
            startTimer(myAttempt)
        }
    }

    private fun openSocket(myAttempt: Int) {
        val listener = object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                if (attempt.get() != myAttempt) {
                    webSocket.close(1000, null)
                    return
                }
                val sent = webSocket.send(VoiceWire.startPayload(sessionId))
                if (!sent) fail("Could not connect to voice transcription.", myAttempt)
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                if (attempt.get() != myAttempt) return
                when (val event = VoiceWire.decode(text) ?: return) {
                    is VoiceServerEvent.Ready -> {
                        isReady = true
                        startedAtMs = clockMs()
                        mutableState.update {
                            it.copy(status = VoiceStatus.Listening, streaming = event.streaming)
                        }
                        val queued = synchronized(pendingChunks) {
                            pendingChunks.toList().also { pendingChunks.clear() }
                        }
                        for (chunk in queued) {
                            webSocket.send(chunk.toByteString())
                        }
                        startTimer(myAttempt)
                    }
                    is VoiceServerEvent.Interim -> {
                        mutableState.update { it.copy(interimText = event.text) }
                    }
                    is VoiceServerEvent.Final -> {
                        resetToIdle(sendCancel = false)
                        if (event.text.trim().isNotEmpty()) {
                            onFinal(event.text)
                        }
                    }
                    is VoiceServerEvent.Error -> {
                        fail(event.message, myAttempt)
                    }
                }
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(code, null)
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                if (attempt.get() != myAttempt) return
                val message = if (code == VoiceWire.CLOSE_DENIED) {
                    "Sign in again to use voice input."
                } else {
                    "Voice transcription stopped unexpectedly."
                }
                fail(message, myAttempt)
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                if (attempt.get() != myAttempt) return
                val message = if (response?.code == 401 || response?.code == 403) {
                    "Sign in again to use voice input."
                } else {
                    "Voice transcription stopped unexpectedly."
                }
                fail(message, myAttempt)
            }
        }
        socket = api.websocket(listOf("api", "voice", "transcribe"), listener)
    }

    fun stop() {
        val status = mutableState.value.status
        if (status != VoiceStatus.Listening && status != VoiceStatus.Connecting) return
        val myAttempt = attempt.get()
        stopMicAndTimer()
        if (engine == VoiceEngineMode.OnDevice) {
            val recognizer = localRecognizer
            if (recognizer != null) {
                mutableState.update { it.copy(status = VoiceStatus.Finalizing) }
                scope.launch {
                    try {
                        val finalText = recognizer.finish()
                        if (attempt.get() != myAttempt) return@launch
                        localRecognizer = null
                        resetToIdle(sendCancel = false)
                        if (finalText.trim().isNotEmpty()) {
                            onFinal(finalText)
                        }
                    } catch (error: Exception) {
                        if (attempt.get() != myAttempt) return@launch
                        localRecognizer = null
                        fail(error.message ?: "On-device recognition failed.", myAttempt)
                    }
                }
            } else {
                val preview = mutableState.value.interimText.trim()
                resetToIdle(sendCancel = false)
                if (preview.isNotEmpty()) {
                    mutableState.value = VoiceUiState(
                        error = "On-device recognition stopped before finalizing.",
                        keepablePreview = preview,
                    )
                }
            }
            return
        }
        val ws = socket
        if (ws == null) {
            val preview = mutableState.value.interimText.trim()
            resetToIdle(sendCancel = false)
            if (preview.isNotEmpty()) {
                mutableState.value = VoiceUiState(
                    error = "Connection closed before finalizing.",
                    keepablePreview = preview,
                )
            }
            return
        }
        mutableState.update { it.copy(status = VoiceStatus.Finalizing) }
        if (!ws.send(VoiceWire.STOP_PAYLOAD)) {
            fail("Could not finish dictation.", myAttempt)
        }
    }

    fun cancel() {
        resetToIdle(sendCancel = true)
    }

    fun keepPreview() {
        val preview = mutableState.value.keepablePreview?.trim().orEmpty()
        mutableState.update { it.copy(error = null, keepablePreview = null) }
        if (preview.isNotEmpty()) onFinal(preview)
    }

    fun clearError() {
        mutableState.update { it.copy(error = null, keepablePreview = null) }
    }

    fun teardown() {
        resetToIdle(sendCancel = true)
    }

    private fun startTimer(myAttempt: Int) {
        timerJob?.cancel()
        timerJob = scope.launch {
            while (isActive && attempt.get() == myAttempt) {
                delay(250)
                if (attempt.get() != myAttempt) return@launch
                val ms = (clockMs() - startedAtMs).coerceAtLeast(0L)
                mutableState.update { it.copy(elapsedMs = ms.toInt()) }
                if (ms >= softLimitMs && !softWarned) {
                    softWarned = true
                    mutableState.update { it.copy(notice = "30 seconds left for this voice clip.") }
                }
                if (ms >= hardLimitMs) {
                    stop()
                    return@launch
                }
            }
        }
    }

    private fun stopMicAndTimer() {
        capture?.stop()
        capture = null
        timerJob?.cancel()
        timerJob = null
        mutableState.update { it.copy(level = 0f) }
    }

    private fun fail(message: String, myAttempt: Int) {
        if (attempt.get() != myAttempt) return
        val preview = mutableState.value.interimText.trim()
        resetToIdle(sendCancel = false)
        mutableState.value = VoiceUiState(
            error = message,
            keepablePreview = preview.ifEmpty { null },
        )
    }

    private fun resetToIdle(sendCancel: Boolean) {
        attempt.incrementAndGet()
        stopMicAndTimer()
        val ws = socket
        socket = null
        val local = localRecognizer
        localRecognizer = null
        if (local != null) {
            scope.launch { local.cancel() }
        }
        isReady = false
        synchronized(pendingChunks) { pendingChunks.clear() }
        if (ws != null) {
            if (sendCancel) ws.send(VoiceWire.CANCEL_PAYLOAD)
            ws.close(1000, null)
        }
        mutableState.value = VoiceUiState()
    }

    companion object {
        const val SOFT_LIMIT_MS = 9 * 60_000L + 30_000L
        const val HARD_LIMIT_MS = 10 * 60_000L
        const val MAX_PENDING_CHUNKS = 200
    }
}
