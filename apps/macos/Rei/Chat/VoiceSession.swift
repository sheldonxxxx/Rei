import Foundation
import Observation

/// Manages one push-to-start → streaming preview → push-to-stop dictation session against `/api/voice/transcribe`.
@MainActor @Observable
final class VoiceSession {
  enum Status: Equatable, Sendable {
    case idle
    case connecting
    case listening
    case finalizing
  }

  enum Engine: Equatable, Sendable {
    case server
    case onDevice
  }

  private static let softLimitMs = 9 * 60_000 + 30_000
  private static let hardLimitMs = 10 * 60_000
  private static let maxPendingChunks = 200

  let api: API
  let sessionID: String?
  private let onFinal: @MainActor (String) -> Void
  private let startCapture: VoiceCaptureStarter

  var engine: Engine
  var language: String
  var vocabulary: [String]

  var status: Status = .idle
  var streaming = true
  var interimText = ""
  var level: Double = 0
  var elapsedMs = 0
  var error: String?
  var keepablePreview: String?
  var notice: String?

  var active: Bool { status != .idle }

  private var socket: URLSessionWebSocketTask?
  private var localRecognizer: AnyObject?
  private var capture: (any VoiceAudioCapture)?
  private var receiveTask: Task<Void, Never>?
  private var timerTask: Task<Void, Never>?
  private var startedAt: Date?
  private var softWarned = false
  private var isReady = false
  private var pendingChunks: [Data] = []
  private var attempt = 0

  init(
    api: API,
    sessionID: String?,
    engine: Engine = .server,
    language: String = "",
    vocabulary: [String] = [],
    onFinal: @escaping @MainActor (String) -> Void,
    startCapture: @escaping VoiceCaptureStarter = LiveVoiceCapture.start
  ) {
    self.api = api
    self.sessionID = sessionID
    self.engine = engine
    self.language = language
    self.vocabulary = vocabulary
    self.onFinal = onFinal
    self.startCapture = startCapture
  }

  func start() async {
    guard status == .idle else { return }
    attempt += 1
    let myAttempt = attempt
    error = nil
    keepablePreview = nil
    notice = nil
    interimText = ""
    level = 0
    elapsedMs = 0
    streaming = true
    softWarned = false
    let local = localRecognizer
    localRecognizer = nil
    if #available(macOS 26, *), let recognizer = local as? LocalVoiceRecognizer {
      Task { await recognizer.cancel() }
    }
    isReady = false
    pendingChunks.removeAll()
    status = .connecting

