package dev.rei.android.feature.chat

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import androidx.core.content.ContextCompat
import java.io.IOException
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

interface VoiceAudioCapture {
    fun stop()
}

typealias VoiceCaptureStarter = suspend (
    onChunk: (ByteArray, Float) -> Unit,
) -> VoiceAudioCapture

sealed class VoiceCaptureException(message: String) : IOException(message) {
    class PermissionDenied : VoiceCaptureException(
        "Microphone permission was denied. Enable it for Rei in system settings.",
    )

    class Unavailable(detail: String) : VoiceCaptureException(detail)
}

/** Captures live microphone audio with [AudioRecord] as 16 kHz mono Int16LE PCM in 100 ms chunks. */
class LiveVoiceCapture private constructor(
    private val record: AudioRecord,
    private val scope: CoroutineScope,
    private val readJob: Job,
    private val stopped: AtomicBoolean,
) : VoiceAudioCapture {

    override fun stop() {
        if (!stopped.compareAndSet(false, true)) return
        runCatching { record.stop() }
        readJob.cancel()
        runCatching { record.release() }
        scope.cancel()
    }

    companion object {
        @SuppressLint("MissingPermission")
        fun start(
            context: Context,
            onChunk: (ByteArray, Float) -> Unit,
        ): VoiceAudioCapture {
            val granted = ContextCompat.checkSelfPermission(
                context.applicationContext,
                Manifest.permission.RECORD_AUDIO,
            ) == PackageManager.PERMISSION_GRANTED
            if (!granted) throw VoiceCaptureException.PermissionDenied()

            val minBuf = AudioRecord.getMinBufferSize(
                VoiceWire.SAMPLE_RATE,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT,
            )
            if (minBuf <= 0) {
                throw VoiceCaptureException.Unavailable("No microphone recording configuration is available.")
            }
            val bufferBytes = maxOf(minBuf, VoiceWire.CHUNK_BYTES * 4)
            val record = openRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION, bufferBytes)
                ?: openRecord(MediaRecorder.AudioSource.MIC, bufferBytes)
                ?: throw VoiceCaptureException.Unavailable("Could not open the microphone.")

            val stopped = AtomicBoolean(false)
            val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
            try {
                record.startRecording()
            } catch (error: Exception) {
                runCatching { record.release() }
                scope.cancel()
                throw VoiceCaptureException.Unavailable(error.message ?: "Could not start recording.")
            }

            val accumulator = VoicePcmAccumulator(VoiceWire.CHUNK_BYTES)
            val readJob = scope.launch {
                val scratch = ByteArray(VoiceWire.CHUNK_BYTES)
                try {
                    while (isActive && !stopped.get()) {
                        val read = record.read(scratch, 0, scratch.size)
                        if (read > 0) {
                            val slice = if (read == scratch.size) scratch.copyOf() else scratch.copyOfRange(0, read)
                            for (chunk in accumulator.append(slice)) {
                                onChunk(chunk.data, chunk.level)
                            }
                        } else if (read == AudioRecord.ERROR_INVALID_OPERATION || read == AudioRecord.ERROR_BAD_VALUE) {
                            break
                        }
                    }
                    accumulator.flush()?.let { tail ->
                        onChunk(tail.data, tail.level)
                    }
                } finally {
                    if (stopped.compareAndSet(false, true)) {
                        runCatching { record.stop() }
                        runCatching { record.release() }
                    }
                }
            }
            return LiveVoiceCapture(record, scope, readJob, stopped)
        }

        @SuppressLint("MissingPermission")
        private fun openRecord(source: Int, bufferBytes: Int): AudioRecord? {
            val candidate = runCatching {
                AudioRecord(
                    source,
                    VoiceWire.SAMPLE_RATE,
                    AudioFormat.CHANNEL_IN_MONO,
                    AudioFormat.ENCODING_PCM_16BIT,
                    bufferBytes,
                )
            }.getOrNull() ?: return null
            return if (candidate.state == AudioRecord.STATE_INITIALIZED) candidate else {
                runCatching { candidate.release() }
                null
            }
        }
    }
}
