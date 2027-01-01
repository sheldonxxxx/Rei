import Darwin
import Foundation

/// Runs `pi-env serve --token <t>` for the `env` (Seatbelt sandbox) and `env-outside` (unsandboxed) channels of the
/// device link (ADR 0033 §4.4, ticket 09), tracks active commands for the menu bar indicator, and probes folder
/// readability so protected macOS folders prompt immediately when added.
@MainActor
final class EnvStreams {
  var onChange: (@MainActor () -> Void)?

  private let client: LinkClient
  private let logs: URL
  private let loginPath: Task<String, Never>
  private let loginShell: String
  private var settings = LinkSettings()
  private var lending = false
  private var running: [String: Running] = [:]
  private var statuses: [String: FolderStatus] = [:]
  private var probeGeneration = 0
  private var probeTask: Task<Void, Never>?
  private var lastRecheck = Date.distantPast

  private struct Running {
    let stream: String
    let process: McpProcess
    let profileURL: URL?
    let sniffer: PiEnvFrameSniffer
  }

  init(client: LinkClient) {
    self.client = client
    logs = FileManager.default.urls(for: .libraryDirectory, in: .userDomainMask)[0]
      .appending(path: "Logs/Rei", directoryHint: .isDirectory)
    loginShell = getpwuid(getuid()).map { String(cString: $0.pointee.pw_shell) } ?? "/bin/zsh"
    loginPath = Task.detached { McpLaunch.loginPath() }
  }

  /// Resolves the bundled universal `pi-env` binary (`Contents/Helpers/pi-env`), with a DEBUG override for tests.
  static func binaryPath() -> String {
    #if DEBUG
      if let dev = ProcessInfo.processInfo.environment["REI_LINK_DEV_PI_ENV"], !dev.isEmpty { return dev }
    #endif
    return Bundle.main.bundleURL.appending(path: "Contents/Helpers/pi-env").path
  }

  static func version() -> String {
    if let url = Bundle.main.url(forResource: "pi-env", withExtension: "version"),
      let raw = try? String(contentsOf: url, encoding: .utf8)
    {
      let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
      if !trimmed.isEmpty { return trimmed }
    }
    return "1.8.0"
  }

  /// Updates folder/sandbox settings: stops running daemons whose sandbox settings changed and re-probes folders.
  func set(_ next: LinkSettings, lending: Bool) {
    let before = settings
    let wasLending = self.lending
    let foldersChanged = before.folders.map(\.path) != next.folders.map(\.path)
      || before.folders.map(\.key) != next.folders.map(\.key)
      || (!before.foldersEnabled && next.foldersEnabled)
    settings = next
    self.lending = lending

    if !lending || !next.foldersEnabled || lendableFolders.isEmpty {
      stop("env")
      stop("env-outside")
    } else if !wasLending
      || before.folders != next.folders
      || before.sandboxNetwork != next.sandboxNetwork
      || before.extraReadable != next.extraReadable
      || before.buildCaches != next.buildCaches
    {
      // Sandbox profile only bounds `env`; restart it so new rules take effect on the next call.
      stop("env")
    }

    if next.folders.isEmpty {
      probeTask?.cancel()
      statuses.removeAll()
    } else if foldersChanged || statuses.count != next.folders.count {
      probeFolders(next.folders)
    }
    onChange?()
  }

  /// Re-checks readability when a folder was denied (so toggling permission in System Settings updates the pane).
  func recheckFoldersIfNeeded() {
    guard !settings.folders.isEmpty, statuses.values.contains(where: { !$0.readable }) else { return }
    let now = Date()
    guard now.timeIntervalSince(lastRecheck) >= 3 else { return }
    lastRecheck = now
    probeFolders(settings.folders)
  }

  var lendableFolders: [FolderConfig] {
    guard lending, settings.foldersEnabled else { return [] }
    return settings.folders.filter {
      $0.valid && FolderConfig.refusal(for: $0.path) == nil && !$0.pathChanged()
    }
  }

  /// What `offers.workspace` reports on the link; `.null` when folders are off or empty.
  var offer: Value {
    let folders = lendableFolders
    guard !folders.isEmpty else { return .null }
    return [
      "folders": .array(folders.map(\.offer)),
      "os": "macos",
      "shell": .string(loginShell),
      "home": .string(NSHomeDirectory()),
      "sandboxNetwork": .bool(settings.sandboxNetwork),
      "envVersion": .string(Self.version()),
    ]
  }

