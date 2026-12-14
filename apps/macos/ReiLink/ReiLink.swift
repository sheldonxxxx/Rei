import AppKit
import Security

/// Rei Link: the login item that lends this Mac to Rei (ADR 0033). It runs outside the App Sandbox, keeps running
/// after Rei.app quits, and holds the device link while lending is on. Rei.app changes its settings over XPC.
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
  private var listener: NSXPCListener?
  private var service: LinkListener?

  var settings: LinkSettings { store.settings }

  var status: LinkStatus {
    LinkStatus(
      state: client.state, settings: store.settings, deviceLabel: client.deviceLabel, busy: client.busy,
      problem: client.problem)
  }

  func start() {
    client.onChange = { [weak self] in self?.refresh() }
    if let dev = DevLink.target {
      var settings = store.settings
      settings.server = dev.server
      settings.lend = true
      store.save(settings)
    }
    menu.onStop = { [weak self] in self?.stopLending() }
    menu.onOpen = { Self.openRei() }
    if let id = Bundle.main.bundleIdentifier, LinkIdentity.team != nil {
      let listener = NSXPCListener(machServiceName: id)
      let service = LinkListener(controller: self)
      listener.delegate = service
      listener.resume()
      self.listener = listener
      self.service = service
    }
    apply()
  }

  func update(_ next: LinkSettings) {
    var settings = next
    settings.server = store.settings.server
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

  /// Brings the link, the status item and the shortcut in line with the settings.
  private func apply() {
    let settings = store.settings
    if settings.lend, let server = settings.server {
      if let token = DevLink.target?.token ?? Credential.read(server) {
        client.set(target: (server, token), offers: offers(settings))
      } else {
        client.signInAgain("No saved sign-in for this server. Sign in to Rei again.")
      }
    } else {
      client.set(target: nil, offers: LinkWire.Offers())
    }
    if settings.lend {
      hotKey.register(settings.shortcut) { [weak self] in self?.stopLending() }
    } else {
      hotKey.unregister()
    }
    refresh()
  }

  /// What this Mac lends. The browser, folders and MCP servers fill this in as they arrive.
  private func offers(_ settings: LinkSettings) -> LinkWire.Offers { LinkWire.Offers() }

  private func refresh() { menu.show(status) }

  private static func openRei() {
    guard let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: LinkIdentity.appBundleId) else { return }
    NSWorkspace.shared.openApplication(at: url, configuration: NSWorkspace.OpenConfiguration())
  }
}

/// Accepts XPC connections from Rei.app only: same team, Rei.app's identifier.
final class LinkListener: NSObject, NSXPCListenerDelegate, @unchecked Sendable {
  private let controller: LinkController

  init(controller: LinkController) { self.controller = controller }

  func listener(_ listener: NSXPCListener, shouldAcceptNewConnection connection: NSXPCConnection) -> Bool {
    guard let team = LinkIdentity.team else { return false }
    connection.setCodeSigningRequirement(LinkIdentity.requirement(identifier: LinkIdentity.appBundleId, team: team))
    connection.exportedInterface = NSXPCInterface(with: LinkServiceProtocol.self)
    connection.exportedObject = LinkService(controller: controller)
    connection.resume()
    return true
  }
}

final class LinkService: NSObject, LinkServiceProtocol, @unchecked Sendable {
  private let controller: LinkController

  init(controller: LinkController) { self.controller = controller }

  func status(reply: @escaping @Sendable (Data) -> Void) {
    Task { @MainActor in reply(controller.status.data) }
  }

  func update(_ settings: Data, reply: @escaping @Sendable (Data) -> Void) {
    Task { @MainActor in
      if let next = try? JSONDecoder().decode(LinkSettings.self, from: settings) { controller.update(next) }
      reply(controller.status.data)
    }
  }

  func signedIn(_ server: String, reply: @escaping @Sendable (Data) -> Void) {
    Task { @MainActor in
      controller.signedIn(server)
      reply(controller.status.data)
    }
  }

  func signedOut(reply: @escaping @Sendable (Data) -> Void) {
    Task { @MainActor in
      controller.signedOut()
      reply(controller.status.data)
    }
  }

  func stopLending(reply: @escaping @Sendable (Data) -> Void) {
    Task { @MainActor in
      controller.stopLending()
      reply(controller.status.data)
    }
  }
}

/// Development only: with `REI_LINK_DEV_SERVER` (a loopback origin) and `REI_LINK_DEV_TOKEN` set, a Debug build of
/// Rei Link lends to that server without Rei.app, XPC or the keychain, and keeps its settings in a temporary file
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
