import AppKit
import Darwin
import Security
import ServiceManagement

/// Rei Link: the helper that lends this Mac to Rei (ADR 0033). It runs outside the App Sandbox, keeps running after
/// Rei.app quits unless "Quit Rei Link with Rei" is on, and holds the device link while lending is on. Rei.app opens
/// it and changes its settings over a Unix socket (Shared/LinkSocket.swift). While lending is on (and not tied to
/// Rei.app) it opens itself at login; when lending stops it unregisters and quits. (A sandboxed app may register only
/// sandboxed login items, so Rei.app cannot do it.)
@main
@MainActor
enum ReiLinkMain {
  static func main() {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    let controller = LinkController()
    controller.start()
    withExtendedLifetime(controller) { app.run() }
  }
}

@MainActor
final class LinkController {
  private let store = LinkStore(url: DevLink.target == nil ? nil : DevLink.settingsURL)
  private let client = LinkClient()
  private let menu = StatusMenu()
  private let hotKey = HotKey()
  private var server: LinkSocketServer?
  // Development keeps the pairing in a temporary file, never in the owner's Keychain.
  private let relay = BrowserRelay(
    store: DevLink.target == nil
      ? LinkIdentity.team.map { KeychainPairingStore(team: $0) as BrowserPairingStore } ?? FilePairingStore.unavailable
      : FilePairingStore(url: FileManager.default.temporaryDirectory.appending(path: "rei-link-dev-browser.json")))
  private lazy var mcp = McpServers(
    client: client,
    secrets: DevLink.target == nil
      ? LinkIdentity.team.map { KeychainMcpSecretStore(team: $0) as McpSecretStore } ?? FileMcpSecretStore.unavailable
      : FileMcpSecretStore(url: FileManager.default.temporaryDirectory.appending(path: "rei-link-dev-mcp.json")))
  private lazy var envStreams = EnvStreams(client: client)
  private var idleQuit: Task<Void, Never>?
  private var quitting = false

  var settings: LinkSettings { store.settings }

  var status: LinkStatus {
    LinkStatus(
      state: client.state, settings: store.settings, deviceLabel: client.deviceLabel, busy: client.busy,
      problem: client.problem, needsApproval: SMAppService.mainApp.status == .requiresApproval,
      browser: BrowserStatus(
        paired: relay.paired,
        connected: relay.browser.map { "\($0["name"].text) \($0["version"].text)".trimmingCharacters(in: .whitespaces) },
        code: relay.code?.value, codeExpires: relay.code?.expires,
        downloadDir: relay.downloadDir?.path, downloadsReady: relay.downloadDir != nil,
        downloadsError: relay.downloadProblem),
      folderStatuses: envStreams.folderStatuses,
      workspaceActivity: envStreams.activity,
      mcp: mcp.status)
  }

  func start() {
    client.onChange = { [weak self] in self?.refresh() }
    relay.onChange = { [weak self] in
      self?.link()
      self?.refresh()
    }
    relay.onEvent = { [weak self] event, file in
      if let file { self?.client.sendEvent("browser", event, file: file) } else { self?.client.sendEvent("browser", event) }
    }
    relay.transferBytes = { [weak self] in self?.client.transferBytes ?? 0 }
    mcp.onChange = { [weak self] in self?.refresh() }
    envStreams.onChange = { [weak self] in
      self?.link()
      self?.refresh()
    }
    NotificationCenter.default.addObserver(forName: NSApplication.willTerminateNotification, object: nil, queue: .main) {
      [weak self] _ in
      MainActor.assumeIsolated {
        self?.mcp.terminateAll()
        self?.envStreams.terminateAll()
      }
    }
    NSWorkspace.shared.notificationCenter.addObserver(
      forName: NSWorkspace.didWakeNotification, object: nil, queue: .main
    ) { [weak self] _ in
      MainActor.assumeIsolated { self?.client.checkConnection() }
    }
    client.handle("mcp") { [weak self] channel, method, params in
      guard let self else { throw CancellationError() }
      return try await self.mcp.call(channel, method, params)
    }
    client.handle("browser") { [weak self] _, method, params in
      guard let self else { throw CancellationError() }
      return try await self.relay.call(method, params)
    }
    client.handle("env") { [weak self] channel, method, params in
      guard let self else { throw CancellationError() }
      return try await self.envStreams.call(channel, method, params)
    }
    client.handle("env-outside") { [weak self] channel, method, params in
      guard let self else { throw CancellationError() }
      return try await self.envStreams.call(channel, method, params)
    }
    if let dev = DevLink.target {
      var settings = store.settings
      settings.server = dev.server
      settings.lend = true
      settings.browser = settings.browser || DevLink.browser
      settings.foldersEnabled = settings.foldersEnabled || DevLink.folders
      store.save(settings)
    }
    menu.onStop = { [weak self] in self?.stopLending() }
    menu.onOpen = { Self.openRei() }
    if DevLink.target == nil {
      guard let team = LinkIdentity.team, let path = LinkSocket.path() else {
        // An ad hoc build cannot prove who is asking, so it serves no one.
        NSApp.terminate(nil)
        return
      }
      // Another copy already answers: leave it be.
      let probe = (try? JSONEncoder().encode(LinkRequest(op: .status))) ?? Data()
      if LinkSocket.exchange(probe, path: path, peer: LinkIdentity.helperBundleId, team: team, timeout: 1) != nil {
        NSApp.terminate(nil)
        return
      }
      let server = LinkSocketServer(path: path, team: team) { [weak self] data in
        await self?.handle(data) ?? Data()
      }
      guard server.start() else {
        NSApp.terminate(nil)
        return
      }
      self.server = server
    }
    apply()
  }

