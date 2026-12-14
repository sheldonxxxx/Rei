import Foundation
import Network

/// A call this Mac refused or could not do. `message` reaches the agent as it stands.
struct LinkCallError: Error {
  let code: String
  let message: String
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

  func sendEvent(_ channel: String, _ event: Value) { send(LinkWire.event(channel, event)) }

  /// Sends an event with a file: the event announces the transfer, then the bytes follow on a new stream, which an
  /// empty frame ends.
  func sendEvent(_ channel: String, _ event: Value, file: Data) {
    let id = LinkWire.newStreamId()
    send(LinkWire.event(channel, event, transfer: (id, file.count, file.sha256)))
    send(stream: id, file)
    if let end = LinkWire.streamFrame(id, Data()) { socket?.send(.data(end)) { _ in } }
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
