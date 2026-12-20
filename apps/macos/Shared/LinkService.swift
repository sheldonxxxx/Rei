import Foundation
import Security

/// Where agent tabs open in the owner's Chrome: the collapsed, muted "Rei" group in the active window, or a separate window.
enum BrowserTabPlacement: String, Codable, Equatable, Sendable {
  case group
  case window

  var label: String {
    switch self {
    case .group: "Collapsed Rei group"
    case .window: "Separate window"
    }
  }
}

/// Rei Link's settings, in `~/Library/Application Support/Rei/link.json` (0600).
struct LinkSettings: Codable, Equatable, Sendable {
  /// The server's origin; nil when signed out.
  var server: String?
  /// "Lend from this Mac": the link is open while this is on.
  var lend = false
  /// "Quit Rei Link with Rei": close Rei Link when Rei.app quits instead of lending in the background.
  var quitWithApp = false
  /// Lend the owner's browser (needs the Rei extension).
  var browser = false
  /// Also copy finished browser downloads to ~/Downloads (off by default; Library gets them regardless).
  var browserSaveToDownloads = false
  /// Human-paced pointer movement and typing for the browser (off by default).
  var browserHumanInput = false
  /// Tab placement for agent-opened tabs: a collapsed, muted "Rei" group or a separate window.
  var browserTabPlacement = BrowserTabPlacement.group
  /// Lend added folders so chats can work in them.
  var foldersEnabled = false
  /// Folders a chat can work in.
  var folders: [FolderConfig] = []
  /// Allow outbound network inside the device's Seatbelt sandbox.
  var sandboxNetwork = false
  /// Extra paths readable (read-only) inside the device's Seatbelt sandbox.
  var extraReadable: [String] = []
  /// Shared build caches writable inside the device's Seatbelt sandbox (only the ones the owner adds).
  var buildCaches: [String] = FolderDefaults.buildCaches
  /// Which build-cache defaults these settings were saved under (`FolderDefaults.cacheDefaultsVersion`).
  var cacheDefaults = FolderDefaults.cacheDefaultsVersion
  /// Local MCP servers the owner lends; environment values are in the Keychain, not here.
  var mcpServers: [McpServerConfig] = []
  /// Sites the agent may never open in the owner's browser (origins).
  var blockedOrigins: [String] = []
  var shortcut = LinkShortcut.standard

  init() {}

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    server = try c.decodeIfPresent(String.self, forKey: .server)
    lend = try c.decodeIfPresent(Bool.self, forKey: .lend) ?? false
    quitWithApp = try c.decodeIfPresent(Bool.self, forKey: .quitWithApp) ?? false
    browser = try c.decodeIfPresent(Bool.self, forKey: .browser) ?? false
    browserSaveToDownloads = try c.decodeIfPresent(Bool.self, forKey: .browserSaveToDownloads) ?? false
    browserHumanInput = try c.decodeIfPresent(Bool.self, forKey: .browserHumanInput) ?? false
    browserTabPlacement = try c.decodeIfPresent(BrowserTabPlacement.self, forKey: .browserTabPlacement) ?? .group
    foldersEnabled = try c.decodeIfPresent(Bool.self, forKey: .foldersEnabled) ?? false
    folders = (try c.decodeIfPresent([Value].self, forKey: .folders) ?? []).compactMap { entry in
      (try? JSONEncoder().encode(entry)).flatMap { try? JSONDecoder().decode(FolderConfig.self, from: $0) }
    }
    sandboxNetwork = try c.decodeIfPresent(Bool.self, forKey: .sandboxNetwork) ?? false
    extraReadable = try c.decodeIfPresent([String].self, forKey: .extraReadable) ?? []
    buildCaches = try c.decodeIfPresent([String].self, forKey: .buildCaches) ?? FolderDefaults.buildCaches
    if (try c.decodeIfPresent(Int.self, forKey: .cacheDefaults) ?? 1) < FolderDefaults.cacheDefaultsVersion {
      (buildCaches, extraReadable) = FolderDefaults.migrateLegacy(buildCaches: buildCaches, extraReadable: extraReadable)
    }
    // One unreadable entry does not cost the others.
    mcpServers = (try c.decodeIfPresent([Value].self, forKey: .mcpServers) ?? []).compactMap { entry in
      (try? JSONEncoder().encode(entry)).flatMap { try? JSONDecoder().decode(McpServerConfig.self, from: $0) }
    }
    blockedOrigins = try c.decodeIfPresent([String].self, forKey: .blockedOrigins) ?? []
    shortcut = try c.decodeIfPresent(LinkShortcut.self, forKey: .shortcut) ?? .standard
  }

  /// Every switch off; the server and the blocked sites stay.
  mutating func stop() {
    lend = false
    browser = false
    foldersEnabled = false
  }
}

