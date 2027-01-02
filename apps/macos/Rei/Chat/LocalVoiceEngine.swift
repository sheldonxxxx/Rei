@preconcurrency import AVFoundation
import CoreMedia
import Foundation
import Speech

enum LocalVoiceAvailability: Equatable, Sendable {
  case available
  case requiresNewerMacOS
  case unavailable

  var message: String {
    switch self {
    case .available:
      "Runs locally offline with macOS SpeechAnalyzer — uses your language hint and glossary below without changing Web or Android."
    case .requiresNewerMacOS:
      "On-device Apple Speech requires macOS 26 or later. Use a server model instead."
    case .unavailable:
      "On-device speech recognition is unavailable on this Mac. Use a server model instead."
    }
  }
}

enum LocalVoiceError: LocalizedError, Sendable {
  case unsupportedOS
  case unavailable
  case unsupportedLocale(String)
  case assetDownloadFailed(String)
  case formatUnavailable
  case failed(String)

  var errorDescription: String? {
    switch self {
    case .unsupportedOS:
      "On-device Apple Speech requires macOS 26 or later."
    case .unavailable:
      "On-device speech recognition is unavailable on this Mac."
    case .unsupportedLocale(let id):
      "On-device speech recognition does not support locale \(id)."
    case .assetDownloadFailed(let detail):
      "Could not download the on-device speech model: \(detail)"
    case .formatUnavailable:
      "Could not determine a compatible audio format for on-device speech recognition."
    case .failed(let detail):
      detail
    }
  }
}

enum LocalVoiceEngine {
  static func availability() -> LocalVoiceAvailability {
    if #available(macOS 26, *) {
      return SpeechTranscriber.isAvailable ? .available : .unavailable
    }
    return .requiresNewerMacOS
  }
}

/// Streams 16 kHz mono Int16LE PCM into Apple's on-device `SpeechAnalyzer` + `SpeechTranscriber` (macOS 26+).
@available(macOS 26, *)
final class LocalVoiceRecognizer: @unchecked Sendable {
  private let stateLock = NSLock()
  private let analyzer: SpeechAnalyzer
  private let analyzerFormat: AVAudioFormat
  private let pcm16Format: AVAudioFormat
  private let converter: AVAudioConverter?
  private let continuation: AsyncStream<AnalyzerInput>.Continuation
  private let resultsTask: Task<Void, Never>
  private let state: TranscriptState
  private var finishedInput = false

  private final class TranscriptState: @unchecked Sendable {
    let lock = NSLock()
    var buffer = LocalTranscriptBuffer()
    var streamError: Error?
    var sampleOffset: Int64 = 0
  }

  private init(
    analyzer: SpeechAnalyzer,
    analyzerFormat: AVAudioFormat,
    pcm16Format: AVAudioFormat,
    converter: AVAudioConverter?,
    continuation: AsyncStream<AnalyzerInput>.Continuation,
    resultsTask: Task<Void, Never>,
    state: TranscriptState
  ) {
    self.analyzer = analyzer
    self.analyzerFormat = analyzerFormat
    self.pcm16Format = pcm16Format
    self.converter = converter
    self.continuation = continuation
    self.resultsTask = resultsTask
    self.state = state
  }

  static func start(
    language: String,
    vocabulary: [String],
    onStatus: @escaping @Sendable (String) -> Void,
    onInterim: @escaping @Sendable (String) -> Void
  ) async throws -> LocalVoiceRecognizer {
    guard SpeechTranscriber.isAvailable else {
      throw LocalVoiceError.unavailable
    }
    let trimmedLang = language.trimmingCharacters(in: .whitespacesAndNewlines)
    let requested = trimmedLang.isEmpty ? Locale.current : Locale(identifier: trimmedLang)
    var resolved = await SpeechTranscriber.supportedLocale(equivalentTo: requested)
    if resolved == nil && trimmedLang.isEmpty {
      resolved = await SpeechTranscriber.supportedLocale(equivalentTo: Locale(identifier: "en-US"))
    }
    guard let locale = resolved else {
      throw LocalVoiceError.unsupportedLocale(requested.identifier)
    }

    let transcriber = SpeechTranscriber(
      locale: locale,
      transcriptionOptions: [],
      reportingOptions: [.volatileResults],
      attributeOptions: []
    )

    let invStatus = await AssetInventory.status(forModules: [transcriber])
    if invStatus == .unsupported {
      throw LocalVoiceError.unsupportedLocale(locale.identifier)
    }
    if let request = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
      onStatus("Downloading speech model…")
      do {
        try await request.downloadAndInstall()
      } catch {
        throw LocalVoiceError.assetDownloadFailed(error.localizedDescription)
      }
      _ = try? await AssetInventory.reserve(locale: locale)
    }

