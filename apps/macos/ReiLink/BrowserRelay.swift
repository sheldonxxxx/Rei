import CryptoKit
import Foundation
import Network
import os
import Security

/// The owner's browser, through the Rei extension (docs/device-link.md, "Your browser"). While lending the browser is
/// on, Rei Link listens on the first free loopback port of 47610–47619; the paired extension connects, and Rei Link
/// forwards the link's `browser` channel to it both ways. Pairing uses an ephemeral P-256 ECDH exchange and a
/// code-derived key, and every connect proves both sides with HMAC-SHA256 before calls flow. Fallback downloads
/// reported through `chrome.downloads` (such as during human takeover) are read here and sent to the server as file
/// transfers.
@MainActor
final class BrowserRelay {
  static let ports: [UInt16] = Array(47610...47619)

  /// The browser while its extension is connected and authenticated: the offer's `{name, version, extension}`.
  private(set) var browser: Value?
  private(set) var port: UInt16?
  /// Fired when the browser connects or goes, pairing changes, or the listener stops.
  var onChange: (@MainActor () -> Void)?
  /// An event from the browser for the link, with the file of a finished download when it fits.
  var onEvent: (@MainActor (_ event: Value, _ file: BrowserDownloadFile?) -> Void)?
  /// The largest file sent with a download event (the server's limit).
  var transferBytes: () -> Int = { 0 }
  /// App-owned fallback folder for downloads (`~/Library/Application Support/Rei/Downloads`, mode 0700).
  private(set) var downloadDir: URL?
  /// Why staging could not be prepared, shown in This Mac → Browser.
  private(set) var downloadProblem: String?
  /// Optional extra copy to `~/Downloads` when the owner turns that setting on.
  var saveToDownloads = false
  /// "group" (collapsed, muted "Rei" group in the active window) or "window".
  private var tabPlacement = "group"
  /// Staging paths awaiting `download.ack` (downloadId → path).
  private var stagedFiles: [String: String] = [:]

  private struct PendingPair {
    let code: String
    let extensionId: String
    let browser: Value
    let channelKey: Data
    let aad: Data
    let expectedClientHmac: String
  }

  private struct PendingAuth {
    let extensionId: String
    let browser: Value
    let secret: String
    let expectedClientHmac: String
  }

  private enum HandshakeState {
    case opening
    case pair(PendingPair)
    case awaitHello
    case auth(PendingAuth)
  }

