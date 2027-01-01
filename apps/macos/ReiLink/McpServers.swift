import Darwin
import Foundation
import Security

/// The owner's local MCP servers (ADR 0033, ticket 07). Rei Link does not speak MCP: it starts the server's program
/// when the Rei server opens its `mcp:<key>` stream and relays the program's stdin and stdout as that stream's bytes.
/// The program runs outside any sandbox (the owner chose it), with the owner's login-shell `PATH` and only the
/// environment the owner gave it. stderr goes to `~/Library/Logs/Rei/mcp-<key>.log`.
@MainActor
final class McpServers {
  /// A server with no traffic for this long is stopped; the next call starts it again.
  static let idleLimit: TimeInterval = 600
  /// Starts allowed per server per minute, so a server that crashes at once does not spin.
  static let startsPerMinute = 3

  var onChange: (@MainActor () -> Void)?

  private let client: LinkClient
  private let secrets: McpSecretStore
  private let logs: URL
  private let loginPath: Task<String, Never>
  private var servers: [McpServerConfig] = []
  private var lending = false
  private var running: [String: Running] = [:]
  private var starts: [String: [Date]] = [:]
  private var errors: [String: String] = [:]
  /// The environment names that have a saved value, by server key (read from the store once).
  private var saved: [String: Set<String>] = [:]
  private var idle: Task<Void, Never>?

  private struct Running {
    let stream: String
    let process: McpProcess
    var lastActive: Date
  }

  init(client: LinkClient, secrets: McpSecretStore) {
    self.client = client
    self.secrets = secrets
    logs = FileManager.default.urls(for: .libraryDirectory, in: .userDomainMask)[0]
      .appending(path: "Logs/Rei", directoryHint: .isDirectory)
    loginPath = Task.detached { McpLaunch.loginPath() }
  }

  /// The servers to lend, from the settings. Changed, disabled and removed servers stop; removed ones lose their
  /// saved environment values.
  func set(_ next: [McpServerConfig], lending: Bool) {
    let before = Dictionary(servers.map { ($0.key, $0) }, uniquingKeysWith: { a, _ in a })
    for gone in before.keys where !next.contains(where: { $0.key == gone }) {
      secrets.write(gone, [:])
      saved[gone] = nil
      errors[gone] = nil
    }
    servers = next
    self.lending = lending
    for key in running.keys {
      let server = next.first { $0.key == key }
      if !lending || server?.enabled != true || server != before[key] { stop(key) }
    }
    if lending, idle == nil { watchIdle() }
    if !lending {
      idle?.cancel()
      idle = nil
    }
    onChange?()
  }

  /// What the link offers: the enabled servers.
  var offers: [Value] { lending ? lendable.map(\.offer) : [] }

  var status: [McpServerStatus] {
    servers.map { server in
      let have = savedNames(server.key)
      return McpServerStatus(
        key: server.key, running: running[server.key] != nil, lastError: errors[server.key],
        missing: server.environment.filter { !have.contains($0) })
    }
  }

  /// The names of servers running now, for the status item.
  var inUse: [String] { servers.filter { running[$0.key] != nil }.map(\.name) }

  /// New environment values from Rei.app: kept in the Keychain, never in the settings or an offer.
  func setSecrets(_ update: McpSecretsUpdate) {
    guard let server = servers.first(where: { $0.key == update.key }) else { return }
    var values = secrets.read(update.key)
    for (name, value) in update.values where server.environment.contains(name) {
      values[name] = value.isEmpty ? nil : value
    }
    values = values.filter { server.environment.contains($0.key) }
    secrets.write(update.key, values)
    saved[update.key] = Set(values.keys)
    // A running server keeps the environment it started with: restart it on the next call.
    if running[update.key] != nil { stop(update.key) }
    onChange?()
  }

  /// Rei Link is quitting: every program gets SIGTERM now (they are in their own process groups, so nothing else
  /// would stop them; a stdio server also exits when its stdin closes with Rei Link).
  func terminateAll() {
    for run in running.values { run.process.terminateNow() }
    running.removeAll()
  }

  // ---- the `mcp:<key>` channel ----

