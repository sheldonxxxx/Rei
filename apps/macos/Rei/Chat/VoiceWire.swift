import Foundation

/// Wire protocol constants and JSON encoding/decoding for `/api/voice/transcribe` (Foundation-only for offline checks).
enum VoiceWire {
  static let sampleRate = 16_000
  static let channels = 1
  /// 100 ms of 16 kHz mono 16-bit signed little-endian PCM.
  static let chunkBytes = 3_200
  static let closeDenied = 4401

  static let stopPayload = #"{"type":"stop"}"#
  static let cancelPayload = #"{"type":"cancel"}"#

  enum ServerEvent: Equatable, Sendable {
    case ready(provider: String, model: String, streaming: Bool, mode: String)
    case interim(String)
    case final(text: String, language: String?, durationMs: Int)
    case error(code: String, message: String, retryable: Bool)
  }

  static func startPayload(sessionID: String?) -> String {
    var payload: [String: Any] = [
      "type": "start",
      "sampleRate": sampleRate,
      "channels": channels,
      "encoding": "pcm_s16le",
    ]
    if let sessionID, !sessionID.isEmpty {
      payload["sessionId"] = sessionID
    }
    let data = (try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys])) ?? Data()
    return String(decoding: data, as: UTF8.self)
  }

  static func decode(_ text: String) -> ServerEvent? {
    guard let data = text.data(using: .utf8),
      let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
      let type = obj["type"] as? String
    else { return nil }
    switch type {
    case "ready":
      guard let provider = obj["provider"] as? String,
        let model = obj["model"] as? String,
        let streaming = obj["streaming"] as? Bool,
        let mode = obj["mode"] as? String
      else { return nil }
      return .ready(provider: provider, model: model, streaming: streaming, mode: mode)
    case "interim":
      guard let t = obj["text"] as? String else { return nil }
      return .interim(t)
    case "final":
      guard let t = obj["text"] as? String else { return nil }
      let language = (obj["language"] as? String).flatMap { $0.isEmpty ? nil : $0 }
      let durationMs = (obj["durationMs"] as? NSNumber)?.intValue ?? 0
      return .final(text: t, language: language, durationMs: durationMs)
    case "error":
      guard let code = obj["code"] as? String,
        let message = obj["message"] as? String
      else { return nil }
      let retryable = (obj["retryable"] as? Bool) ?? false
      return .error(code: code, message: message, retryable: retryable)
    default:
      return nil
    }
  }

  static func formatElapsed(_ ms: Int) -> String {
    let totalSeconds = max(0, ms / 1000)
    let minutes = totalSeconds / 60
    let seconds = totalSeconds % 60
    return "\(minutes):\(String(format: "%02d", seconds))"
  }
}

/// Buffers arbitrary-sized Int16LE PCM slabs and emits fixed 100 ms chunks with normalized RMS levels (0.0...1.0).
struct VoicePcmAccumulator: Sendable {
  let chunkBytes: Int
  private var buffer = Data()

  init(chunkBytes: Int = VoiceWire.chunkBytes) {
    self.chunkBytes = chunkBytes
  }

  mutating func append(_ pcm: Data) -> [(data: Data, level: Double)] {
    guard !pcm.isEmpty else { return [] }
    buffer.append(pcm)
    var out: [(data: Data, level: Double)] = []
    while buffer.count >= chunkBytes {
      let chunk = Data(buffer.prefix(chunkBytes))
      buffer.removeFirst(chunkBytes)
      out.append((chunk, Self.normalizedLevel(of: chunk)))
    }
    return out
  }

  mutating func flush() -> (data: Data, level: Double)? {
    guard !buffer.isEmpty else { return nil }
    // Drop a dangling odd byte if present so PCM16 stays aligned.
    if buffer.count % 2 == 1 { buffer.removeLast() }
    guard !buffer.isEmpty else { return nil }
    let chunk = buffer
    buffer.removeAll(keepingCapacity: false)
    return (chunk, Self.normalizedLevel(of: chunk))
  }

  static func normalizedLevel(of pcm16LE: Data) -> Double {
    let sampleCount = pcm16LE.count / 2
    guard sampleCount > 0 else { return 0 }
    var sumSq = 0.0
    pcm16LE.withUnsafeBytes { raw in
      for i in 0..<sampleCount {
        let lo = UInt16(raw[i * 2])
        let hi = UInt16(raw[i * 2 + 1]) << 8
        let sample = Int16(bitPattern: lo | hi)
        let norm = Double(sample) / 32768.0
        sumSq += norm * norm
      }
    }
    let rms = (sumSq / Double(sampleCount)).squareRoot()
    return min(1.0, rms * 3.5)
  }
}

/// Accumulates finalized and volatile segments from local on-device SpeechTranscriber results.
struct LocalTranscriptBuffer: Sendable, Equatable {
  private(set) var finalizedSegments: [String] = []
  private(set) var volatileSegment = ""

  mutating func apply(text: String, isFinal: Bool) {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    if isFinal {
      if !trimmed.isEmpty { finalizedSegments.append(trimmed) }
      volatileSegment = ""
    } else {
      volatileSegment = trimmed
    }
  }

  var previewText: String {
    var parts = finalizedSegments
    if !volatileSegment.isEmpty { parts.append(volatileSegment) }
    return Self.joinSegments(parts)
  }

  var finalText: String {
    let committed = Self.joinSegments(finalizedSegments)
    return committed.isEmpty ? previewText : committed
  }

  private static func joinSegments(_ segments: [String]) -> String {
    guard let first = segments.first else { return "" }
    var out = first
    for next in segments.dropFirst() where !next.isEmpty {
      if let left = out.unicodeScalars.last, let right = next.unicodeScalars.first,
        isCJKOrFullwidth(left) && isCJKOrFullwidth(right)
      {
        out.append(next)
      } else {
        out.append(" ")
        out.append(next)
      }
    }
    return out
  }

  private static func isCJKOrFullwidth(_ scalar: Unicode.Scalar) -> Bool {
    switch scalar.value {
    case 0x3000...0x303F,  // CJK Symbols and Punctuation
      0x3040...0x30FF,     // Hiragana & Katakana
      0x3400...0x4DBF,     // CJK Unified Ideographs Extension A
      0x4E00...0x9FFF,     // CJK Unified Ideographs
      0xF900...0xFAFF,     // CJK Compatibility Ideographs
      0xFF00...0xFFEF,     // Halfwidth and Fullwidth Forms
      0x20000...0x2EBEF:   // CJK Unified Ideographs Extensions B–F
      true
    default:
      false
    }
  }
}

/// Per-Mac preference for on-device Apple Speech recognition (does not modify synced server settings).
enum LocalVoicePreferences {
  static let key = "rei.voice.useLocalOnDevice"

  static var useOnDevice: Bool {
    get { UserDefaults.standard.bool(forKey: key) }
    set { UserDefaults.standard.set(newValue, forKey: key) }
  }
}