  /// One request from Rei.app.
  private func handle(_ data: Data) -> Data {
    if let request = try? JSONDecoder().decode(LinkRequest.self, from: data) {
      switch request.op {
      case .status: envStreams.recheckFoldersIfNeeded()
      case .update: if let settings = request.settings { update(settings) }
      case .signedIn: if let server = request.server { signedIn(server) }
      case .signedOut: signedOut()
      case .stopLending: stopLending()
      case .quit: quitForReiSoon()
      case .pairBrowser: if settings.lend && settings.browser { _ = relay.beginPairing() }
      case .unpairBrowser: relay.unpair()
      case .setMcpSecrets: if let update = request.mcpSecrets { mcp.setSecrets(update) }
      }
    }
    return status.data
  }

  func update(_ next: LinkSettings) {
    var settings = next
    settings.server = store.settings.server
    for i in settings.folders.indices where settings.folders[i].valid && settings.folders[i].resolvedPath == nil {
      let path = settings.folders[i].path
      var isDir: ObjCBool = false
      if FolderConfig.refusal(for: path) == nil,
        FileManager.default.fileExists(atPath: path, isDirectory: &isDir), isDir.boolValue
      {
        settings.folders[i].resolvedPath = FolderConfig.resolve(path)
      }
    }
    store.save(settings)
    apply()
  }

  func signedIn(_ server: String) {
    var settings = store.settings
    settings.server = server
    store.save(settings)
    apply()
  }

  func signedOut() {
    var settings = store.settings
    settings.server = nil
    settings.stop()
    store.save(settings)
    apply()
  }

  func stopLending() {
    var settings = store.settings
    settings.stop()
    store.save(settings)
    apply()
  }

  /// Gives the socket reply a moment to go out, then quits tied to Rei.app.
  private func quitForReiSoon() {
    Task { [weak self] in
      try? await Task.sleep(for: .milliseconds(100))
      self?.quitForRei()
    }
  }

  /// Rei.app is quitting with "Quit Rei Link with Rei" on: close the link and device work, leave the saved switches
  /// as they are, and quit. Rei opens Rei Link again next time it starts with lending on.
  private func quitForRei() {
    quitting = true
    idleQuit?.cancel()
    idleQuit = nil
    let settings = store.settings
    relay.set(
      on: false, blocked: settings.blockedOrigins, saveToDownloads: settings.browserSaveToDownloads,
      tabPlacement: settings.browserTabPlacement.rawValue)
    mcp.set(settings.mcpServers, lending: false)
    envStreams.set(settings, lending: false)
    client.set(target: nil, offers: LinkWire.Offers())
    hotKey.unregister()
    if DevLink.target == nil,
      SMAppService.mainApp.status == .enabled || SMAppService.mainApp.status == .requiresApproval
    {
      try? SMAppService.mainApp.unregister()
    }
    server?.stop()
    NSApp.terminate(nil)
  }