  func call(_ channel: String, _ method: String, _ params: Value) async throws -> Value {
    guard method == "open", channel.hasPrefix("mcp:") else {
      throw LinkCallError(code: "unavailable", message: "Rei Link does not know that MCP request.")
    }
    let key = String(channel.dropFirst(4))
    let stream = params["stream"].text
    guard LinkWire.streamFrame(stream, Data()) != nil else {
      throw LinkCallError(code: "failed", message: "The request named no stream.")
    }
    let path = await loginPath.value
    // The owner may have changed something while the PATH was read.
    guard let server = lendable.first(where: { $0.key == key }) else {
      throw LinkCallError(code: "unavailable", message: "This Mac no longer lends that MCP server.")
    }
    if running[key] != nil { stop(key) }
    let now = Date()
    let recent = (starts[key] ?? []).filter { now.timeIntervalSince($0) < 60 }
    guard recent.count < Self.startsPerMinute else {
      throw LinkCallError(
        code: "unavailable",
        message: "\(server.name) on this Mac stopped \(recent.count) times in the last minute, so Rei Link is not "
          + "starting it again yet. Its log is in ~/Library/Logs/Rei.")
    }
    starts[key] = recent + [now]
    let process: McpProcess
    do {
      let launch = try McpLaunch.resolve(server, path: path, values: secrets.read(key))
      let log = McpLog(url: logs.appending(path: "mcp-\(key).log"))
      log.note("started \(ISO8601DateFormatter().string(from: now)): \(launch.executable) \(server.arguments.joined(separator: " "))")
      process = try McpProcess.start(
        launch, log: log,
        output: { data in DispatchQueue.main.async { MainActor.assumeIsolated { self.output(key, stream, data) } } },
        exited: { code, line in
          DispatchQueue.main.async { MainActor.assumeIsolated { self.exited(key, stream, code, line) } }
        })
    } catch {
      errors[key] = error.message
      onChange?()
      throw LinkCallError(code: "failed", message: "\(server.name) on this Mac could not start: \(error.message)")
    }
    errors[key] = nil
    running[key] = Running(stream: stream, process: process, lastActive: now)
    client.openStream(
      stream,
      LinkClient.Stream(
        onData: { [weak self] data in self?.input(key, stream, data) },
        onClose: { [weak self] in self?.closed(key, stream) }))
    onChange?()
    return .object([:])
  }

  private var lendable: [McpServerConfig] { lending ? servers.filter { $0.enabled && $0.valid } : [] }

  private func savedNames(_ key: String) -> Set<String> {
    if let known = saved[key] { return known }
    let names = Set(secrets.read(key).keys)
    saved[key] = names
    return names
  }

  /// Bytes from the server for the program's stdin.
  private func input(_ key: String, _ stream: String, _ data: Data) {
    guard running[key]?.stream == stream else { return }
    running[key]?.lastActive = Date()
    running[key]?.process.write(data)
  }

  /// Bytes from the program's stdout for the server.
  private func output(_ key: String, _ stream: String, _ data: Data) {
    guard running[key]?.stream == stream else { return }
    running[key]?.lastActive = Date()
    client.send(stream: stream, data)
  }

  /// The server closed the stream, or the link went: the program stops.
  private func closed(_ key: String, _ stream: String) {
    guard let current = running[key], current.stream == stream else { return }
    running[key] = nil
    current.process.stop()
    onChange?()
  }

  /// The program exited on its own: the stream ends, and the server's next call starts it again.
  private func exited(_ key: String, _ stream: String, _ code: Int32, _ line: String?) {
    guard running[key]?.stream == stream else { return }
    running[key] = nil
    errors[key] = line.map { $0 } ?? "It exited with code \(code)."
    client.closeStream(stream)
    onChange?()
  }

  private func stop(_ key: String) {
    guard let current = running.removeValue(forKey: key) else { return }
    client.closeStream(current.stream)
    current.process.stop()
    onChange?()
  }

  private func watchIdle() {
    idle = Task { [weak self] in
      while !Task.isCancelled {
        try? await Task.sleep(for: .seconds(30))
        guard let self else { return }
        let now = Date()
        for (key, run) in self.running where now.timeIntervalSince(run.lastActive) > Self.idleLimit { self.stop(key) }
      }
    }
  }
}

// ---- starting a program ----

/// What to run, resolved from a server's settings.
struct McpLaunch: Sendable {
  struct Failure: Error {
    let message: String
  }

  var executable: String
  var arguments: [String]
  var environment: [String: String]
  var directory: String

  static let fallbackPath = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

