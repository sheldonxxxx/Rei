import CryptoKit
import Foundation
import Network

/// A call this Mac refused or could not do. `message` reaches the agent as it stands.
struct LinkCallError: Error {
  let code: String
  let message: String
}

/// A downloaded file ready to stream to the server, stat-checked and hashed without loading it into memory.
struct BrowserDownloadFile: Equatable, Sendable {
  let path: String
  let size: Int
  let sha256: String
}

enum BrowserDownloadError: Error, LocalizedError, Equatable {
  case tooLarge(Int)
  case missing(String)
  case readFailed(String)

  var errorDescription: String? {
    switch self {
    case .tooLarge(let limit):
      "The file is larger than the \(max(1, limit / (1024 * 1024))) MiB device download limit."
    case .missing(let path):
      "The downloaded file was not found at \(path) after waiting for Chrome to finish writing it."
    case .readFailed(let message):
      message
    }
  }
}

/// Staging, diagnostics and optional copy helpers for device-browser downloads (ticket 03).
enum BrowserDownloadFiles {
  /// Chrome may still rename `.crdownload` to the final path just after completion; retry for up to 1.5 s.
  static let retryDelays: [TimeInterval] = [0.1, 0.25, 0.5, 0.65]
  static let chunkBytes = LinkWire.streamChunkBytes

  /// `~/Library/Application Support/Rei/Downloads`: app-owned, outside `~/Downloads` TCC prompts.
  static func stagingURL(_ fileManager: FileManager = .default) -> URL {
    let base =
      fileManager.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
      ?? fileManager.homeDirectoryForCurrentUser.appending(path: "Library/Application Support")
    return base.appending(path: "Rei/Downloads", directoryHint: .isDirectory)
  }

