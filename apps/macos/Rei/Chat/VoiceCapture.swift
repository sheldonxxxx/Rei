@preconcurrency import AVFoundation
import Foundation

protocol VoiceAudioCapture: Sendable {
  func stop()
}

typealias VoiceCaptureStarter = @Sendable (
  @escaping @Sendable (Data, Double) -> Void
) async throws -> any VoiceAudioCapture

enum VoiceCaptureError: LocalizedError, Sendable {
  case permissionDenied
  case noMicrophone
  case failed(String)

  var errorDescription: String? {
    switch self {
    case .permissionDenied:
      "Microphone permission was denied. Enable it for Rei in System Settings → Privacy & Security → Microphone."
    case .noMicrophone:
      "No microphone was found on this Mac."
    case .failed(let message):
      message
    }
  }
}

/// Captures live microphone audio with `AVAudioEngine`, resampling to 16 kHz mono Int16LE PCM in 100 ms chunks.
final class LiveVoiceCapture: VoiceAudioCapture, @unchecked Sendable {
  private let lock = NSLock()
  private let engine: AVAudioEngine
  private var stopped = false

  private init(engine: AVAudioEngine) {
    self.engine = engine
  }

  func stop() {
    lock.lock()
    let shouldStop = !stopped
    stopped = true
    lock.unlock()
    guard shouldStop else { return }
    engine.inputNode.removeTap(onBus: 0)
    engine.stop()
    engine.reset()
  }

  static func start(
    onChunk: @escaping @Sendable (Data, Double) -> Void
  ) async throws -> any VoiceAudioCapture {
    switch AVCaptureDevice.authorizationStatus(for: .audio) {
    case .authorized:
      break
    case .notDetermined:
      let granted = await AVCaptureDevice.requestAccess(for: .audio)
      if !granted { throw VoiceCaptureError.permissionDenied }
    case .denied, .restricted:
      throw VoiceCaptureError.permissionDenied
    @unknown default:
      throw VoiceCaptureError.permissionDenied
    }

    let engine = AVAudioEngine()
    let input = engine.inputNode
    let inputFormat = input.outputFormat(forBus: 0)
    guard inputFormat.sampleRate > 0, inputFormat.channelCount > 0 else {
      throw VoiceCaptureError.noMicrophone
    }
    guard
      let targetFormat = AVAudioFormat(
        commonFormat: .pcmFormatInt16,
        sampleRate: Double(VoiceWire.sampleRate),
        channels: AVAudioChannelCount(VoiceWire.channels),
        interleaved: true
      ),
      let converter = AVAudioConverter(from: inputFormat, to: targetFormat)
    else {
      throw VoiceCaptureError.failed("Could not configure microphone audio conversion.")
    }

    final class TapState: @unchecked Sendable {
      let lock = NSLock()
      var accumulator = VoicePcmAccumulator()
    }
    let state = TapState()
    let ratio = Double(VoiceWire.sampleRate) / inputFormat.sampleRate

    input.installTap(onBus: 0, bufferSize: 4096, format: inputFormat) { buffer, _ in
      let frameCapacity = AVAudioFrameCount(Double(buffer.frameLength) * ratio + 32)
      guard let converted = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: max(64, frameCapacity)) else {
        return
      }
      var supplied = false
      var conversionError: NSError?
      let status = converter.convert(to: converted, error: &conversionError) { _, outStatus in
        if supplied {
          outStatus.pointee = .noDataNow
          return nil
        }
        supplied = true
        outStatus.pointee = .haveData
        return buffer
      }
      guard status != .error, conversionError == nil, converted.frameLength > 0,
        let channel = converted.int16ChannelData?[0]
      else { return }
      let byteCount = Int(converted.frameLength) * 2
      let data = Data(bytes: channel, count: byteCount)
      state.lock.lock()
      let chunks = state.accumulator.append(data)
      state.lock.unlock()
      for item in chunks {
        onChunk(item.data, item.level)
      }
    }

    do {
      engine.prepare()
      try engine.start()
      return LiveVoiceCapture(engine: engine)
    } catch {
      input.removeTap(onBus: 0)
      engine.stop()
      throw VoiceCaptureError.failed("Could not start microphone capture: \(error.localizedDescription)")
    }
  }
}