  var folderStatuses: [FolderStatus] {
    settings.folders.map { statuses[$0.key] ?? FolderStatus(key: $0.key, readable: true) }
  }

  var activity: [WorkspaceActivity] {
    ["env", "env-outside"].compactMap { channel in
      guard let run = running[channel], let active = run.sniffer.activeCommand(folders: settings.folders) else {
        return nil
      }
      return WorkspaceActivity(
        channel: channel,
        folder: active.folder,
        command: active.command,
        outsideSandbox: channel == "env-outside"
      )
    }
  }

  func terminateAll() {
    probeTask?.cancel()
    for channel in Array(running.keys) {
      if let run = running.removeValue(forKey: channel) {
        run.process.terminateNow()
        if let profile = run.profileURL { try? FileManager.default.removeItem(at: profile) }
      }
    }
  }

  // ---- `env` and `env-outside` channels ----

  func call(_ channel: String, _ method: String, _ params: Value) async throws -> Value {
    guard (channel == "env" || channel == "env-outside"), method == "open" else {
      throw LinkCallError(code: "unavailable", message: "Rei Link does not know that workspace request.")
    }
    let stream = params["stream"].text
    let token = params["token"].text
    guard LinkWire.streamFrame(stream, Data()) != nil, Self.validToken(token) else {
      throw LinkCallError(code: "failed", message: "The request named no valid stream or token.")
    }
    let path = await loginPath.value
    guard lending, settings.foldersEnabled else {
      throw LinkCallError(code: "unavailable", message: "This Mac does not lend folders now.")
    }
    // A folder that now points elsewhere is not lent: it is left out of the offer and of the sandbox's rules. The
    // others go on.
    let moved = settings.folders.first { $0.valid && $0.pathChanged() }
    if let moved {
      if statuses[moved.key]?.readable != false { probeFolders(settings.folders) }
      onChange?()
    }
    guard !lendableFolders.isEmpty else {
      if let moved {
        throw LinkCallError(
          code: "refused",
          message:
            "The folder \"\(moved.name)\" now points to a different location than when it was added. Remove and re-add it in Settings → This Mac → Folders.")
      }
      throw LinkCallError(code: "unavailable", message: "This Mac does not lend folders now.")
    }
    let binary = Self.binaryPath()
    guard FileManager.default.isExecutableFile(atPath: binary) else {
      throw LinkCallError(code: "unavailable", message: "The pi-env helper binary is missing.")
    }
    if running[channel] != nil { stop(channel) }

    var profileURL: URL?
    let executable: String
    let arguments: [String]
    if channel == "env" {
      let profile = SandboxProfile.generate(
        folders: lendableFolders,
        extraReadable: settings.extraReadable,
        buildCaches: settings.buildCaches,
        sandboxNetwork: settings.sandboxNetwork,
        piEnvBinary: binary
      )
      do {
        let prepared = try Self.sandboxArguments(profile: profile, binary: binary, token: token)
        profileURL = prepared.profileURL
        executable = "/usr/bin/sandbox-exec"
        arguments = prepared.arguments
      } catch {
        throw LinkCallError(code: "failed", message: "Could not prepare the Mac sandbox profile.")
      }
    } else {
      executable = binary
      arguments = ["serve", "--token", token]
    }

    let inherited = ProcessInfo.processInfo.environment
    let home = NSHomeDirectory()
    var environment: [String: String] = [
      "HOME": home,
      "USER": NSUserName(),
      "LOGNAME": NSUserName(),
      "PATH": path,
      "SHELL": loginShell,
      "TMPDIR": inherited["TMPDIR"] ?? NSTemporaryDirectory(),
      "LANG": inherited["LANG"] ?? "en_US.UTF-8",
      "TERM": "dumb",
    ]
    if channel == "env" {
      // Sandboxed commands keep their own caches; the shared ones stay as the owner's tools left them.
      let cacheRoot = SandboxProfile.cacheRoot()
      try? FileManager.default.createDirectory(atPath: cacheRoot, withIntermediateDirectories: true)
      environment.merge(SandboxProfile.cacheEnvironment(root: cacheRoot)) { _, cache in cache }
    }
    let launch = McpLaunch(executable: executable, arguments: arguments, environment: environment, directory: home)
    let log = McpLog(url: logs.appending(path: "\(channel).log"))
    log.note("started \(ISO8601DateFormatter().string(from: Date())): \(channel)")
    let sniffer = PiEnvFrameSniffer(token: token)
    let process: McpProcess
    do {
      process = try McpProcess.start(
        launch,
        log: log,
        output: { data in DispatchQueue.main.async { MainActor.assumeIsolated { self.output(channel, stream, data) } } },
        exited: { code, _ in DispatchQueue.main.async { MainActor.assumeIsolated { self.exited(channel, stream, code) } } }
      )
    } catch {
      if let profileURL { try? FileManager.default.removeItem(at: profileURL) }
      throw LinkCallError(code: "failed", message: "Could not start the device workspace daemon: \(error.message)")
    }

    running[channel] = Running(stream: stream, process: process, profileURL: profileURL, sniffer: sniffer)
    client.openStream(
      stream,
      LinkClient.Stream(
        onData: { [weak self] data in self?.input(channel, stream, data) },
        onClose: { [weak self] in self?.closed(channel, stream) }
      )
    )
    onChange?()
    return .object([:])
  }