    guard let analyzerFormat = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber]) else {
      throw LocalVoiceError.formatUnavailable
    }
    guard
      let pcm16Format = AVAudioFormat(
        commonFormat: .pcmFormatInt16,
        sampleRate: Double(VoiceWire.sampleRate),
        channels: AVAudioChannelCount(VoiceWire.channels),
        interleaved: true
      )
    else {
      throw LocalVoiceError.formatUnavailable
    }

    let needsConversion =
      analyzerFormat.commonFormat != pcm16Format.commonFormat
      || analyzerFormat.sampleRate != pcm16Format.sampleRate
      || analyzerFormat.channelCount != pcm16Format.channelCount
      || analyzerFormat.isInterleaved != pcm16Format.isInterleaved
    let converter = needsConversion ? AVAudioConverter(from: pcm16Format, to: analyzerFormat) : nil
    if needsConversion && converter == nil {
      throw LocalVoiceError.formatUnavailable
    }

    var contRef: AsyncStream<AnalyzerInput>.Continuation?
    let stream = AsyncStream<AnalyzerInput> { continuation in
      contRef = continuation
    }
    guard let continuation = contRef else {
      throw LocalVoiceError.failed("Could not initialize audio input stream.")
    }

    let analyzer = SpeechAnalyzer(modules: [transcriber])
    let cleanVocab = vocabulary.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
    if !cleanVocab.isEmpty {
      let context = AnalysisContext()
      context.contextualStrings[.general] = Array(cleanVocab.prefix(200))
      try await analyzer.setContext(context)
    }

    let state = TranscriptState()
    let resultsTask = Task {
      do {
        for try await result in transcriber.results {
          let text = String(result.text.characters)
          let preview: String = state.lock.withLock {
            state.buffer.apply(text: text, isFinal: result.isFinal)
            return state.buffer.previewText
          }
          onInterim(preview)
        }
      } catch {
        if Task.isCancelled { return }
        state.lock.withLock {
          if state.streamError == nil { state.streamError = error }
        }
      }
    }

    try await analyzer.prepareToAnalyze(in: analyzerFormat)
    try await analyzer.start(inputSequence: stream)

    return LocalVoiceRecognizer(
      analyzer: analyzer,
      analyzerFormat: analyzerFormat,
      pcm16Format: pcm16Format,
      converter: converter,
      continuation: continuation,
      resultsTask: resultsTask,
      state: state
    )
  }

  func feed(pcm16LE: Data) {
    let closed = stateLock.withLock { finishedInput }
    guard !closed, pcm16LE.count >= 2 else { return }
    let frameCount = AVAudioFrameCount(pcm16LE.count / 2)
    guard let src = AVAudioPCMBuffer(pcmFormat: pcm16Format, frameCapacity: frameCount),
      let dstPtr = src.int16ChannelData?[0]
    else { return }
    src.frameLength = frameCount
    pcm16LE.withUnsafeBytes { raw in
      guard let base = raw.baseAddress else { return }
      memcpy(dstPtr, base, Int(frameCount) * 2)
    }

    guard let converter else {
      let startSample = state.lock.withLock { () -> Int64 in
        let s = state.sampleOffset
        state.sampleOffset += Int64(frameCount)
        return s
      }
      continuation.yield(
        AnalyzerInput(buffer: src, bufferStartTime: CMTime(value: startSample, timescale: Int32(VoiceWire.sampleRate)))
      )
      return
    }

    let ratio = analyzerFormat.sampleRate / pcm16Format.sampleRate
    let outCapacity = AVAudioFrameCount(Double(frameCount) * ratio + 32)
    guard let out = AVAudioPCMBuffer(pcmFormat: analyzerFormat, frameCapacity: max(64, outCapacity)) else { return }
    var supplied = false
    var err: NSError?
    let status = converter.convert(to: out, error: &err) { _, outStatus in
      if supplied {
        outStatus.pointee = .noDataNow
        return nil
      }
      supplied = true
      outStatus.pointee = .haveData
      return src
    }
    guard status != .error, err == nil, out.frameLength > 0 else { return }
    let startSample = state.lock.withLock { () -> Int64 in
      let s = state.sampleOffset
      state.sampleOffset += Int64(out.frameLength)
      return s
    }
    continuation.yield(
      AnalyzerInput(
        buffer: out,
        bufferStartTime: CMTime(value: startSample, timescale: Int32(analyzerFormat.sampleRate))
      )
    )
  }

  func finish() async throws -> String {
    let shouldFinish = stateLock.withLock { () -> Bool in
      if finishedInput { return false }
      finishedInput = true
      return true
    }
    if shouldFinish {
      continuation.finish()
    }
    try await analyzer.finalizeAndFinishThroughEndOfInput()
    await resultsTask.value
    let result = state.lock.withLock { (state.buffer.finalText, state.streamError) }
    if let err = result.1, result.0.isEmpty {
      throw LocalVoiceError.failed(err.localizedDescription)
    }
    return result.0
  }

  func cancel() async {
    let shouldFinish = stateLock.withLock { () -> Bool in
      if finishedInput { return false }
      finishedInput = true
      return true
    }
    if shouldFinish {
      continuation.finish()
    }
    resultsTask.cancel()
    await analyzer.cancelAndFinishNow()
  }
}