  /// The command on `path` (or as a path), the folder, and a small environment: no variable of Rei Link's own.
  static func resolve(_ server: McpServerConfig, path: String, values: [String: String]) throws(Failure) -> McpLaunch {
    let home = NSHomeDirectory()
    let command = (server.command.trimmingCharacters(in: .whitespaces) as NSString).expandingTildeInPath
    let files = FileManager.default
    let executable: String
    if command.contains("/") {
      guard files.isExecutableFile(atPath: command) else { throw Failure(message: "\(command) is not a program it can run.") }
      executable = command
    } else {
      let found = path.split(separator: ":").map { "\($0)/\(command)" }.first { files.isExecutableFile(atPath: $0) }
      guard let found else { throw Failure(message: "\(command) was not found on this Mac's PATH.") }
      executable = found
    }
    let directory = server.workingDirectory.map { ($0 as NSString).expandingTildeInPath } ?? home
    var isFolder: ObjCBool = false
    guard files.fileExists(atPath: directory, isDirectory: &isFolder), isFolder.boolValue else {
      throw Failure(message: "the folder \(directory) does not exist.")
    }
    let inherited = ProcessInfo.processInfo.environment
    var environment: [String: String] = [
      "HOME": home, "USER": NSUserName(), "LOGNAME": NSUserName(), "PATH": path,
      "SHELL": inherited["SHELL"] ?? "/bin/zsh", "TMPDIR": inherited["TMPDIR"] ?? NSTemporaryDirectory(),
      "LANG": inherited["LANG"] ?? "en_US.UTF-8",
    ]
    for name in server.environment { if let value = values[name] { environment[name] = value } }
    return McpLaunch(executable: executable, arguments: server.arguments, environment: environment, directory: directory)
  }

  /// The owner's login-shell `PATH` (where Homebrew, nvm and friends add theirs), read once at start. Reading stops at
  /// the end mark or after `limit` seconds, whatever the shell's start-up files left running.
  nonisolated static func loginPath(shell named: String? = nil, limit: TimeInterval = 5) -> String {
    let shell = named ?? getpwuid(getuid()).map { String(cString: $0.pointee.pw_shell) } ?? "/bin/zsh"
    let process = Process()
    process.executableURL = URL(fileURLWithPath: shell)
    process.arguments = ["-l", "-i", "-c", "printf '\\n\(LoginPath.start)%s\(LoginPath.end)' \"$PATH\""]
    process.environment = ["HOME": NSHomeDirectory(), "USER": NSUserName(), "SHELL": shell, "TERM": "dumb"]
    let out = Pipe()
    process.standardOutput = out
    process.standardError = FileHandle.nullDevice
    process.standardInput = FileHandle.nullDevice
    let answer = LoginPath()
    let done = DispatchSemaphore(value: 0)
    out.fileHandleForReading.readabilityHandler = { handle in
      let data = handle.availableData
      // A program started in the background keeps the pipe open, so the end of the file may never come.
      guard data.isEmpty || answer.add(data) else { return }
      handle.readabilityHandler = nil
      done.signal()
    }
    guard (try? process.run()) != nil else {
      out.fileHandleForReading.readabilityHandler = nil
      return fallbackPath
    }
    let pid = process.processIdentifier
    _ = done.wait(timeout: .now() + limit)
    out.fileHandleForReading.readabilityHandler = nil
    // It has a moment to finish by itself. An interactive shell ignores SIGTERM.
    DispatchQueue.global().asyncAfter(deadline: .now() + 1) { if process.isRunning { kill(pid, SIGKILL) } }
    return answer.path ?? fallbackPath
  }
}

/// What the login shell has printed so far, and the `PATH` between its two marks.
private final class LoginPath: @unchecked Sendable {
  static let start = "__REI_LINK_PATH__"
  static let end = "__REI_LINK_PATH_END__"
  private let lock = NSLock()
  private var data = Data()

  /// Adds output; true once the whole `PATH` is there.
  func add(_ more: Data) -> Bool {
    lock.lock()
    data.append(more)
    lock.unlock()
    return path != nil
  }

  var path: String? {
    lock.lock()
    defer { lock.unlock() }
    let text = String(decoding: data, as: UTF8.self)
    guard let end = text.range(of: Self.end, options: .backwards),
      let start = text.range(of: Self.start, options: .backwards, range: text.startIndex..<end.lowerBound)
    else { return nil }
    let path = text[start.upperBound..<end.lowerBound].trimmingCharacters(in: .whitespacesAndNewlines)
    return path.isEmpty ? nil : path
  }
}