  /// Passes the Seatbelt profile inline via `-p` when small enough, otherwise writes it into the private `0700`
  /// profile directory outside temp folders.
  static func sandboxArguments(profile: String, binary: String, token: String) throws -> (
    arguments: [String], profileURL: URL?
  ) {
    if profile.utf8.count < 128 * 1024 {
      return (["-p", profile, binary, "serve", "--token", token], nil)
    }
    let written = try SandboxProfile.writeTempFile(profile)
    return (["-f", written.path, binary, "serve", "--token", token], written)
  }

  static func validToken(_ token: String) -> Bool {
    !token.isEmpty && token.count <= 128 && token.unicodeScalars.allSatisfy {
      ("0"..."9").contains($0) || ("a"..."f").contains($0)
    }
  }

  private func input(_ channel: String, _ stream: String, _ data: Data) {
    guard let current = running[channel], current.stream == stream else { return }
    let before = current.sniffer.activeCount
    current.sniffer.feedStdin(data)
    current.process.write(data)
    if current.sniffer.activeCount != before { onChange?() }
  }

  private func output(_ channel: String, _ stream: String, _ data: Data) {
    guard let current = running[channel], current.stream == stream else { return }
    let before = current.sniffer.activeCount
    current.sniffer.feedStdout(data)
    client.send(stream: stream, data)
    if current.sniffer.activeCount != before { onChange?() }
  }

  private func closed(_ channel: String, _ stream: String) {
    guard let current = running[channel], current.stream == stream else { return }
    running[channel] = nil
    current.process.stop()
    if let profile = current.profileURL { try? FileManager.default.removeItem(at: profile) }
    onChange?()
  }

  private func exited(_ channel: String, _ stream: String, _ code: Int32) {
    guard let current = running[channel], current.stream == stream else { return }
    running[channel] = nil
    if let profile = current.profileURL { try? FileManager.default.removeItem(at: profile) }
    client.closeStream(stream)
    _ = code
    onChange?()
  }

  private func stop(_ channel: String) {
    guard let current = running.removeValue(forKey: channel) else { return }
    client.closeStream(current.stream)
    current.process.stop()
    if let profile = current.profileURL { try? FileManager.default.removeItem(at: profile) }
    onChange?()
  }

  private func probeFolders(_ folders: [FolderConfig]) {
    probeTask?.cancel()
    probeGeneration += 1
    let gen = probeGeneration
    let targets = folders.map { (key: $0.key, path: $0.path, resolvedPath: $0.resolvedPath) }
    probeTask = Task.detached { [weak self] in
      var results: [String: FolderStatus] = [:]
      let fm = FileManager.default
      for item in targets {
        if Task.isCancelled { return }
        if let reason = FolderConfig.refusal(for: item.path) {
          results[item.key] = FolderStatus(key: item.key, readable: false, error: reason)
          continue
        }
        if FolderConfig(key: item.key, name: "", path: item.path, resolvedPath: item.resolvedPath).pathChanged() {
          results[item.key] = FolderStatus(
            key: item.key, readable: false,
            error: "This folder now points to a different location than when it was added. Remove and re-add it.")
          continue
        }
        var isDir: ObjCBool = false
        guard fm.fileExists(atPath: item.path, isDirectory: &isDir), isDir.boolValue else {
          results[item.key] = FolderStatus(key: item.key, readable: false, error: "This folder no longer exists.")
          continue
        }
        do {
          _ = try fm.contentsOfDirectory(atPath: item.path)
          results[item.key] = FolderStatus(key: item.key, readable: true)
        } catch {
          results[item.key] = FolderStatus(key: item.key, readable: false, error: "Rei Link can't read this folder.")
        }
      }
      await MainActor.run { [weak self] in
        guard let self, self.probeGeneration == gen else { return }
        if self.statuses != results {
          self.statuses = results
          self.onChange?()
        }
      }
    }
  }
}