  private var handshakes: [ObjectIdentifier: (connection: NWConnection, state: HandshakeState)] = [:]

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
    let staging = BrowserDownloadFiles.stagingURL()
    switch BrowserDownloadFiles.ensureStagingDirectory(staging) {
    case .success(let url):
      downloadDir = url
    case .failure(let error):
      downloadDir = nil
      downloadProblem = BrowserDownloadFiles.errorMessage(error, path: staging.path, staging: nil)
    }
  }

  var paired: Bool { pairing.paired != nil }
  var code: (value: String, expires: Date)? { pairing.shown(now: Date()) }

  /// Listens while `on`; stopping drops the extension, which closes the tabs Rei opened.
  func set(on: Bool, blocked: [String], saveToDownloads: Bool = false, tabPlacement: String = "group") {
    self.saveToDownloads = saveToDownloads
    if tabPlacement != self.tabPlacement {
      self.tabPlacement = tabPlacement
      send(["type": "settings", "settings": ["tabPlacement": .string(tabPlacement)]])
    }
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
      cancelHandshakes()
      drop()
    }
  }

  /// Opens pairing and returns the formatted `XXXX-XXXX` code Rei.app shows.
  func beginPairing() -> String {
    let code = pairing.begin(now: Date())
    onChange?()
    return BrowserPairing.format(code)
  }

  /// Forgets the paired extension and drops it.
  func unpair() {
    pairing.forget()
    store.write(nil)
    cancelHandshakes()
    drop()
  }

  /// A call from the server on the `browser` channel.
  func call(_ method: String, _ params: Value) async throws -> Value {
    if method == "download.ack" {
      let id = params["downloadId"].text
      let saved = params["saved"].flag
      if let path = stagedFiles.removeValue(forKey: id) {
        BrowserDownloadFiles.cleanupStaged(path: path, saved: saved, staging: downloadDir)
      }
      return .object([:])
    }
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
    // Only an extension origin gets past the handshake (the paired one, or any while a code is open); web pages never do.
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
    let key = ObjectIdentifier(incoming)
    handshakes[key] = (incoming, .opening)
    incoming.stateUpdateHandler = { [weak self] state in
      Task { @MainActor in
        guard let self else { return }
        switch state {
        case .failed, .cancelled:
          if self.connection === incoming {
            self.drop()
          } else {
            self.abandonHandshake(incoming)
          }
        default: break
        }
      }
    }
    incoming.start(queue: queue)
    receive(incoming) { [weak self] text in
      guard let self else { return }
      self.handle(incoming, text)
    }
    // Five seconds to finish pairing or prove the stored secret.
    Task { [weak self] in
      try? await Task.sleep(for: .seconds(5))
      guard let self, self.handshakes[key] != nil else { return }
      self.abandonHandshake(incoming)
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

  private func cancelHandshakes() {
    let waiting = handshakes
    handshakes.removeAll()
    for entry in waiting.values { entry.connection.cancel() }
  }

  /// A pending pairing challenge that fails or closes without its proof counts as a wrong try.
  private func countPairFailure(_ state: HandshakeState) {
    guard case .pair(let pending) = state else { return }
    let now = Date()
    guard pairing.shown(now: now)?.value == pending.code else { return }
    pairing.failAttempt(now: now)
    onChange?()
  }

  /// Drops an unfinished connection.
  private func abandonHandshake(_ incoming: NWConnection) {
    guard let entry = handshakes.removeValue(forKey: ObjectIdentifier(incoming)) else { return }
    countPairFailure(entry.state)
  }

  private func activePairCount() -> Int {
    handshakes.values.filter {
      if case .pair = $0.state { return true }
      return false
    }.count
  }

  private func refuse(_ incoming: NWConnection, _ reason: String) {
    if let entry = handshakes.removeValue(forKey: ObjectIdentifier(incoming)) {
      countPairFailure(entry.state)
    }
    write(["type": "refused", "reason": .string(reason)], to: incoming) { incoming.cancel() }
  }

  // MARK: Handshake

  private func handle(_ incoming: NWConnection, _ text: String) {
    if connection === incoming {
      frame(text)
      return
    }
    let key = ObjectIdentifier(incoming)
    guard let entry = handshakes[key] else {
      incoming.cancel()
      return
    }
    guard let decoded = ExtensionFrame.decode(text) else {
      refuse(incoming, "The browser sent a frame Rei Link could not read.")
      return
    }
    switch entry.state {
    case .opening:
      switch decoded {
      case .pair(let browser, let extensionId, let publicKey, let salt, let clientNonce):
        startPair(incoming, extensionId: extensionId, browser: browser, publicKey: publicKey, salt: salt,
                  clientNonce: clientNonce)
      case .hello(let extensionId, let browser, let clientNonce):
        startChallenge(incoming, extensionId: extensionId, browser: browser, clientNonce: clientNonce)
      default:
        refuse(incoming, "The browser sent an unexpected frame.")
      }
    case .pair(let pending):
      guard case .pairAuth(let hmac) = decoded else {
        refuse(incoming, "The browser sent an unexpected frame.")
        return
      }
      finishPair(incoming, pending: pending, hmac: hmac)
    case .awaitHello:
      guard case .hello(let extensionId, let browser, let clientNonce) = decoded else {
        refuse(incoming, "The browser sent an unexpected frame.")
        return
      }
      startChallenge(incoming, extensionId: extensionId, browser: browser, clientNonce: clientNonce)
    case .auth(let pending):
      guard case .auth(let hmac) = decoded else {
        refuse(incoming, "The browser sent an unexpected frame.")
        return
      }
      finishAuth(incoming, pending: pending, hmac: hmac)
    }
  }

  private func startPair(
    _ incoming: NWConnection, extensionId: String, browser: Value, publicKey: String, salt: String,
    clientNonce: String
  ) {
    let now = Date()
    guard let open = pairing.shown(now: now) else {
      refuse(
        incoming,
        "Rei is not pairing now. In Rei, open Settings → This Mac → Browser and choose Pair a Browser.")
      return
    }
    guard pairing.canStartPair(active: activePairCount(), now: now) else {
      refuse(incoming, "Too many pairing attempts. In Rei, choose Pair a Browser again.")
      return
    }
    guard BrowserPairing.validExtensionId(extensionId), BrowserPairing.isNonce(clientNonce) else {
      refuse(incoming, "The browser's pairing request was not valid.")
      return
    }
    guard let port = self.port,
      let clientPublicKey = BrowserPairing.data(base64URL: publicKey), clientPublicKey.count == 65,
      let saltBytes = BrowserPairing.data(base64URL: salt), saltBytes.count == 32,
      let challenge = BrowserPairing.pairChallenge(
        code: open.value, salt: saltBytes, port: port, route: BrowserPairing.route,
        clientPublicKey: clientPublicKey, clientNonce: clientNonce)
    else {
      refuse(incoming, "The browser's pairing request was not valid.")
      return
    }
    let pending = PendingPair(
      code: open.value, extensionId: extensionId, browser: browser, channelKey: challenge.channelKey,
      aad: challenge.aad, expectedClientHmac: challenge.clientHmac)
    handshakes[ObjectIdentifier(incoming)] = (incoming, .pair(pending))
    write(
      [
        "type": "pair_challenge", "publicKey": .string(challenge.serverPublicKey),
        "serverNonce": .string(challenge.serverNonce), "hmac": .string(challenge.serverHmac),
      ], to: incoming)
  }

  private func finishPair(_ incoming: NWConnection, pending: PendingPair, hmac: String) {
    let now = Date()
    guard let open = pairing.shown(now: now), open.value == pending.code else {
      let reason =
        pairing.shown(now: now) == nil
        ? "Rei is not pairing now. In Rei, open Settings → This Mac → Browser and choose Pair a Browser."
        : "That code is not the one Rei shows."
      refuse(incoming, reason)
      return
    }
    guard BrowserPairing.isNonce(hmac), BrowserPairing.equal(pending.expectedClientHmac, hmac) else {
      refuse(incoming, "That code is not the one Rei shows.")
      return
    }
    let secret = BrowserPairing.newSecret()
    guard let sealed = BrowserPairing.seal(secret: secret, channelKey: pending.channelKey, aad: pending.aad),
      let paired = pairing.complete(
        code: pending.code, extensionId: pending.extensionId, secret: secret, now: now)
    else {
      refuse(incoming, "Rei could not finish pairing.")
      return
    }
    store.write(paired)
    handshakes[ObjectIdentifier(incoming)] = (incoming, .awaitHello)
    write(
      [
        "type": "paired", "iv": .string(sealed.iv), "ciphertext": .string(sealed.ciphertext),
        "tag": .string(sealed.tag),
      ], to: incoming)
    onChange?()
  }

  private func startChallenge(
    _ incoming: NWConnection, extensionId: String, browser: Value, clientNonce: String
  ) {
    guard BrowserPairing.validExtensionId(extensionId), BrowserPairing.isNonce(clientNonce),
      let paired = pairing.paired(for: extensionId), let port = self.port
    else {
      refuse(
        incoming,
        "This browser is no longer paired with Rei. Pair it again under Settings → This Mac → Browser.")
      return
    }
    let serverNonce = BrowserPairing.newNonce()
    let serverHmac = BrowserPairing.authHmac(
      secret: paired.secret, role: "server", port: port, route: BrowserPairing.route,
      clientNonce: clientNonce, serverNonce: serverNonce)
    let clientHmac = BrowserPairing.authHmac(
      secret: paired.secret, role: "client", port: port, route: BrowserPairing.route,
      clientNonce: clientNonce, serverNonce: serverNonce)
    let pending = PendingAuth(
      extensionId: extensionId, browser: browser, secret: paired.secret, expectedClientHmac: clientHmac)
    handshakes[ObjectIdentifier(incoming)] = (incoming, .auth(pending))
    write(
      ["type": "challenge", "serverNonce": .string(serverNonce), "hmac": .string(serverHmac)],
      to: incoming)
  }

  private func finishAuth(_ incoming: NWConnection, pending: PendingAuth, hmac: String) {
    guard BrowserPairing.isNonce(hmac), let paired = pairing.paired(for: pending.extensionId),
      BrowserPairing.equal(paired.secret, pending.secret),
      BrowserPairing.equal(pending.expectedClientHmac, hmac)
    else {
      refuse(
        incoming,
        "This browser is no longer paired with Rei. Pair it again under Settings → This Mac → Browser.")
      return
    }
    handshakes.removeValue(forKey: ObjectIdentifier(incoming))
    // A newer connection of the extension (a restarted service worker) takes over.
    drop()
    connection = incoming
    self.browser = pending.browser
    var ready: Value = [
      "type": "ready", "blocked": .array(blocked.map(Value.string)),
      "settings": ["tabPlacement": .string(tabPlacement)],
    ]
    if let downloadDir { ready["downloadDir"] = .string(downloadDir.path) }
    write(ready, to: incoming)
    onChange?()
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

  /// A finished download: retry the rename briefly, report structured errors, and stream the file when it fits.
  private func download(_ event: Value) {
    if event["state"].text == "interrupted" {
      var next = event
      if next["fileError"].text.isEmpty {
        let detail = next["error"].text
        if !detail.isEmpty { next["fileError"] = .string("The download was interrupted: \(detail)") }
      }
      onEvent?(next, nil)
      return
    }
    let path = event["path"].text
    let declared = Int(event["size"].numeric)
    let limit = transferBytes()
    let maxBytes = limit > 0 ? limit : Int.max
    let downloadDir = self.downloadDir
    let copy = saveToDownloads
    let downloadId = event["downloadId"].text
    Task.detached { [weak self] in
      let result: Result<BrowserDownloadFile, Error>
      if path.isEmpty {
        result = .failure(BrowserDownloadError.missing(path))
      } else if limit > 0 && declared > limit {
        result = .failure(BrowserDownloadError.tooLarge(limit))
      } else {
        do {
          let file = try await BrowserDownloadFiles.prepare(path: path, limit: maxBytes, staging: downloadDir)
          if copy {
            let downloads = BrowserDownloadFiles.downloadsDirectory()
            if !BrowserDownloadFiles.isInside(path, downloads) {
              _ = try? BrowserDownloadFiles.copyToDownloads(path: path, destination: downloads)
            }
          }
          result = .success(file)
        } catch {
          result = .failure(error)
        }
      }
      await MainActor.run {
        guard let self else { return }
        switch result {
        case .success(let file):
          if !downloadId.isEmpty { self.stagedFiles[downloadId] = file.path }
          self.onEvent?(event, file)
        case .failure(let error):
          var next = event
          next["fileError"] = .string(
            BrowserDownloadFiles.errorMessage(error, path: path, staging: self.downloadDir))
          self.onEvent?(next, nil)
        }
      }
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
