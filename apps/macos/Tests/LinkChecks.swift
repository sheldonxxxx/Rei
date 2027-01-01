import Foundation
import Network

/// Checks for Rei Link: the connection to the server, and the programs it starts.
extension Checks {
  /// A dead or refused connection, against a WebSocket server on this Mac.
  @MainActor static func linkConnectionChecks() async throws {
    let fixture = try JSONDecoder().decode(
      Value.self, from: Data(contentsOf: URL(fileURLWithPath: "../../packages/protocol/fixtures/device-link.json")))
    let welcome = LinkWire.text(fixture["serverToDevice"].list[0])

    // Another copy took over. What the folder streams do as they end must not connect again before its time.
    let taken = try LinkServer(welcome: welcome, closing: (4409, "replaced"))
    let takenAddress = try await taken.start()
    defer { taken.stop() }
    let first = LinkClient()
    let target = (server: takenAddress, token: "t1")
    first.set(target: target, offers: LinkWire.Offers())
    try await until("first welcome") { first.state == .lending }
    first.openStream(
      LinkWire.newStreamId(),
      LinkClient.Stream(onData: { _ in }, onClose: { first.set(target: target, offers: LinkWire.Offers()) }))
    try await until("take over") { first.problem?.contains("took over") == true }
    first.set(target: target, offers: LinkWire.Offers())
    try await Task.sleep(for: .milliseconds(800))
    precondition(taken.connections == 1, "connected \(taken.connections) times after another copy took over")
    first.set(target: nil, offers: LinkWire.Offers())

    // A refused sign-in is not tried again until it changes.
    let refusing = try LinkServer(welcome: welcome, closing: (4401, "denied"))
    let refusingAddress = try await refusing.start()
    defer { refusing.stop() }
    let second = LinkClient()
    let refused = (server: refusingAddress, token: "t1")
    second.set(target: refused, offers: LinkWire.Offers())
    try await until("second welcome") { second.state == .lending }
    second.openStream(
      LinkWire.newStreamId(),
      LinkClient.Stream(onData: { _ in }, onClose: { second.set(target: refused, offers: LinkWire.Offers()) }))
    try await until("refusal") { second.state == .signInAgain }
    second.set(target: refused, offers: LinkWire.Offers())
    try await Task.sleep(for: .milliseconds(500))
    precondition(
      refusing.connections == 1 && second.state == .signInAgain, "tried a refused sign-in \(refusing.connections) times")
    second.set(target: (server: refusingAddress, token: "t2"), offers: LinkWire.Offers())
    try await until("new sign-in") { refusing.connections == 2 }
    second.set(target: nil, offers: LinkWire.Offers())

    // No pong: the connection is dead though nothing closed it, and a new one starts.
    let silent = try LinkServer(welcome: welcome, answersPings: false)
    let silentAddress = try await silent.start()
    defer { silent.stop() }
    let third = LinkClient(pingEvery: .milliseconds(200), pongWithin: .milliseconds(300))
    third.set(target: (server: silentAddress, token: "t1"), offers: LinkWire.Offers())
    try await until("a second connection after no pong") { silent.connections >= 2 }
    third.set(target: nil, offers: LinkWire.Offers())

    // Pongs keep it, also when it is checked after the Mac wakes.
    let healthy = try LinkServer(welcome: welcome)
    let healthyAddress = try await healthy.start()
    defer { healthy.stop() }
    let fourth = LinkClient(
      pingEvery: .milliseconds(200), pongWithin: .milliseconds(700), quickPongWithin: .milliseconds(700))
    fourth.set(target: (server: healthyAddress, token: "t1"), offers: LinkWire.Offers())
    try await until("fourth welcome") { fourth.state == .lending }
    fourth.checkConnection()
    try await Task.sleep(for: .milliseconds(1500))
    precondition(healthy.connections == 1 && fourth.state == .lending, "a healthy link was dropped")
    fourth.set(target: nil, offers: LinkWire.Offers())
    print("PASS device link: taken over, refused, dead and healthy connections")
  }