  /// Creates the staging folder if needed and enforces mode 0700.
  static func ensureStagingDirectory(_ url: URL, fileManager: FileManager = .default) -> Result<URL, BrowserDownloadError> {
    do {
      try fileManager.createDirectory(at: url, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
      try fileManager.setAttributes([.posixPermissions: 0o700], ofItemAtPath: url.path)
      return .success(url)
    } catch {
      return .failure(.readFailed(errorMessage(error, path: url.path, staging: nil)))
    }
  }

  /// True only for an item strictly inside `directory` (never the directory itself), after resolving symlinks.
  static func isInside(_ path: String, _ directory: URL) -> Bool {
    let item = URL(fileURLWithPath: path).standardizedFileURL.resolvingSymlinksInPath().path
    let root = directory.standardizedFileURL.resolvingSymlinksInPath().path
    let base = root.hasSuffix("/") ? root : root + "/"
    return item != root && item.hasPrefix(base)
  }

  static func downloadsDirectory(_ fileManager: FileManager = .default) -> URL {
    fileManager.urls(for: .downloadsDirectory, in: .userDomainMask).first
      ?? fileManager.homeDirectoryForCurrentUser.appending(path: "Downloads", directoryHint: .isDirectory)
  }

  static func isMissingFileError(_ error: Error) -> Bool {
    let ns = error as NSError
    if ns.domain == NSPOSIXErrorDomain && ns.code == Int(ENOENT) { return true }
    return ns.domain == NSCocoaErrorDomain && ns.code == NSFileReadNoSuchFileError
  }

  static func isPermissionDenied(_ error: Error) -> Bool {
    let ns = error as NSError
    if ns.domain == NSPOSIXErrorDomain && (ns.code == Int(EACCES) || ns.code == Int(EPERM)) { return true }
    return ns.domain == NSCocoaErrorDomain && (ns.code == NSFileReadNoPermissionError || ns.code == NSFileWriteNoPermissionError)
  }

  /// Stats and SHA-256 hashes a file using 1 MiB FileHandle reads.
  static func inspect(path: String, limit: Int, fileManager: FileManager = .default) throws -> BrowserDownloadFile {
    let attrs = try fileManager.attributesOfItem(atPath: path)
    guard let size = (attrs[.size] as? NSNumber)?.intValue else { throw BrowserDownloadError.missing(path) }
    if size > limit { throw BrowserDownloadError.tooLarge(limit) }
    let handle = try FileHandle(forReadingFrom: URL(fileURLWithPath: path))
    defer { try? handle.close() }
    var hasher = SHA256()
    while let data = try handle.read(upToCount: chunkBytes), !data.isEmpty {
      hasher.update(data: data)
    }
    let digest = hasher.finalize().map { String(format: "%02x", $0) }.joined()
    return BrowserDownloadFile(path: path, size: size, sha256: digest)
  }

  /// Waits briefly for Chrome to finish renaming `.crdownload` to the final path, then stats and hashes the file.
  static func prepare(
    path: String,
    limit: Int,
    staging: URL?,
    fileManager: FileManager = .default,
    delays: [TimeInterval] = retryDelays,
    sleep: (TimeInterval) async throws -> Void = { delay in
      if delay > 0 { try await Task.sleep(for: .seconds(delay)) }
    },
    probe: ((String, Int) throws -> BrowserDownloadFile)? = nil
  ) async throws -> BrowserDownloadFile {
    var attempt = 0
    while true {
      do {
        return try (probe ?? { try inspect(path: $0, limit: $1, fileManager: fileManager) })(path, limit)
      } catch {
        if isMissingFileError(error), attempt < delays.count {
          let delay = delays[attempt]
          attempt += 1
          try await sleep(delay)
          continue
        }
        if isMissingFileError(error) { throw BrowserDownloadError.missing(path) }
        if let downloadError = error as? BrowserDownloadError { throw downloadError }
        throw BrowserDownloadError.readFailed(errorMessage(error, path: path, staging: staging))
      }
    }
  }

  /// Actionable explanation for the agent/user when a finished download could not be sent to Library.
  static func errorMessage(_ error: Error, path: String, staging: URL?) -> String {
    if let downloadError = error as? BrowserDownloadError {
      switch downloadError {
      case .tooLarge(let limit):
        let mib = max(1, limit / (1024 * 1024))
        return "The file is larger than the \(mib) MiB device download limit; it stays on this Mac at \(path)."
      case .missing(let missing):
        return "The downloaded file was not found at \(missing.isEmpty ? path : missing) after waiting for Chrome to finish writing it."
      case .readFailed(let message):
        return message
      }
    }
    if isPermissionDenied(error) {
      if let staging, !isInside(path, staging) {
        return "Rei Link cannot read \(path) because macOS denied access to that folder. Open System Settings → Privacy & Security → Files and Folders, allow Rei Link to access Downloads, then download again."
      }
      return "Rei Link cannot read \(path) because macOS denied access. Open System Settings → Privacy & Security → Files and Folders and allow Rei Link to read the staging folder."
    }
    if isMissingFileError(error) {
      return "The downloaded file was not found at \(path) after waiting 1.5 s for Chrome to finish writing it."
    }
    return "Rei Link could not read \(path): \(error.localizedDescription)"
  }

  /// A non-existing destination in `folder` for `source`, without overwriting: `name.ext`, `name-1.ext`, ...
  static func availableDestination(
    for source: URL, in folder: URL, fileManager: FileManager = .default
  ) -> URL {
    let stem = source.deletingPathExtension().lastPathComponent
    let ext = source.pathExtension
    var target = folder.appending(path: source.lastPathComponent)
    var n = 1
    while fileManager.fileExists(atPath: target.path) {
      let name = ext.isEmpty ? "\(stem)-\(n)" : "\(stem)-\(n).\(ext)"
      target = folder.appending(path: name)
      n += 1
    }
    return target
  }

  /// Copies a finished download to `~/Downloads` (or `destination`) without overwriting: `name-1.ext`, `name-2.ext`.
  static func copyToDownloads(
    path: String,
    destination: URL? = nil,
    fileManager: FileManager = .default
  ) throws -> URL {
    let folder = destination ?? downloadsDirectory(fileManager)
    try fileManager.createDirectory(at: folder, withIntermediateDirectories: true)
    let source = URL(fileURLWithPath: path)
    let target = availableDestination(for: source, in: folder, fileManager: fileManager)
    try fileManager.copyItem(at: source, to: target)
    return target
  }

  /// Moves a non-Rei download that Chrome redirected into Rei Link's staging folder out to `~/Downloads`, without overwriting.
  static func rescueStrayDownload(
    path: String,
    staging: URL?,
    destination: URL? = nil,
    fileManager: FileManager = .default
  ) throws -> URL {
    guard let staging, isInside(path, staging) else {
      throw BrowserDownloadError.readFailed("Refused to move a file outside Rei's staging folder.")
    }
    let source = URL(fileURLWithPath: path)
    let folder = destination ?? downloadsDirectory(fileManager)
    try fileManager.createDirectory(at: folder, withIntermediateDirectories: true)
    let target = availableDestination(for: source, in: folder, fileManager: fileManager)
    do {
      try fileManager.moveItem(at: source, to: target)
    } catch {
      try fileManager.copyItem(at: source, to: target)
      try? fileManager.removeItem(at: source)
    }
    return target
  }

  /// Removes a staging copy only after Library save succeeded; retained files stay for the owner/agent path.
  @discardableResult
  static func cleanupStaged(
    path: String,
    saved: Bool,
    staging: URL?,
    fileManager: FileManager = .default
  ) -> Bool {
    guard saved, let staging, isInside(path, staging) else { return false }
    do {
      try fileManager.removeItem(atPath: path)
      return true
    } catch {
      return false
    }
  }
}

/// Reads a file in 1 MiB chunks off the main actor; used by one transfer at a time.
private final class BrowserFileReader: @unchecked Sendable {
  private let handle: FileHandle