/// A global shortcut that stops lending: a Carbon virtual key code and Carbon modifier flags.
struct LinkShortcut: Codable, Equatable, Sendable {
  var keyCode: UInt32
  var modifiers: UInt32

  /// ⌃⌥⌘. (kVK_ANSI_Period with controlKey, optionKey and cmdKey).
  static let standard = LinkShortcut(keyCode: 0x2F, modifiers: 0x1000 | 0x0800 | 0x0100)

  var label: String {
    var text = ""
    if modifiers & 0x1000 != 0 { text += "⌃" }
    if modifiers & 0x0800 != 0 { text += "⌥" }
    if modifiers & 0x0200 != 0 { text += "⇧" }
    if modifiers & 0x0100 != 0 { text += "⌘" }
    return text + (Self.keys[keyCode] ?? "Key \(keyCode)")
  }

  /// The keys the pane offers, by Carbon virtual key code.
  static let keys: [UInt32: String] = [
    0x2F: ".", 0x2B: ",", 0x2C: "/", 0x29: ";", 0x27: "'", 0x1B: "-", 0x18: "=", 0x35: "Esc",
    0x7A: "F1", 0x78: "F2", 0x63: "F3", 0x76: "F4", 0x60: "F5", 0x61: "F6",
  ]
}

/// What Rei.app shows about the link.
struct LinkStatus: Codable, Equatable, Sendable {
  enum State: String, Codable, Sendable {
    /// Nothing is lent: the link is closed on purpose.
    case off
    /// Opening the link, or waiting to try again.
    case connecting
    /// Linked: the server knows what this Mac lends.
    case lending
    /// The server refused the credential or the device was revoked: sign in again.
    case signInAgain
  }

  var state: State
  var settings: LinkSettings
  /// The device's name on the server, once linked.
  var deviceLabel: String?
  /// Calls running now.
  var busy = 0
  /// Why the last attempt failed, for the pane.
  var problem: String?
  /// macOS holds Rei Link's "open at login" until the owner allows it in System Settings → General → Login Items.
  var needsApproval = false
  /// The owner's browser and its extension.
  var browser: BrowserStatus?
  /// Readability status of each added folder (TCC privacy checks).
  var folderStatuses: [FolderStatus] = []
  /// Commands running right now in device workspaces.
  var workspaceActivity: [WorkspaceActivity] = []
  /// The local MCP servers: running or not, their last error, missing environment values.
  var mcp: [McpServerStatus] = []

  init(
    state: State, settings: LinkSettings, deviceLabel: String? = nil, busy: Int = 0, problem: String? = nil,
    needsApproval: Bool = false, browser: BrowserStatus? = nil, folderStatuses: [FolderStatus] = [],
    workspaceActivity: [WorkspaceActivity] = [], mcp: [McpServerStatus] = []
  ) {
    self.state = state
    self.settings = settings
    self.deviceLabel = deviceLabel
    self.busy = busy
    self.problem = problem
    self.needsApproval = needsApproval
    self.browser = browser
    self.folderStatuses = folderStatuses
    self.workspaceActivity = workspaceActivity
    self.mcp = mcp
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    state = try c.decode(State.self, forKey: .state)
    settings = try c.decode(LinkSettings.self, forKey: .settings)
    deviceLabel = try c.decodeIfPresent(String.self, forKey: .deviceLabel)
    busy = try c.decodeIfPresent(Int.self, forKey: .busy) ?? 0
    problem = try c.decodeIfPresent(String.self, forKey: .problem)
    needsApproval = try c.decodeIfPresent(Bool.self, forKey: .needsApproval) ?? false
    browser = try c.decodeIfPresent(BrowserStatus.self, forKey: .browser)
    folderStatuses = try c.decodeIfPresent([FolderStatus].self, forKey: .folderStatuses) ?? []
    workspaceActivity = try c.decodeIfPresent([WorkspaceActivity].self, forKey: .workspaceActivity) ?? []
    mcp = try c.decodeIfPresent([McpServerStatus].self, forKey: .mcp) ?? []
  }