  /// Programs that hang, leave children behind, or start from a slow login shell.
  @MainActor static func linkProgramChecks() async throws {
    let folder = FileManager.default.temporaryDirectory.appending(path: "rei-programs-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: folder) }
    func start(_ script: String, _ echo: Echo) throws -> McpProcess {
      let server = McpServerConfig(key: "sh", name: "Sh", command: "sh", arguments: ["-c", script])
      return try McpProcess.start(
        McpLaunch.resolve(server, path: "/bin:/usr/bin", values: [:]), log: McpLog(url: folder.appending(path: "sh.log")),
        output: { echo.add($0) }, exited: { code, _ in echo.exit(code) })
    }

    // More than a pipe holds arrives whole and in order.
    let copied = Echo()
    let copy = try start("exec cat", copied)
    let large = String(repeating: "0123456789", count: 60_000)
    copy.write(Data(large.utf8))
    copy.write(Data("end".utf8))
    try await until("a large write") { copied.text.utf8.count >= large.utf8.count + 3 }
    precondition(copied.text == large + "end")
    copy.stop()
    try await until("cat exit") { copied.code != nil }

    // A program that never reads still stops, with a write waiting.
    let hung = Echo()
    let sleeper = try start("exec sleep 60", hung)
    sleeper.write(Data(count: 1_000_000))
    try await Task.sleep(for: .milliseconds(200))
    sleeper.stop()
    sleeper.stop()
    try await until("a hung program's exit") { hung.code != nil }

    // What a wrapper started ends with it, also when it ignores SIGTERM.
    for script in ["sleep 60 & echo $!; exit 0", "(trap '' TERM; sleep 60) & echo $!; exit 0"] {
      let wrapper = Echo()
      let process = try start(script, wrapper)
      try await until("the wrapper's exit") { wrapper.code != nil && wrapper.text.hasSuffix("\n") }
      guard let child = pid_t(wrapper.text.trimmingCharacters(in: .whitespacesAndNewlines)), child > 1 else {
        throw ClientError.server("No child process id in \(wrapper.text)")
      }
      try await until("the child's end") { kill(child, 0) != 0 }
      process.write(Data("late".utf8))
      process.stop()
    }

    // The login shell: a program its start-up files leave running does not hold up the answer, and a shell that never
    // answers gives the default.
    func shell(_ name: String, _ script: String) throws -> String {
      let file = folder.appending(path: name)
      try Data("#!/bin/sh\n\(script)\n".utf8).write(to: file)
      try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: file.path)
      return file.path
    }
    var started = Date()
    let busy = try shell("busy", "sleep 15 &\nPATH=/opt/rei-check/bin:/usr/bin:/bin\nexport PATH\nexec /bin/sh -c \"$4\"")
    let path = McpLaunch.loginPath(shell: busy)
    precondition(path == "/opt/rei-check/bin:/usr/bin:/bin" && Date().timeIntervalSince(started) < 4, path)
    started = Date()
    let silent = McpLaunch.loginPath(shell: try shell("silent", "sleep 15"), limit: 0.5)
    precondition(silent == McpLaunch.fallbackPath && Date().timeIntervalSince(started) < 4, silent)
    print("PASS programs that hang, wrappers that leave children, and slow login shells")
  }

