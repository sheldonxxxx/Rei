import Foundation
import Security

/// What Rei.app asks Rei Link over XPC. Rei Link owns the settings and the link; Rei.app only shows and changes them.
/// Payloads are JSON (`LinkSettings`, `LinkStatus`) so the interface stays small and Codable.
@objc protocol LinkServiceProtocol {
  /// The current `LinkStatus`.
  func status(reply: @escaping @Sendable (Data) -> Void)
  /// Replaces the settings the owner can change (the server address is kept) and answers the new `LinkStatus`.
  func update(_ settings: Data, reply: @escaping @Sendable (Data) -> Void)
  /// The server this Mac is signed in to (its origin), whose device credential Rei Link reads from the keychain.
  func signedIn(_ server: String, reply: @escaping @Sendable (Data) -> Void)
  /// Signed out: close the link, forget the server and turn every switch off.
  func signedOut(reply: @escaping @Sendable (Data) -> Void)
  /// Close the link and turn every switch off (the menu, the pane and the shortcut).
  func stopLending(reply: @escaping @Sendable (Data) -> Void)
}

/// Rei Link's settings, in `~/Library/Application Support/Rei/link.json` (0600).
struct LinkSettings: Codable, Equatable, Sendable {
  /// The server's origin; nil when signed out.
  var server: String?
  /// "Lend from this Mac": the link is open while this is on.
  var lend = false
  /// Lend the owner's browser (needs the Rei extension).
  var browser = false
  /// Folders a chat can work in (filled by the folders ticket).
  var folders: [Value] = []
  /// Local MCP servers (filled by the MCP ticket).
  var mcpServers: [Value] = []
  /// Sites the agent may never open in the owner's browser (origins).
  var blockedOrigins: [String] = []
  var shortcut = LinkShortcut.standard

  init() {}

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    server = try c.decodeIfPresent(String.self, forKey: .server)
    lend = try c.decodeIfPresent(Bool.self, forKey: .lend) ?? false
    browser = try c.decodeIfPresent(Bool.self, forKey: .browser) ?? false
    folders = try c.decodeIfPresent([Value].self, forKey: .folders) ?? []
    mcpServers = try c.decodeIfPresent([Value].self, forKey: .mcpServers) ?? []
    blockedOrigins = try c.decodeIfPresent([String].self, forKey: .blockedOrigins) ?? []
    shortcut = try c.decodeIfPresent(LinkShortcut.self, forKey: .shortcut) ?? .standard
  }

  /// Every switch off; the server and the blocked sites stay.
  mutating func stop() {
    lend = false
    browser = false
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

  static func decode(_ data: Data) -> LinkStatus? { try? JSONDecoder().decode(LinkStatus.self, from: data) }
  var data: Data { (try? JSONEncoder().encode(self)) ?? Data() }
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
  /// The keychain service of the device credentials (Rei/Keychain.swift).
  static let credentialService = "org.rei.desktop.device"

  /// A code requirement for the other side of the XPC connection: the same team and the given identifier.
  static func requirement(identifier: String, team: String) -> String {
    "anchor apple generic and identifier \"\(identifier)\" and certificate leaf[subject.OU] = \"\(team)\""
  }
}