  init(path: String) throws {
    handle = try FileHandle(forReadingFrom: URL(fileURLWithPath: path))
  }

  func read(upToCount count: Int) throws -> Data? {
    guard let data = try handle.read(upToCount: count), !data.isEmpty else { return nil }
    return data
  }

  func close() {
    try? handle.close()
  }
}

/// The device link (docs/device-link.md): one WebSocket to the server while lending is on. It says what this Mac
/// lends, answers the server's calls through the channel handlers later work registers, and carries byte streams.
@MainActor
final class LinkClient {
  typealias CallHandler = @MainActor (_ channel: String, _ method: String, _ params: Value) async throws -> Value

  struct Stream {
    let onData: @MainActor (Data) -> Void
    let onClose: @MainActor () -> Void
  }

  private(set) var state: LinkStatus.State = .off
  private(set) var deviceLabel: String?
  private(set) var problem: String?
  private(set) var transferBytes = 0
  var busy: Int { calls.count }
  /// Fired whenever state, label, problem or busy changes.
  var onChange: (@MainActor () -> Void)?

  private let session: URLSession
  private var socket: URLSessionWebSocketTask?
  private var target: (server: String, token: String)?
  private var offers = LinkWire.Offers()
  private var handlers: [String: CallHandler] = [:]
  private var calls: [String: Task<Void, Never>] = [:]
  private var streams: [String: Stream] = [:]
  private var attempt = 0
  private var retry: Task<Void, Never>?
  private var generation = 0
  private var fileQueue: Task<Void, Never> = Task {}
  private let path = NWPathMonitor()

  init() {
    let config = URLSessionConfiguration.ephemeral
    config.httpCookieStorage = nil
    config.urlCredentialStorage = nil
    config.urlCache = nil
    config.httpShouldSetCookies = false
    session = URLSession(configuration: config)
    path.pathUpdateHandler = { [weak self] update in
      guard update.status == .satisfied else { return }
      Task { @MainActor in self?.networkChanged() }
    }
    path.start(queue: .global(qos: .utility))
  }

  /// A handler for calls on a channel (`env`, `browser`, `mcp`: the part before any `:`).
  func handle(_ channel: String, _ handler: @escaping CallHandler) { handlers[channel] = handler }

  /// Routes binary frames on `id` to `stream` until either side closes it.
  func openStream(_ id: String, _ stream: Stream) { streams[id] = stream }

  /// Sends data on a stream, split into frames of at most 1 MiB.
  func send(stream id: String, _ data: Data) {
    var offset = data.startIndex
    while offset < data.endIndex {
      let end = min(offset + LinkWire.streamChunkBytes, data.endIndex)
      if let frame = LinkWire.streamFrame(id, data.subdata(in: offset..<end)) { socket?.send(.data(frame)) { _ in } }
      offset = end
    }
  }

