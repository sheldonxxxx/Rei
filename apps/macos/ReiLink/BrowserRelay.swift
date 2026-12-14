import CryptoKit
import Foundation
import Network
import os
import Security

/// The owner's browser, through the Rei extension (docs/device-link.md, "Your browser"). While lending the browser is
/// on, Rei Link listens on the first free loopback port of 47610–47619; the paired extension connects, and Rei Link
/// forwards the link's `browser` channel to it both ways. Downloads Rei's tabs finish are read here and sent to the
/// server as file transfers.
@MainActor
final class BrowserRelay {
  static let ports: [UInt16] = Array(47610...47619)

  /// The browser while its extension is connected and said hello: the offer's `{name, version, extension}`.
  private(set) var browser: Value?
  private(set) var port: UInt16?
  /// Fired when the browser connects or goes, pairing changes, or the listener stops.
  var onChange: (@MainActor () -> Void)?
  /// An event from the browser for the link, with the file of a finished download when it fits.
  var onEvent: (@MainActor (_ event: Value, _ file: Data?) -> Void)?
  /// The largest file sent with a download event (the server's limit).
  var transferBytes: () -> Int = { 0 }

  private var pairing: BrowserPairing {
    // The handshake runs off the main actor: it reads a copy.
    didSet {
      let copy = pairing
      gate.withLock { $0 = copy }
    }
  }
  private let gate: OSAllocatedUnfairLock<BrowserPairing>
  private let store: BrowserPairingStore
  private var listener: NWListener?
  private var connection: NWConnection?
  private var pending: [String: CheckedContinuation<Value, Error>] = [:]
  private var nextCall = 0
  private var blocked: [String] = []
  private let queue = DispatchQueue(label: "org.rei.link.browser")

  init(store: BrowserPairingStore) {
    self.store = store
    let initial = BrowserPairing(paired: store.read())
    pairing = initial
    gate = OSAllocatedUnfairLock(initialState: initial)
  }

  var paired: Bool { pairing.paired != nil }
  var code: (value: String, expires: Date)? { pairing.shown(now: Date()) }

  /// Listens while `on`; stopping drops the extension, which closes the tabs Rei opened.
  func set(on: Bool, blocked: [String]) {
    if blocked != self.blocked {
      self.blocked = blocked
      send(["type": "blocked", "blocked": .array(blocked.map(Value.string))])
    }
    if on, listener == nil { listen(at: 0) }
    if !on, listener != nil {
      listener?.cancel()
      listener = nil
      port = nil
      pairing.cancel()
      drop()
    }
  }

  /// Opens pairing and returns the code Rei.app shows.
  func beginPairing() -> String {
    let code = pairing.begin(now: Date())
    onChange?()
    return code
  }

  /// Forgets the paired extension and drops it.
  func unpair() {
    pairing.forget()
    store.write(nil)
    drop()
  }

  /// A call from the server on the `browser` channel.
  func call(_ method: String, _ params: Value) async throws -> Value {
    guard connection != nil, browser != nil else {
      throw LinkCallError(code: "unavailable", message: "The owner's browser is not connected to Rei Link.")
    }
    nextCall += 1
    let id = "b\(nextCall)"
    return try await withTaskCancellationHandler {
      try await withCheckedThrowingContinuation { continuation in
        pending[id] = continuation
        send(["type": "call", "id": .string(id), "method": .string(method), "params": params])
      }
    } onCancel: {
      Task { @MainActor in self.pending.removeValue(forKey: id)?.resume(throwing: CancellationError()) }
    }
  }

  // MARK: Listening