/// Passively inspects `pi-env` 13-byte frames on stdin/stdout to report currently executing commands for the status
/// menu without blocking or modifying the relayed byte stream.
final class PiEnvFrameSniffer {
  private static let typeRequest: UInt8 = 1
  private static let typeResult: UInt8 = 2
  private static let typeError: UInt8 = 3
  private static let maxFrameBytes = 16 * 1024 * 1024

  struct Command {
    let cwd: String
    let command: String
  }

  private let marker: Data
  private var stdinBuffer = Data()
  private var stdoutBuffer = Data()
  private var stdoutSynced = false
  private var active: [UInt32: Command] = [:]
  private var order: [UInt32] = []

  init(token: String) {
    marker = Data("PI-ENV \(token)\n".utf8)
  }

  var activeCount: Int { active.count }

  func activeCommand(folders: [FolderConfig]) -> (folder: String, command: String)? {
    guard let lastId = order.last, let cmd = active[lastId] else { return nil }
    let resolvedCwd = SandboxProfile.resolve(cmd.cwd)
    let matched = folders.first { folder in
      let resolvedFolder = SandboxProfile.resolve(folder.path)
      return resolvedCwd == resolvedFolder || resolvedCwd.hasPrefix(resolvedFolder + "/")
    }
    let folderLabel = matched?.name ?? URL(fileURLWithPath: cmd.cwd).lastPathComponent
    return (folderLabel, cmd.command)
  }

  func feedStdin(_ data: Data) {
    stdinBuffer.append(data)
    drainFrames(&stdinBuffer) { type, id, json in
      guard type == Self.typeRequest, json["op"].text == "exec" else { return }
      let cwd = json["cwd"].text
      let text: String
      if !json["command"].text.isEmpty {
        text = json["command"].text
      } else {
        let argv = json["argv"].list.map(\.text)
        text = argv.joined(separator: " ")
      }
      let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !trimmed.isEmpty else { return }
      active[id] = Command(cwd: cwd, command: String(trimmed.prefix(120)))
      order.removeAll { $0 == id }
      order.append(id)
    }
  }

  func feedStdout(_ data: Data) {
    stdoutBuffer.append(data)
    if !stdoutSynced {
      guard let range = stdoutBuffer.range(of: marker) else {
        if stdoutBuffer.count > 1024 * 1024 {
          stdoutBuffer.removeFirst(stdoutBuffer.count - marker.count)
        }
        return
      }
      stdoutBuffer.removeSubrange(stdoutBuffer.startIndex..<range.upperBound)
      stdoutSynced = true
    }
    drainFrames(&stdoutBuffer) { type, id, _ in
      guard type == Self.typeResult || type == Self.typeError else { return }
      active.removeValue(forKey: id)
      order.removeAll { $0 == id }
    }
  }

  private func drainFrames(_ buffer: inout Data, handle: (UInt8, UInt32, Value) -> Void) {
    while buffer.count >= 4 {
      let base = buffer.startIndex
      let length = Int(readUInt32BE(buffer, at: base))
      guard length >= 9, length <= Self.maxFrameBytes else {
        // Corrupt stream; stop sniffing silently without affecting the relay.
        buffer.removeAll()
        return
      }
      guard buffer.count >= 4 + length else { return }
      let frameStart = base + 4
      let type = buffer[frameStart]
      let id = readUInt32BE(buffer, at: frameStart + 1)
      let jsonLen = Int(readUInt32BE(buffer, at: frameStart + 5))
      if 9 + jsonLen <= length, jsonLen > 0 {
        let jsonSlice = buffer[(frameStart + 9)..<(frameStart + 9 + jsonLen)]
        if let json = try? JSONDecoder().decode(Value.self, from: jsonSlice) {
          handle(type, id, json)
        }
      }
      buffer.removeSubrange(base..<(base + 4 + length))
    }
  }

  private func readUInt32BE(_ data: Data, at offset: Int) -> UInt32 {
    let b0 = UInt32(data[offset]) << 24
    let b1 = UInt32(data[offset + 1]) << 16
    let b2 = UInt32(data[offset + 2]) << 8
    let b3 = UInt32(data[offset + 3])
    return b0 | b1 | b2 | b3
  }
}