/// A running program in its own process group, its stdin and stdout as pipes and its stderr to a log.
final class McpProcess: @unchecked Sendable {
  let pid: pid_t
  private let input: Int32
  private let queue = DispatchQueue(label: "org.rei.link.mcp.process")
  private var source: DispatchSourceProcess?
  /// Its stdout and stderr, held for as long as the process is (they close when released).
  private var pipes: [FileHandle] = []
  private let lock = NSLock()
  private var ended = false
  /// What its stdin had no room for yet, in order, and how much of the first piece is written. Like the three below it,
  /// used only on `queue`.
  private var waiting: [Data] = []
  private var written = 0
  private var inputOpen = true
  /// Says when its stdin has room again; runs only while something waits.
  private var room: DispatchSourceWrite?
  private var watchingRoom = false

  private init(pid: pid_t, input: Int32) {
    self.pid = pid
    self.input = input
  }

  static func start(
    _ launch: McpLaunch, log: McpLog, output: @escaping @Sendable (Data) -> Void,
    exited: @escaping @Sendable (Int32, String?) -> Void
  ) throws(McpLaunch.Failure) -> McpProcess {
    var stdin: [Int32] = [-1, -1]
    var stdout: [Int32] = [-1, -1]
    var stderr: [Int32] = [-1, -1]
    guard pipe(&stdin) == 0, pipe(&stdout) == 0, pipe(&stderr) == 0 else {
      for fd in stdin + stdout + stderr where fd >= 0 { close(fd) }
      throw McpLaunch.Failure(message: "no pipes are left (\(String(cString: strerror(errno)))).")
    }
    for fd in [stdin[1], stdout[0], stderr[0]] { _ = fcntl(fd, F_SETFD, FD_CLOEXEC) }
    // Writing to a program that has exited must not kill Rei Link.
    _ = fcntl(stdin[1], F_SETNOSIGPIPE, 1)
    // A program that stops reading must not hold up anything else, stopping it least of all.
    _ = fcntl(stdin[1], F_SETFL, O_NONBLOCK)

    var actions: posix_spawn_file_actions_t?
    posix_spawn_file_actions_init(&actions)
    defer { posix_spawn_file_actions_destroy(&actions) }
    posix_spawn_file_actions_adddup2(&actions, stdin[0], 0)
    posix_spawn_file_actions_adddup2(&actions, stdout[1], 1)
    posix_spawn_file_actions_adddup2(&actions, stderr[1], 2)
    posix_spawn_file_actions_addchdir_np(&actions, launch.directory)
    var attributes: posix_spawnattr_t?
    posix_spawnattr_init(&attributes)
    defer { posix_spawnattr_destroy(&attributes) }
    // Its own process group (stopped as one), no other descriptor of Rei Link's, default signals.
    posix_spawnattr_setflags(
      &attributes, Int16(POSIX_SPAWN_SETPGROUP | POSIX_SPAWN_CLOEXEC_DEFAULT | POSIX_SPAWN_SETSIGDEF | POSIX_SPAWN_SETSIGMASK))
    posix_spawnattr_setpgroup(&attributes, 0)
    var all = sigset_t()
    sigfillset(&all)
    posix_spawnattr_setsigdefault(&attributes, &all)
    var none = sigset_t()
    sigemptyset(&none)
    posix_spawnattr_setsigmask(&attributes, &none)

    let argv = ([launch.executable] + launch.arguments).map { strdup($0) } + [nil]
    let envp = launch.environment.map { strdup("\($0.key)=\($0.value)") } + [nil]
    defer {
      for p in argv { free(p) }
      for p in envp { free(p) }
    }
    var pid: pid_t = 0
    let result = posix_spawn(&pid, launch.executable, &actions, &attributes, argv, envp)
    close(stdin[0])
    close(stdout[1])
    close(stderr[1])
    guard result == 0 else {
      close(stdin[1])
      close(stdout[0])
      close(stderr[0])
      throw McpLaunch.Failure(message: String(cString: strerror(result)))
    }

    let process = McpProcess(pid: pid, input: stdin[1])
    let lastLine = LastLine()
    let out = FileHandle(fileDescriptor: stdout[0], closeOnDealloc: true)
    out.readabilityHandler = { handle in
      let data = handle.availableData
      if data.isEmpty { handle.readabilityHandler = nil } else { output(data) }
    }
    let err = FileHandle(fileDescriptor: stderr[0], closeOnDealloc: true)
    err.readabilityHandler = { handle in
      let data = handle.availableData
      if data.isEmpty {
        handle.readabilityHandler = nil
        return
      }
      log.append(data)
      lastLine.add(data)
    }
    process.pipes = [out, err]
    let source = DispatchSource.makeProcessSource(identifier: pid, eventMask: .exit, queue: process.queue)
    source.setEventHandler { [process] in
      guard let code = process.reap() else { return }
      // Let stderr's last words reach the log and the line first.
      process.queue.asyncAfter(deadline: .now() + 0.2) { exited(code, lastLine.value) }
    }
    process.source = source
    source.resume()
    // It may have exited before the source was watching.
    process.queue.async { if let code = process.reap() { exited(code, lastLine.value) } }
    return process
  }