  /// One lent folder that now points elsewhere is left out; the others stay lent.
  @MainActor static func movedFolderChecks() async throws {
    let files = FileManager.default
    let root = files.temporaryDirectory.appending(path: "rei-moved-\(UUID().uuidString)")
    defer { try? files.removeItem(at: root) }
    let stays = root.appending(path: "stays")
    let moves = root.appending(path: "moves")
    let other = root.appending(path: "other")
    for folder in [stays, moves, other] { try files.createDirectory(at: folder, withIntermediateDirectories: true) }
    func config(_ key: String, _ url: URL) -> FolderConfig {
      FolderConfig(key: key, name: key, path: url.path, resolvedPath: FolderConfig.resolve(url.path))
    }
    var settings = LinkSettings()
    settings.foldersEnabled = true
    settings.folders = [config("stays", stays), config("moves", moves)]
    let streams = EnvStreams(client: LinkClient())
    streams.set(settings, lending: true)
    func offered() -> [String] { streams.offer["folders"].list.map { $0["key"].text } }
    precondition(offered() == ["stays", "moves"])
    try files.removeItem(at: moves)
    try files.createSymbolicLink(at: moves, withDestinationURL: other)
    func open() async -> LinkCallError? {
      do {
        _ = try await streams.call("env", "open", ["stream": .string(LinkWire.newStreamId()), "token": "abc123"])
        return nil
      } catch { return error as? LinkCallError }
    }
    // This check has no pi-env beside it: getting as far as starting it is the point.
    let one = await open()
    precondition(one?.code == "unavailable" && one?.message.contains("pi-env") == true, "\(String(describing: one))")
    precondition(offered() == ["stays"])
    settings.folders.removeFirst()
    streams.set(settings, lending: true)
    let none = await open()
    precondition(none?.code == "refused" && none?.message.contains("moves") == true, "\(String(describing: none))")
    print("PASS a moved folder is left out and the other lent folders go on")
  }
}

/// A WebSocket server on this Mac: it welcomes each connection, closes it a moment later when told to, and can leave
/// pings unanswered.
final class LinkServer: @unchecked Sendable {
  private let queue = DispatchQueue(label: "rei.checks.link")
  private let listener: NWListener
  private let welcome: String
  private let closing: (code: UInt16, reason: String)?
  private let lock = NSLock()
  private var held: [NWConnection] = []

  init(welcome: String, closing: (code: UInt16, reason: String)? = nil, answersPings: Bool = true) throws {
    let options = NWProtocolWebSocket.Options()
    options.autoReplyPing = answersPings
    let parameters = NWParameters.tcp
    parameters.defaultProtocolStack.applicationProtocols.insert(options, at: 0)
    listener = try NWListener(using: parameters, on: .any)
    self.welcome = welcome
    self.closing = closing
  }

  /// How many connections there have been.
  var connections: Int { lock.withLock { held.count } }

  /// Starts it and answers its address.
  func start() async throws -> String {
    listener.newConnectionHandler = { [weak self] connection in self?.accept(connection) }
    let port: UInt16 = try await withCheckedThrowingContinuation { continuation in
      final class Once: @unchecked Sendable { var resumed = false }
      let once = Once()
      listener.stateUpdateHandler = { [listener] state in
        guard !once.resumed else { return }
        switch state {
        case .ready:
          once.resumed = true
          continuation.resume(returning: listener.port?.rawValue ?? 0)
        case .failed(let error):
          once.resumed = true
          continuation.resume(throwing: error)
        default: break
        }
      }
      listener.start(queue: queue)
    }
    return "http://127.0.0.1:\(port)"
  }

  func stop() {
    listener.cancel()
    for connection in lock.withLock({ held }) { connection.cancel() }
  }

  private func accept(_ connection: NWConnection) {
    lock.withLock { held.append(connection) }
    connection.start(queue: queue)
    read(connection)
    send(connection, NWProtocolWebSocket.Metadata(opcode: .text), welcome)
    guard let closing else { return }
    queue.asyncAfter(deadline: .now() + 0.5) { [weak self] in
      let metadata = NWProtocolWebSocket.Metadata(opcode: .close)
      metadata.closeCode = .privateCode(closing.code)
      self?.send(connection, metadata, closing.reason)
    }
  }

  private func read(_ connection: NWConnection) {
    connection.receiveMessage { [weak self] _, _, _, error in
      if error == nil { self?.read(connection) }
    }
  }

  private func send(_ connection: NWConnection, _ metadata: NWProtocolWebSocket.Metadata, _ text: String) {
    connection.send(
      content: Data(text.utf8), contentContext: NWConnection.ContentContext(identifier: "link", metadata: [metadata]),
      isComplete: true, completion: .contentProcessed { _ in })
  }
}