  static func decode(_ data: Data) -> LinkStatus? { try? JSONDecoder().decode(LinkStatus.self, from: data) }
  var data: Data { (try? JSONEncoder().encode(self)) ?? Data() }
}

/// The browser relay's state, for This Mac → Browser.
struct BrowserStatus: Codable, Equatable, Sendable {
  /// An extension is paired (its secret is in the Keychain).
  var paired = false
  /// "Chrome 158", while the paired extension is connected.
  var connected: String?
  /// The canonical 8-character Crockford Base32 code to type into the extension, while pairing is open.
  var code: String?
  var codeExpires: Date?
  /// App-owned staging folder for downloads, when Rei Link created it.
  var downloadDir: String?
  /// Whether the download staging folder exists and is writable (the Downloads permission/staging check).
  var downloadsReady = false
  /// Why staging is unavailable, if it is.
  var downloadsError: String?

  init(
    paired: Bool = false, connected: String? = nil, code: String? = nil, codeExpires: Date? = nil,
    downloadDir: String? = nil, downloadsReady: Bool = false, downloadsError: String? = nil
  ) {
    self.paired = paired
    self.connected = connected
    self.code = code
    self.codeExpires = codeExpires
    self.downloadDir = downloadDir
    self.downloadsReady = downloadsReady
    self.downloadsError = downloadsError
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    paired = try c.decodeIfPresent(Bool.self, forKey: .paired) ?? false
    connected = try c.decodeIfPresent(String.self, forKey: .connected)
    code = try c.decodeIfPresent(String.self, forKey: .code)
    codeExpires = try c.decodeIfPresent(Date.self, forKey: .codeExpires)
    downloadDir = try c.decodeIfPresent(String.self, forKey: .downloadDir)
    downloadsReady = try c.decodeIfPresent(Bool.self, forKey: .downloadsReady) ?? false
    downloadsError = try c.decodeIfPresent(String.self, forKey: .downloadsError)
  }
}

enum LinkIdentity {
  /// The team that signed this process, or nil for an ad hoc build.
  static let team: String? = {
    var code: SecCode?
    guard SecCodeCopySelf([], &code) == errSecSuccess, let code else { return nil }
    var staticCode: SecStaticCode?
    guard SecCodeCopyStaticCode(code, [], &staticCode) == errSecSuccess, let staticCode else { return nil }
    var info: CFDictionary?
    guard SecCodeCopySigningInformation(staticCode, SecCSFlags(rawValue: kSecCSSigningInformation), &info) == errSecSuccess,
      let info = info as? [String: Any]
    else { return nil }
    return info[kSecCodeInfoTeamIdentifier as String] as? String
  }()

  /// Rei.app's bundle identifier; its keychain access group is the team prefix plus this.
  static let appBundleId = "org.rei.desktop"
  /// Rei Link's bundle identifier.
  static let helperBundleId = "org.rei.link"

  /// The app group both apps share, for the socket between them.
  static func appGroup(_ team: String) -> String { "\(team).org.rei" }
  /// The keychain service of the device credentials (Rei/Keychain.swift).
  static let credentialService = "org.rei.desktop.device"

  /// A code requirement for the other side of the socket: the same team and the given identifier.
  static func requirement(identifier: String, team: String) -> String {
    "anchor apple generic and identifier \"\(identifier)\" and certificate leaf[subject.OU] = \"\(team)\""
  }
}