  /// Brings the link, the status item and the shortcut in line with the settings.
  private func apply() {
    let settings = store.settings
    relay.set(
      on: settings.lend && settings.browser && settings.server != nil, blocked: settings.blockedOrigins,
      saveToDownloads: settings.browserSaveToDownloads, tabPlacement: settings.browserTabPlacement.rawValue)
    mcp.set(settings.mcpServers, lending: settings.lend && settings.server != nil)
    envStreams.set(settings, lending: settings.lend && settings.server != nil)
    if DevLink.target != nil, settings.browser, !relay.paired, relay.code == nil {
      // No Rei.app to show the code in development: print it.
      NSLog("Rei Link: browser pairing code %@", relay.beginPairing())
    }
    link()
    if settings.lend {
      hotKey.register(settings.shortcut) { [weak self] in self?.stopLending() }
    } else {
      hotKey.unregister()
    }
    refresh()
    if DevLink.target == nil { manageLoginItem(settings) }
  }

  /// Opens, updates or closes the device link to match the settings and what is connected.
  private func link() {
    let settings = store.settings
    guard !quitting else {
      client.set(target: nil, offers: LinkWire.Offers())
      return
    }
    if settings.lend, let server = settings.server {
      if let token = DevLink.target?.token ?? Credential.read(server) {
        client.set(target: (server, token), offers: offers(settings))
      } else {
        client.signInAgain("No saved sign-in for this server. Sign in to Rei again.")
      }
    } else {
      client.set(target: nil, offers: LinkWire.Offers())
    }
  }

  /// Opens at login while lending and not tied to Rei.app; unregisters otherwise, and once nothing is lent quits after
  /// Rei.app has had its answer.
  private func manageLoginItem(_ settings: LinkSettings) {
    idleQuit?.cancel()
    idleQuit = nil
    if settings.lend, !settings.quitWithApp {
      if SMAppService.mainApp.status != .enabled { try? SMAppService.mainApp.register() }
      return
    }
    if SMAppService.mainApp.status == .enabled || SMAppService.mainApp.status == .requiresApproval {
      try? SMAppService.mainApp.unregister()
    }
    guard !settings.lend else { return }
    idleQuit = Task { [weak self] in
      // Long enough for Rei.app to read the reply and send what it opened Rei Link for.
      try? await Task.sleep(for: .seconds(15))
      guard !Task.isCancelled, let self, !self.store.settings.lend else { return }
      self.server?.stop()
      NSApp.terminate(nil)
    }
  }

  /// What this Mac lends: the browser while its switch is on and the extension is connected, added folders while their
  /// switch is on, and the enabled MCP servers.
  private func offers(_ settings: LinkSettings) -> LinkWire.Offers {
    var offers = LinkWire.Offers()
    if settings.browser, var browser = relay.browser {
      browser["humanInput"] = .bool(settings.browserHumanInput)
      offers.browser = browser
    }
    offers.workspace = envStreams.offer
    offers.mcp = mcp.offers
    return offers
  }

  private func refresh() { menu.show(status, inUse: mcp.inUse) }

  private static func openRei() {
    guard let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: LinkIdentity.appBundleId) else { return }
    NSWorkspace.shared.openApplication(at: url, configuration: NSWorkspace.OpenConfiguration())
  }
}

/// Accepts Rei.app's requests on the socket: one JSON line in, one JSON line out, Rei.app's signature checked first.
final class LinkSocketServer: @unchecked Sendable {
  private let path: String
  private let team: String
  private let handler: @MainActor (Data) async -> Data
  private var fd: Int32 = -1
  private var source: DispatchSourceRead?
  private let queue = DispatchQueue(label: "org.rei.link.socket")

  init(path: String, team: String, handler: @escaping @MainActor (Data) async -> Data) {
    self.path = path
    self.team = team
    self.handler = handler
  }