  /// Collects the exit status once; nil while it runs or after it was collected. Runs on `queue`. The programs it
  /// started (a wrapper such as npx leaves its server behind) end with it.
  private func reap() -> Int32? {
    guard let status = collect() else { return nil }
    source?.cancel()
    closeInput()
    kill(-pid, SIGTERM)
    endGroup()
    return status & 0x7f == 0 ? (status >> 8) & 0xff : 128 + (status & 0x7f)
  }

  private func collect() -> Int32? {
    lock.lock()
    defer { lock.unlock() }
    guard !ended else { return nil }
    var status: Int32 = 0
    guard waitpid(pid, &status, WNOHANG) == pid else { return nil }
    ended = true
    return status
  }

  /// SIGKILL for what is left of its process group two seconds after the program itself ended. The group is looked at
  /// every tenth of a second: while it has a member its number is not given to another, and once it is empty it is
  /// left alone.
  private func endGroup(_ tries: Int = 20) {
    guard kill(-pid, 0) == 0 else { return }
    if tries == 0 {
      kill(-pid, SIGKILL)
      return
    }
    queue.asyncAfter(deadline: .now() + 0.1) { [self] in endGroup(tries - 1) }
  }

  private var running: Bool {
    lock.lock()
    defer { lock.unlock() }
    return !ended
  }

  func write(_ data: Data) {
    guard !data.isEmpty else { return }
    queue.async { [self] in
      guard inputOpen else { return }
      waiting.append(data)
      if !watchingRoom { flush() }
    }
  }

  /// Writes what waits for as long as its stdin has room, and goes on when it has room again.
  private func flush() {
    while inputOpen, let first = waiting.first {
      let sent = first.withUnsafeBytes { raw in
        Darwin.write(input, raw.baseAddress! + written, raw.count - written)
      }
      if sent > 0 {
        written += sent
        if written == first.count {
          waiting.removeFirst()
          written = 0
        }
      } else if sent < 0, errno == EINTR {
        continue
      } else if sent < 0, errno == EAGAIN {
        watchRoom()
        return
      } else {
        // It closed its stdin.
        closeInput()
        return
      }
    }
    if watchingRoom {
      watchingRoom = false
      room?.suspend()
    }
  }

  private func watchRoom() {
    guard !watchingRoom else { return }
    watchingRoom = true
    if let room {
      room.resume()
      return
    }
    let fd = input
    let source = DispatchSource.makeWriteSource(fileDescriptor: fd, queue: queue)
    source.setEventHandler { [weak self] in self?.flush() }
    // The descriptor may only close once the source has let go of it.
    source.setCancelHandler { close(fd) }
    room = source
    source.resume()
  }

  /// Closes its stdin, once, and drops what still waited.
  private func closeInput() {
    guard inputOpen else { return }
    inputOpen = false
    waiting = []
    written = 0
    guard let room else {
      close(input)
      return
    }
    room.cancel()
    // The cancel handler runs only on a source that is not suspended.
    if !watchingRoom { room.resume() }
    watchingRoom = false
    self.room = nil
  }

  /// SIGTERM to its process group at once, for a quitting Rei Link.
  func terminateNow() {
    if running { kill(-pid, SIGTERM) }
  }

  /// Closes its stdin and stops its process group: SIGTERM, then SIGKILL after two seconds.
  func stop() {
    queue.async { [self] in
      closeInput()
      guard running else { return }
      kill(-pid, SIGTERM)
      queue.asyncAfter(deadline: .now() + 2) { [self] in
        if running { kill(-pid, SIGKILL) }
      }
    }
  }
}

/// The last line a program wrote to stderr, to show why it stopped.
private final class LastLine: @unchecked Sendable {
  private let lock = NSLock()
  private var text = ""