  /// Ends a stream on both sides.
  func closeStream(_ id: String) {
    guard let stream = streams.removeValue(forKey: id) else { return }
    if let frame = LinkWire.streamFrame(id, Data()) { socket?.send(.data(frame)) { _ in } }
    stream.onClose()
  }

  /// Regular events are sent at once so CDP traffic is never blocked behind a file transfer.
  func sendEvent(_ channel: String, _ event: Value) {
    send(LinkWire.event(channel, event))
  }

  /// Sends an event with a file from disk: announces the transfer, streams 1 MiB FileHandle chunks (read off the main
  /// actor) with awaited `send` backpressure, then ends the stream with an empty frame. Only file transfers are
  /// serialized, and a transfer queued for an old connection is dropped after `disconnect()`.
  func sendEvent(_ channel: String, _ event: Value, file: BrowserDownloadFile) {
    let generation = self.generation
    let previous = fileQueue
    fileQueue = Task { @MainActor [weak self] in
      await previous.value
      guard let self, self.generation == generation else { return }
      await self.sendFileEvent(channel, event, file, generation: generation)
    }
  }

  private func sendFileEvent(
    _ channel: String, _ event: Value, _ file: BrowserDownloadFile, generation: Int
  ) async {
    guard generation == self.generation, let socket = self.socket else { return }
    let id = LinkWire.newStreamId()
    let announce = LinkWire.text(LinkWire.event(channel, event, transfer: (id, file.size, file.sha256)))
    var announced = false
    var sent = 0
    do {
      try await socket.send(.string(announce))
      announced = true
      let reader = try await Task.detached(priority: .utility) {
        try BrowserFileReader(path: file.path)
      }.value
      defer { reader.close() }
      while sent < file.size {
        guard generation == self.generation, self.socket === socket else { return }
        let remaining = file.size - sent
        let data = try await Task.detached(priority: .utility) {
          try reader.read(upToCount: min(BrowserDownloadFiles.chunkBytes, remaining))
        }.value
        guard let data else { break }
        guard generation == self.generation, self.socket === socket else { return }
        guard let frame = LinkWire.streamFrame(id, data) else { break }
        try await socket.send(.data(frame))
        sent += data.count
      }
      guard generation == self.generation, self.socket === socket else { return }
      if let end = LinkWire.streamFrame(id, Data()) { try await socket.send(.data(end)) }
    } catch {
      // If the announce went out but the read/send failed mid-stream, close the stream so the server fails fast
      // with a checksum/size error rather than waiting forever.
      if announced, generation == self.generation, self.socket === socket, let end = LinkWire.streamFrame(id, Data()) {
        try? await socket.send(.data(end))
      }
    }
  }

  /// Opens, updates or closes the link. `target` nil closes it; a new server or token reconnects.
  func set(target: (server: String, token: String)?, offers: LinkWire.Offers) {
    let changedTarget = target?.server != self.target?.server || target?.token != self.target?.token
    self.target = target
    let changedOffers = offers != self.offers
    self.offers = offers
    guard target != nil else {
      disconnect()
      state = .off
      problem = nil
      changed()
      return
    }
    if changedTarget || socket == nil {
      attempt = 0
      connect()
    } else if changedOffers && state == .lending {
      send(LinkWire.offers(offers))
    }
  }

  /// The credential is gone or refused: stop until the owner signs in again.
  func signInAgain(_ reason: String) {
    target = nil
    disconnect()
    state = .signInAgain
    problem = reason
    changed()
  }

  private func connect() {
    disconnect()
    guard let target, var parts = URLComponents(string: target.server) else { return }
    parts.scheme = parts.scheme == "https" ? "wss" : "ws"
    parts.path = "/" + LinkWire.path
    guard let url = parts.url else { return }
    var request = URLRequest(url: url)
    request.setValue("Bearer \(target.token)", forHTTPHeaderField: "Authorization")
    let socket = session.webSocketTask(with: request)
    socket.maximumMessageSize = LinkWire.maxMessageBytes
    self.socket = socket
    generation += 1
    let current = generation
    state = .connecting
    changed()
    socket.resume()
    let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "1.0"
    send(LinkWire.hello(version: version, offers: offers))
    Task { [weak self] in await self?.receive(socket, generation: current) }
  }