  func start() -> Bool {
    guard var address = LinkSocket.address(path) else { return false }
    unlink(path)
    fd = socket(AF_UNIX, SOCK_STREAM, 0)
    guard fd >= 0 else { return false }
    let bound = withUnsafePointer(to: &address) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
    }
    guard bound == 0, chmod(path, 0o600) == 0, listen(fd, 8) == 0 else {
      close(fd)
      return false
    }
    let source = DispatchSource.makeReadSource(fileDescriptor: fd, queue: queue)
    source.setEventHandler { [weak self] in self?.accept() }
    source.resume()
    self.source = source
    return true
  }

  func stop() {
    source?.cancel()
    source = nil
    if fd >= 0 { close(fd) }
    fd = -1
    unlink(path)
  }

  private func accept() {
    let client = Darwin.accept(fd, nil, nil)
    guard client >= 0 else { return }
    var noSignal: Int32 = 1
    setsockopt(client, SOL_SOCKET, SO_NOSIGPIPE, &noSignal, socklen_t(MemoryLayout<Int32>.size))
    var wait = timeval(tv_sec: 5, tv_usec: 0)
    setsockopt(client, SOL_SOCKET, SO_RCVTIMEO, &wait, socklen_t(MemoryLayout<timeval>.size))
    // Rei.app, or Rei Link checking for another copy of itself.
    guard LinkSocket.peer(client, is: LinkIdentity.appBundleId, team: team)
      || LinkSocket.peer(client, is: LinkIdentity.helperBundleId, team: team),
      let request = LinkSocket.readLine(client)
    else {
      close(client)
      return
    }
    let handler = self.handler
    Task { @MainActor in
      let reply = await handler(request)
      _ = LinkSocket.write(client, reply + Data("\n".utf8))
      close(client)
    }
  }
}

/// Development only: with `REI_LINK_DEV_SERVER` (a loopback origin) and `REI_LINK_DEV_TOKEN` set, a Debug build of
/// Rei Link lends to that server without Rei.app, the socket or the keychain, and keeps its settings in a temporary file
/// (apps/macos/README.md). Release builds ignore both.
enum DevLink {
  static let target: (server: String, token: String)? = {
    #if DEBUG
      let env = ProcessInfo.processInfo.environment
      guard let server = env["REI_LINK_DEV_SERVER"], let token = env["REI_LINK_DEV_TOKEN"], !token.isEmpty,
        let host = URLComponents(string: server)?.host, ["127.0.0.1", "localhost", "[::1]", "::1"].contains(host)
      else { return nil }
      return (server, token)
    #else
      return nil
    #endif
  }()

  static let settingsURL = FileManager.default.temporaryDirectory.appending(path: "rei-link-dev.json")

  /// `REI_LINK_DEV_BROWSER=1` also lends the browser and prints the pairing code.
  static let browser: Bool = {
    #if DEBUG
      return target != nil && ProcessInfo.processInfo.environment["REI_LINK_DEV_BROWSER"] == "1"
    #else
      return false
    #endif
  }()

  /// `REI_LINK_DEV_FOLDERS=1` also lends the folders configured in `rei-link-dev.json`.
  static let folders: Bool = {
    #if DEBUG
      return target != nil && ProcessInfo.processInfo.environment["REI_LINK_DEV_FOLDERS"] == "1"
    #else
      return false
    #endif
  }()
}

/// `~/Library/Application Support/Rei/link.json`, readable by the owner only.
@MainActor
final class LinkStore {
  private(set) var settings: LinkSettings
  private let url: URL

  init(url: URL? = nil) {
    let folder = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
      .appending(path: "Rei", directoryHint: .isDirectory)
    self.url = url ?? folder.appending(path: "link.json")
    settings = (try? JSONDecoder().decode(LinkSettings.self, from: Data(contentsOf: self.url))) ?? LinkSettings()
  }

  func save(_ next: LinkSettings) {
    settings = next
    let folder = url.deletingLastPathComponent()
    try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
    guard let data = try? encoder.encode(next) else { return }
    try? data.write(to: url, options: .atomic)
    try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
  }
}

/// The device credential Rei.app saved for a server, read from Rei.app's keychain access group.
enum Credential {
  static func read(_ server: String) -> String? {
    guard let team = LinkIdentity.team else { return nil }
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: LinkIdentity.credentialService,
      kSecAttrAccount as String: server,
      kSecAttrAccessGroup as String: "\(team).\(LinkIdentity.appBundleId)",
      kSecUseDataProtectionKeychain as String: true,
      kSecReturnData as String: true,
    ]
    var result: CFTypeRef?
    guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess, let data = result as? Data else {
      return nil
    }
    return String(data: data, encoding: .utf8)
  }
}