  private func listen(at index: Int) {
    guard index < Self.ports.count, let port = NWEndpoint.Port(rawValue: Self.ports[index]) else {
      NSLog("Rei Link: no free port for the browser relay")
      return
    }
    let socket = NWProtocolWebSocket.Options()
    socket.autoReplyPing = true
    socket.maximumMessageSize = LinkWire.maxMessageBytes
    // Only the paired extension's origin gets past the handshake; web pages never do.
    let gate = gate
    socket.setClientRequestHandler(queue) { _, headers in
      let origin = headers.first { $0.name.lowercased() == "origin" }?.value
      let allowed = gate.withLock { $0.allows(origin: origin, now: Date()) }
      return NWProtocolWebSocket.Response(status: allowed ? .accept : .reject, subprotocol: nil)
    }
    let parameters = NWParameters.tcp
    parameters.defaultProtocolStack.applicationProtocols.insert(socket, at: 0)
    parameters.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: port)
    parameters.acceptLocalOnly = true
    parameters.allowLocalEndpointReuse = false
    guard let listener = try? NWListener(using: parameters) else { return listen(at: index + 1) }
    self.listener = listener
    listener.stateUpdateHandler = { [weak self] state in
      Task { @MainActor in
        guard let self, self.listener === listener else { return }
        switch state {
        case .ready:
          self.port = port.rawValue
          self.onChange?()
        case .failed:
          // Taken by something else: the next port.
          listener.cancel()
          self.listener = nil
          self.listen(at: index + 1)
        default: break
        }
      }
    }
    listener.newConnectionHandler = { [weak self] connection in
      Task { @MainActor in self?.accept(connection) }
    }
    listener.start(queue: queue)
  }

  private func accept(_ incoming: NWConnection) {
    // The origin was checked in the handshake; the extension id it carried is read again from the first frame.
    var answered = false
    incoming.stateUpdateHandler = { [weak self] state in
      Task { @MainActor in
        guard let self else { return }
        switch state {
        case .failed, .cancelled:
          if self.connection === incoming { self.drop() }
        default: break
        }
      }
    }
    incoming.start(queue: queue)
    receive(incoming) { [weak self] text in
      guard let self else { return }
      if !answered {
        answered = true
        self.opening(incoming, text)
      } else if self.connection === incoming {
        self.frame(text)
      }
    }
    // Five seconds to say pair or hello.
    Task { [weak self] in
      try? await Task.sleep(for: .seconds(5))
      guard let self, !answered, self.connection !== incoming else { return }
      incoming.cancel()
    }
  }

  private func receive(_ connection: NWConnection, _ handle: @escaping @MainActor (String) -> Void) {
    connection.receiveMessage { [weak self] data, context, _, error in
      guard error == nil else {
        connection.cancel()
        return
      }
      let metadata = context?.protocolMetadata(definition: NWProtocolWebSocket.definition) as? NWProtocolWebSocket.Metadata
      if metadata?.opcode == .close {
        connection.cancel()
        return
      }
      if let data, metadata?.opcode == .text {
        let text = String(decoding: data, as: UTF8.self)
        Task { @MainActor in handle(text) }
      }
      Task { @MainActor in self?.receive(connection, handle) }
    }
  }

  /// The first frame: pair or hello.
  private func opening(_ incoming: NWConnection, _ text: String) {
    let outcome: BrowserPairing.Outcome
    let browser: Value
    switch ExtensionFrame.decode(text) {
    case .pair(let code, let info, let extensionId):
      outcome = pairing.pair(code: code, extensionId: extensionId, now: Date(), secret: BrowserPairing.newSecret)
      browser = info
      if case .ready = outcome { store.write(pairing.paired) }
    case .hello(let secret, let info):
      outcome = pairing.hello(secret: secret, extensionId: pairing.paired?.extensionId ?? "")
      browser = info
    default:
      incoming.cancel()
      return
    }
    switch outcome {
    case .refused(let reason):
      write(["type": "refused", "reason": .string(reason)], to: incoming) { incoming.cancel() }
      onChange?()
    case .ready(let secret):
      // A newer connection of the extension (a restarted service worker) takes over.
      drop()
      connection = incoming
      self.browser = browser
      if let secret { write(["type": "paired", "secret": .string(secret)], to: incoming) }
      write(["type": "ready", "blocked": .array(blocked.map(Value.string))], to: incoming)
      onChange?()
    }
  }

  private func frame(_ text: String) {
    switch ExtensionFrame.decode(text) {
    case .result(let id, let result): pending.removeValue(forKey: id)?.resume(returning: result)
    case .error(let id, let message):
      pending.removeValue(forKey: id)?.resume(throwing: LinkCallError(code: "failed", message: message))
    case .event(let event):
      if event["type"].text == "download" { download(event) } else { onEvent?(event, nil) }
    case .ping: send(["type": "pong"])
    default: break
    }
  }

  /// A finished download: the file goes with the event when it fits the server's limit.
  private func download(_ event: Value) {
    let path = event["path"].text
    let limit = transferBytes()
    Task.detached { [weak self] in
      let url = URL(fileURLWithPath: path)
      let values = try? url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey])
      var file: Data?
      if values?.isRegularFile == true, let size = values?.fileSize, size <= limit {
        file = try? Data(contentsOf: url, options: .mappedIfSafe)
      }
      let read = file
      await MainActor.run { self?.onEvent?(event, read) }
    }
  }

  private func drop() {
    let had = connection != nil || browser != nil
    connection?.cancel()
    connection = nil
    browser = nil
    let waiting = pending
    pending.removeAll()
    for continuation in waiting.values {
      continuation.resume(throwing: LinkCallError(code: "unavailable", message: "The owner's browser disconnected."))
    }
    if had { onChange?() }
  }

  private func send(_ frame: Value) {
    guard let connection else { return }
    write(frame, to: connection)
  }

  private func write(_ frame: Value, to connection: NWConnection, then: (@Sendable () -> Void)? = nil) {
    let metadata = NWProtocolWebSocket.Metadata(opcode: .text)
    let context = NWConnection.ContentContext(identifier: "frame", metadata: [metadata])
    connection.send(
      content: Data(LinkWire.text(frame).utf8), contentContext: context, isComplete: true,
      completion: .contentProcessed { _ in then?() })
  }
}