  func add(_ data: Data) {
    lock.lock()
    defer { lock.unlock() }
    text = String((text + String(decoding: data, as: UTF8.self)).suffix(2000))
  }

  var value: String? {
    lock.lock()
    defer { lock.unlock() }
    let line = text.split(whereSeparator: \.isNewline).last.map { String($0.prefix(300)) }
    return line?.trimmingCharacters(in: .whitespaces).isEmpty == false ? line : nil
  }
}

/// `~/Library/Logs/Rei/mcp-<key>.log`, rotated at 1 MiB: the log and two older ones are kept.
final class McpLog: @unchecked Sendable {
  static let limit = 1024 * 1024
  static let kept = 3
  private let url: URL
  private let queue = DispatchQueue(label: "org.rei.link.mcp.log")

  init(url: URL) { self.url = url }

  func note(_ line: String) { append(Data("--- \(line)\n".utf8)) }

  func append(_ data: Data) {
    queue.async { [url] in
      let files = FileManager.default
      try? files.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
      let size = (try? files.attributesOfItem(atPath: url.path)[.size] as? Int) ?? 0
      if size + data.count > Self.limit { Self.rotate(url) }
      if !files.fileExists(atPath: url.path) {
        files.createFile(atPath: url.path, contents: nil, attributes: [.posixPermissions: 0o600])
      }
      guard let handle = try? FileHandle(forWritingTo: url) else { return }
      defer { try? handle.close() }
      _ = try? handle.seekToEnd()
      try? handle.write(contentsOf: data)
    }
  }

  /// `mcp-x.log` → `mcp-x.1.log` → `mcp-x.2.log`; the oldest goes.
  static func rotate(_ url: URL) {
    let files = FileManager.default
    let base = url.deletingPathExtension().path
    func older(_ n: Int) -> String { "\(base).\(n).log" }
    try? files.removeItem(atPath: older(kept - 1))
    if kept > 2 {
      for n in stride(from: kept - 2, through: 1, by: -1) { try? files.moveItem(atPath: older(n), toPath: older(n + 1)) }
    }
    try? files.moveItem(atPath: url.path, toPath: older(1))
  }
}

// ---- environment values ----

/// Where local MCP servers' environment values are kept, by server key.
protocol McpSecretStore {
  func read(_ key: String) -> [String: String]
  /// Empty values remove the item.
  func write(_ key: String, _ values: [String: String])
}

/// The Keychain, in Rei's access group (data protection keychain), for team-signed builds.
struct KeychainMcpSecretStore: McpSecretStore {
  let team: String

  private func query(_ key: String) -> [String: Any] {
    [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: "org.rei.link.mcp",
      kSecAttrAccount as String: key,
      kSecAttrAccessGroup as String: "\(team).\(LinkIdentity.appBundleId)",
      kSecUseDataProtectionKeychain as String: true,
    ]
  }

  func read(_ key: String) -> [String: String] {
    var request = query(key)
    request[kSecReturnData as String] = true
    var result: CFTypeRef?
    guard SecItemCopyMatching(request as CFDictionary, &result) == errSecSuccess, let data = result as? Data else {
      return [:]
    }
    return (try? JSONDecoder().decode([String: String].self, from: data)) ?? [:]
  }

  func write(_ key: String, _ values: [String: String]) {
    SecItemDelete(query(key) as CFDictionary)
    guard !values.isEmpty, let data = try? JSONEncoder().encode(values) else { return }
    var item = query(key)
    item[kSecValueData as String] = data
    item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
    SecItemAdd(item as CFDictionary, nil)
  }
}

/// Development only (DevLink), and ad hoc builds that never serve: a 0600 file.
struct FileMcpSecretStore: McpSecretStore {
  let url: URL

  static let unavailable = FileMcpSecretStore(url: URL(fileURLWithPath: "/dev/null"))

  private func all() -> [String: [String: String]] {
    (try? Data(contentsOf: url)).flatMap { try? JSONDecoder().decode([String: [String: String]].self, from: $0) } ?? [:]
  }

  func read(_ key: String) -> [String: String] { all()[key] ?? [:] }

  func write(_ key: String, _ values: [String: String]) {
    guard url.path != "/dev/null" else { return }
    var everything = all()
    everything[key] = values.isEmpty ? nil : values
    guard let data = try? JSONEncoder().encode(everything) else { return }
    try? data.write(to: url, options: .atomic)
    try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
  }
}
