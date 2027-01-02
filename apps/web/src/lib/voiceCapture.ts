// Microphone capture helper: resamples browser audio to 16 kHz mono 16-bit signed little-endian PCM in 100 ms
// (1,600-sample / 3,200-byte) chunks using an AudioWorkletProcessor, reporting normalized RMS level for the meter.

export const VOICE_CAPTURE_SAMPLE_RATE = 16_000;
export const VOICE_CHUNK_SAMPLES = 1_600; // 100 ms at 16 kHz = 3,200 bytes

export type MicCaptureErrorCode = "insecure_context" | "permission_denied" | "no_microphone" | "unsupported" | "failed";

export class MicCaptureError extends Error {
  readonly code: MicCaptureErrorCode;
  constructor(code: MicCaptureErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export interface MicCaptureHandle {
  stop(): void;
}

// Self-contained worklet source loaded via Blob URL so Vite builds and CSP work without extra asset entries.
const WORKLET_SOURCE = `
class ReiVoiceProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.targetRate = ${VOICE_CAPTURE_SAMPLE_RATE};
    this.chunkSamples = ${VOICE_CHUNK_SAMPLES};
    this.pending = new Float32Array(0);
    this.out = new Int16Array(this.chunkSamples);
    this.outIndex = 0;
    this.sumSq = 0;
    this.energyCount = 0;
    this.ratio = sampleRate / this.targetRate;
    this.pos = 0;
  }
  process(inputs) {
    const channel = inputs[0]?.[0];
    if (!channel || channel.length === 0) return true;
    const merged = new Float32Array(this.pending.length + channel.length);
    merged.set(this.pending, 0);
    merged.set(channel, this.pending.length);
    let idx = this.pos;
    while (idx < merged.length - 1) {
      const i0 = Math.floor(idx);
      const frac = idx - i0;
      const sample = merged[i0] * (1 - frac) + merged[i0 + 1] * frac;
      const clamped = Math.max(-1, Math.min(1, sample));
      this.out[this.outIndex++] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
      this.sumSq += clamped * clamped;
      this.energyCount++;
      if (this.outIndex >= this.chunkSamples) {
        const rms = Math.sqrt(this.sumSq / Math.max(1, this.energyCount));
        const level = Math.min(1, rms * 3.5);
        const copy = new Int16Array(this.out);
        this.port.postMessage({ pcm: copy.buffer, level }, [copy.buffer]);
        this.outIndex = 0;
        this.sumSq = 0;
        this.energyCount = 0;
      }
      idx += this.ratio;
    }
    const consumed = Math.floor(idx);
    this.pos = idx - consumed;
    this.pending = merged.subarray(consumed);
    return true;
  }
}
registerProcessor("rei-voice-processor", ReiVoiceProcessor);
`;

function classifyMicError(cause: unknown): MicCaptureError {
  if (cause instanceof MicCaptureError) return cause;
  const name = cause instanceof Error ? cause.name : "";
  if (name === "NotAllowedError" || name === "PermissionDeniedError") {
    return new MicCaptureError(
      "permission_denied",
      "Microphone permission was denied. Allow microphone access in your browser and try again.",
    );
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError") {
    return new MicCaptureError("no_microphone", "No microphone was found on this device.");
  }
  return new MicCaptureError("failed", "Could not start microphone capture.");
}

/** Starts capturing 16 kHz mono Int16 PCM from the user's microphone. */
export async function startMicCapture(handlers: {
  onChunk: (pcm: ArrayBuffer) => void;
  onLevel: (level: number) => void;
}): Promise<MicCaptureHandle> {
  if (typeof window === "undefined" || !window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
    throw new MicCaptureError(
      "insecure_context",
      "Voice input requires HTTPS or localhost so the browser can access your microphone.",
    );
  }
  if (typeof AudioContext === "undefined" || typeof AudioWorkletNode === "undefined") {
    throw new MicCaptureError("unsupported", "This browser does not support live audio capture.");
  }

  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
  } catch (cause) {
    throw classifyMicError(cause);
  }

  let context: AudioContext | null = null;
  let blobUrl: string | null = null;
  let stopped = false;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    for (const track of stream.getTracks()) track.stop();
    if (context && context.state !== "closed") {
      void context.close().catch(() => {});
    }
    if (blobUrl) {
      URL.revokeObjectURL(blobUrl);
      blobUrl = null;
    }
  };

  try {
    context = new AudioContext();
    if (context.state === "suspended") await context.resume();
    blobUrl = URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: "text/javascript" }));
    await context.audioWorklet.addModule(blobUrl);
    if (stopped) {
      stop();
      return { stop };
    }
    const source = context.createMediaStreamSource(stream);
    const worklet = new AudioWorkletNode(context, "rei-voice-processor", {
      numberOfInputs: 1,
      numberOfOutputs: 0,
      channelCount: 1,
    });
    worklet.port.onmessage = (event: MessageEvent<{ pcm: ArrayBuffer; level: number }>) => {
      if (stopped) return;
      handlers.onLevel(event.data.level);
      handlers.onChunk(event.data.pcm);
    };
    source.connect(worklet);
    return { stop };
  } catch (cause) {
    stop();
    throw classifyMicError(cause);
  }
}