/// Where the paired extension's secret is kept.
protocol BrowserPairingStore {
  func read() -> BrowserPairing.Paired?
  func write(_ paired: BrowserPairing.Paired?)
}

/// The Keychain, in Rei's access group (data protection keychain), for team-signed builds.
struct KeychainPairingStore: BrowserPairingStore {
  let team: String
  private var query: [String: Any] {
    [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: "org.rei.link.browser",
      kSecAttrAccount as String: "extension",
      kSecAttrAccessGroup as String: "\(team).\(LinkIdentity.appBundleId)",
      kSecUseDataProtectionKeychain as String: true,
    ]
  }

  func read() -> BrowserPairing.Paired? {
    var request = query
    request[kSecReturnData as String] = true
    var result: CFTypeRef?
    guard SecItemCopyMatching(request as CFDictionary, &result) == errSecSuccess, let data = result as? Data else {
      return nil
    }
    return try? JSONDecoder().decode(BrowserPairing.Paired.self, from: data)
  }

  func write(_ paired: BrowserPairing.Paired?) {
    SecItemDelete(query as CFDictionary)
    guard let paired, let data = try? JSONEncoder().encode(paired) else { return }
    var item = query
    item[kSecValueData as String] = data
    item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
    SecItemAdd(item as CFDictionary, nil)
  }
}

/// Development only (DevLink): a 0600 file in the temporary folder.
struct FilePairingStore: BrowserPairingStore {
  let url: URL

  /// An ad hoc build outside development never serves (Rei Link quits); this keeps nothing.
  static let unavailable = FilePairingStore(url: URL(fileURLWithPath: "/dev/null"))

  func read() -> BrowserPairing.Paired? {
    (try? Data(contentsOf: url)).flatMap { try? JSONDecoder().decode(BrowserPairing.Paired.self, from: $0) }
  }

  func write(_ paired: BrowserPairing.Paired?) {
    guard let paired, let data = try? JSONEncoder().encode(paired) else {
      try? FileManager.default.removeItem(at: url)
      return
    }
    try? data.write(to: url, options: .atomic)
    try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
  }
}

extension Data {
  /// Lowercase hex SHA-256.
  var sha256: String { SHA256.hash(data: self).map { String(format: "%02x", $0) }.joined() }
}