    let mic: any VoiceAudioCapture
    do {
      mic = try await startCapture { [weak self] chunk, lvl in
        Task { @MainActor [weak self] in
          guard let self, self.attempt == myAttempt else { return }
          self.level = lvl
          if self.isReady {
            if self.engine == .onDevice {
              if #available(macOS 26, *), let recognizer = self.localRecognizer as? LocalVoiceRecognizer {
                recognizer.feed(pcm16LE: chunk)
              }
            } else if let sock = self.socket {
              try? await sock.send(.data(chunk))
            }
          } else if self.pendingChunks.count < Self.maxPendingChunks {
            self.pendingChunks.append(chunk)
          }
        }
      }
    } catch {
      guard attempt == myAttempt else { return }
      status = .idle
      self.error = error.localizedDescription
      return
    }

    guard attempt == myAttempt else {
      mic.stop()
      return
    }
    capture = mic

    if engine == .onDevice {
      await startOnDevice(myAttempt: myAttempt)
      return
    }

    let sock = api.voiceTranscribe()
    socket = sock
    sock.resume()

    do {
      try await sock.send(.string(VoiceWire.startPayload(sessionID: sessionID)))
    } catch {
      guard attempt == myAttempt else { return }
      fail("Could not connect to voice transcription.", myAttempt: myAttempt)
      return
    }

    receiveTask = Task { [weak self] in
      await self?.receiveLoop(sock, myAttempt: myAttempt)
    }
  }

  func stop() {
    guard status == .listening || status == .connecting else { return }
    let myAttempt = attempt
    stopMicAndTimer()
    if engine == .onDevice {
      if #available(macOS 26, *), let recognizer = localRecognizer as? LocalVoiceRecognizer {
        status = .finalizing
        Task { [weak self] in
          do {
            let finalText = try await recognizer.finish()
            guard let self, self.attempt == myAttempt else { return }
            self.localRecognizer = nil
            self.resetToIdle(sendCancel: false)
            if !finalText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
              self.onFinal(finalText)
            }
          } catch {
            guard let self, self.attempt == myAttempt else { return }
            self.localRecognizer = nil
            self.fail(error.localizedDescription, myAttempt: myAttempt)
          }
        }
      } else {
        let preview = interimText.trimmingCharacters(in: .whitespacesAndNewlines)
        resetToIdle(sendCancel: false)
        if !preview.isEmpty {
          error = "On-device recognition stopped before finalizing."
          keepablePreview = preview
        }
      }
      return
    }
    guard let sock = socket else {
      let preview = interimText.trimmingCharacters(in: .whitespacesAndNewlines)
      resetToIdle(sendCancel: false)
      if !preview.isEmpty {
        error = "Connection closed before finalizing."
        keepablePreview = preview
      }
      return
    }
    status = .finalizing
    Task { [weak self] in
      do {
        try await sock.send(.string(VoiceWire.stopPayload))
      } catch {
        guard let self, self.attempt == myAttempt else { return }
        self.fail("Could not finish dictation.", myAttempt: myAttempt)
      }
    }
  }

  func cancel() {
    error = nil
    keepablePreview = nil
    notice = nil
    resetToIdle(sendCancel: true)
  }

  func keepPreview() {
    let preview = keepablePreview?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    error = nil
    keepablePreview = nil
    if !preview.isEmpty { onFinal(preview) }
  }

  func clearError() {
    error = nil
    keepablePreview = nil
  }

  func teardown() {
    resetToIdle(sendCancel: true)
  }

  private func startOnDevice(myAttempt: Int) async {
    guard #available(macOS 26, *) else {
      fail(LocalVoiceError.unsupportedOS.localizedDescription, myAttempt: myAttempt)
      return
    }
    do {
      let recognizer = try await LocalVoiceRecognizer.start(
        language: language,
        vocabulary: vocabulary,
        onStatus: { [weak self] statusMessage in
          Task { @MainActor [weak self] in
            guard let self, self.attempt == myAttempt else { return }
            self.notice = statusMessage
          }
        },
        onInterim: { [weak self] preview in
          Task { @MainActor [weak self] in
            guard let self, self.attempt == myAttempt else { return }
            self.interimText = preview
          }
        }
      )
      guard attempt == myAttempt else {
        await recognizer.cancel()
        return
      }
      localRecognizer = recognizer
      notice = nil
      isReady = true
      streaming = true
      status = .listening
      startedAt = Date()
      let queued = pendingChunks
      pendingChunks.removeAll()
      for chunk in queued {
        recognizer.feed(pcm16LE: chunk)
      }
      startTimer(myAttempt: myAttempt)
    } catch {
      guard attempt == myAttempt else { return }
      fail(error.localizedDescription, myAttempt: myAttempt)
    }
  }

  private func receiveLoop(_ sock: URLSessionWebSocketTask, myAttempt: Int) async {
    while !Task.isCancelled && attempt == myAttempt {
      let message: URLSessionWebSocketTask.Message
      do {
        message = try await sock.receive()
      } catch {
        guard attempt == myAttempt, !Task.isCancelled else { return }
        if sock.closeCode.rawValue == VoiceWire.closeDenied {
          fail("Sign in again to use voice input.", myAttempt: myAttempt)
        } else {
          fail("Voice transcription stopped unexpectedly.", myAttempt: myAttempt)
        }
        return
      }
      guard case .string(let text) = message, let event = VoiceWire.decode(text) else { continue }
      guard attempt == myAttempt else { return }
      switch event {
      case .ready(_, _, let isStreaming, _):
        isReady = true
        streaming = isStreaming
        status = .listening
        startedAt = Date()
        let queued = pendingChunks
        pendingChunks.removeAll()
        for chunk in queued {
          try? await sock.send(.data(chunk))
        }
        startTimer(myAttempt: myAttempt)
      case .interim(let preview):
        interimText = preview
      case .final(let finalText, _, _):
        resetToIdle(sendCancel: false)
        if !finalText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
          onFinal(finalText)
        }
        return
      case .error(_, let message, _):
        fail(message, myAttempt: myAttempt)
        return
      }
    }
  }

  private func startTimer(myAttempt: Int) {
    timerTask?.cancel()
    timerTask = Task { [weak self] in
      while !Task.isCancelled {
        try? await Task.sleep(for: .milliseconds(250))
        guard let self, !Task.isCancelled, self.attempt == myAttempt, let started = self.startedAt else { return }
        let ms = Int(Date().timeIntervalSince(started) * 1000)
        self.elapsedMs = ms
        if ms >= Self.softLimitMs && !self.softWarned {
          self.softWarned = true
          self.notice = "30 seconds left for this voice clip."
        }
        if ms >= Self.hardLimitMs {
          self.stop()
          return
        }
      }
    }
  }

  private func stopMicAndTimer() {
    capture?.stop()
    capture = nil
    timerTask?.cancel()
    timerTask = nil
    level = 0
  }

  private func fail(_ message: String, myAttempt: Int) {
    guard attempt == myAttempt else { return }
    let preview = interimText.trimmingCharacters(in: .whitespacesAndNewlines)
    resetToIdle(sendCancel: false)
    error = message
    keepablePreview = preview.isEmpty ? nil : preview
  }

  private func resetToIdle(sendCancel: Bool) {
    attempt += 1
    stopMicAndTimer()
    receiveTask?.cancel()
    receiveTask = nil
    let sock = socket
    socket = nil
    let local = localRecognizer
    localRecognizer = nil
    if #available(macOS 26, *), let recognizer = local as? LocalVoiceRecognizer {
      Task { await recognizer.cancel() }
    }
    isReady = false
    pendingChunks.removeAll()
    if let sock {
      if sendCancel {
        sock.send(.string(VoiceWire.cancelPayload)) { _ in
          sock.cancel(with: .normalClosure, reason: nil)
        }
      } else {
        sock.cancel(with: .normalClosure, reason: nil)
      }
    }
    status = .idle
    interimText = ""
    elapsedMs = 0
    startedAt = nil
  }
}