  private func receive(_ socket: URLSessionWebSocketTask, generation: Int) async {
    while generation == self.generation {
      do {
        switch try await socket.receive() {
        case .string(let text): frame(text)
        case .data(let data): binary(data)
        @unknown default: break
        }
      } catch {
        guard generation == self.generation else { return }
        let reason = socket.closeReason.map { String(decoding: $0, as: UTF8.self) } ?? ""
        closed(LinkWire.Closed(code: socket.closeCode.rawValue, reason: reason), error: error)
        return
      }
    }
  }

  private func frame(_ text: String) {
    switch LinkWire.decode(text) {
    case .welcome(_, let label, let transferBytes):
      deviceLabel = label
      self.transferBytes = transferBytes
      attempt = 0
      state = .lending
      problem = nil
      changed()
    case .call(let id, let channel, let method, let params, let deadlineMs):
      call(id: id, channel: channel, method: method, params: params, deadlineMs: deadlineMs)
    case .cancel(let id):
      calls.removeValue(forKey: id)?.cancel()
      changed()
    case nil: break
    }
  }

  private func call(id: String, channel: String, method: String, params: Value, deadlineMs: Int) {
    let name = String(channel.split(separator: ":", maxSplits: 1).first ?? "")
    guard let handler = handlers[name] else {
      send(LinkWire.error(id, code: "unavailable", message: "This Mac does not lend that."))
      return
    }
    calls[id] = Task { [weak self] in
      let reply: Value
      do {
        reply = LinkWire.result(id, try await handler(channel, method, params))
      } catch let error as LinkCallError {
        reply = LinkWire.error(id, code: error.code, message: error.message)
      } catch is CancellationError {
        reply = LinkWire.error(id, code: "cancelled", message: "The call was cancelled.")
      } catch {
        reply = LinkWire.error(id, code: "failed", message: error.localizedDescription)
      }
      guard let self, self.calls.removeValue(forKey: id) != nil else { return }
      self.send(reply)
      self.changed()
    }
    changed()
  }

  private func binary(_ data: Data) {
    guard let frame = LinkWire.decodeStreamFrame(data), let stream = streams[frame.stream] else { return }
    if frame.data.isEmpty {
      streams.removeValue(forKey: frame.stream)
      stream.onClose()
    } else {
      stream.onData(frame.data)
    }
  }

  private func closed(_ closed: LinkWire.Closed, error: Error) {
    disconnect()
    switch closed {
    case .denied, .revoked:
      signInAgain(closed == .revoked ? "This Mac was signed out on the server." : "The server refused this Mac's sign-in.")
    case .replaced:
      problem = "Another copy of Rei Link took over this Mac's link."
      scheduleRetry(after: 60)
    case .other:
      problem = (error as NSError).localizedDescription
      // 1 s, 2 s, 4 s … 60 s; a welcome resets it.
      scheduleRetry(after: min(60, pow(2, Double(attempt))))
      attempt += 1
    }
  }

  private func scheduleRetry(after seconds: Double) {
    state = .connecting
    changed()
    retry?.cancel()
    retry = Task { [weak self] in
      try? await Task.sleep(for: .seconds(seconds))
      guard !Task.isCancelled, let self, self.target != nil, self.socket == nil else { return }
      self.connect()
    }
  }

  private func networkChanged() {
    // The network came back: try now instead of waiting out the backoff.
    guard target != nil, socket == nil, retry != nil else { return }
    retry?.cancel()
    retry = nil
    connect()
  }

  private func disconnect() {
    retry?.cancel()
    retry = nil
    generation += 1
    fileQueue = Task {}
    socket?.cancel(with: .normalClosure, reason: nil)
    socket = nil
    for task in calls.values { task.cancel() }
    calls.removeAll()
    let ended = streams.values
    streams.removeAll()
    for stream in ended { stream.onClose() }
  }

  private func send(_ frame: Value) {
    socket?.send(.string(LinkWire.text(frame))) { _ in }
  }

  private func changed() { onChange?() }
}
