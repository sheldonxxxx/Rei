import Darwin
import Foundation

/// Defaults for the macOS device sandbox (ADR 0033 §4.4, ticket 09).
enum FolderDefaults {
  /// Shared caches the owner adds themselves; none by default. Sandboxed commands get private caches instead
  /// (`SandboxProfile.cacheEnvironment`), because a shared cache holds code that later runs outside the sandbox.
  static let buildCaches: [String] = []

  /// The shared caches that were writable by default before version 2. They held code that runs later with no
  /// sandbox (npx and uvx MCP servers, rustup toolchains, crate and Go module sources), so a sandboxed command could
  /// plant it there. Settings saved before version 2 drop them.
  static let legacyBuildCaches = [
    "~/.npm",
    "~/.cache",
    "~/Library/Caches",
    "~/.cargo/registry",
    "~/.rustup",
    "~/.local/share/uv",
    "~/go/pkg",
  ]

  /// The `cacheDefaults` version that settings saved from now on carry.
  static let cacheDefaultsVersion = 2

  /// Removes the legacy defaults from a list saved before version 2; `~/.rustup` stays readable, not writable.
  static func migrateLegacy(buildCaches: [String], extraReadable: [String]) -> (buildCaches: [String], extraReadable: [String]) {
    let kept = buildCaches.filter { !legacyBuildCaches.contains($0) }
    var readable = extraReadable
    if buildCaches.contains("~/.rustup"), !readable.contains("~/.rustup") { readable.append("~/.rustup") }
    return (kept, readable)
  }
}

/// A folder on this Mac that a chat can work in (ADR 0033, ticket 09).
struct FolderConfig: Codable, Equatable, Hashable, Sendable, Identifiable {
  /// Stable id on this Mac (`^[a-z0-9_-]{1,40}$`), generated once so bound chats keep finding it.
  var key: String
  var name: String
  var path: String
  var readOnly = false
  /// Real resolved path captured when the folder was added; mismatches refuse to start the sandbox.
  var resolvedPath: String?

  var id: String { key }

  init(key: String, name: String, path: String, readOnly: Bool = false, resolvedPath: String? = nil) {
    self.key = key
    self.name = name
    self.path = path
    self.readOnly = readOnly
    self.resolvedPath = resolvedPath
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    key = try c.decode(String.self, forKey: .key)
    name = try c.decode(String.self, forKey: .name)
    path = try c.decode(String.self, forKey: .path)
    readOnly = try c.decodeIfPresent(Bool.self, forKey: .readOnly) ?? false
    resolvedPath = try c.decodeIfPresent(String.self, forKey: .resolvedPath)
  }

  /// Sensitive locations that are never permitted to be lent or added to `extraReadable` / `buildCaches`.
  static func deniedPrefixes(home: String = NSHomeDirectory()) -> [String] {
    let resolvedHome = resolve(home, home: home)
    return [
      "/.ssh",
      "/.gnupg",
      "/.aws",
      "/Library/Keychains",
      "/Library/Mail",
      "/Library/Messages",
      "/Library/Cookies",
      "/Library/Containers",
      "/Library/Group Containers",
      "/Library/Safari",
      "/Library/Application Support/Rei",
      "/Library/Application Support/Google/Chrome",
      "/Library/Application Support/Firefox",
      "/Library/Application Support/Arc",
      "/Library/Application Support/BraveSoftware",
    ].map { resolvedHome + $0 }
  }

  /// Expands `~` and resolves symlinks via `realpath(3)`, walking up to the deepest existing ancestor.
  static func resolve(_ raw: String, home: String = NSHomeDirectory()) -> String {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    let expanded: String
    if trimmed == "~" {
      expanded = home
    } else if trimmed.hasPrefix("~/") {
      expanded = home + String(trimmed.dropFirst(1))
    } else {
      expanded = trimmed
    }
    if expanded.isEmpty { return "" }
    if let real = realpath(expanded, nil) {
      defer { free(real) }
      return String(cString: real)
    }
    let url = URL(fileURLWithPath: expanded).standardized
    var missing: [String] = []
    var cursor = url
    while cursor.path != "/" {
      if let real = realpath(cursor.path, nil) {
        defer { free(real) }
        var base = URL(fileURLWithPath: String(cString: real))
        for component in missing.reversed() { base.appendPathComponent(component) }
        return base.path
      }
      missing.append(cursor.lastPathComponent)
      cursor.deleteLastPathComponent()
    }
    return url.path
  }

  /// Explains why `raw` cannot be lent or permitted in the sandbox, or nil when allowed.
  static func refusal(for raw: String, home: String = NSHomeDirectory()) -> String? {
    let resolved = resolve(raw, home: home)
    let resolvedHome = resolve(home, home: home)
    if resolved.isEmpty || resolved == "/" {
      return "The whole drive cannot be lent."
    }
    if resolved == resolvedHome {
      return "Your home folder cannot be lent. Pick a subfolder inside it instead."
    }
    if resolved == resolvedHome + "/Library" {
      return "Your Library folder cannot be lent."
    }
    for prefix in deniedPrefixes(home: home) {
      if resolved == prefix || resolved.hasPrefix(prefix + "/") {
        return "That folder holds private credentials or app data and cannot be lent."
      }
      if prefix.hasPrefix(resolved + "/") {
        return "That folder contains protected credentials or app data and cannot be lent."
      }
    }
    return nil
  }

  /// True when the folder's pinned real path no longer matches where `path` resolves now.
  func pathChanged(home: String = NSHomeDirectory()) -> Bool {
    guard let pinned = resolvedPath, !pinned.isEmpty else { return false }
    return Self.resolve(path, home: home) != pinned
  }

  var valid: Bool {
    Self.validKey(key)
      && !name.trimmingCharacters(in: .whitespaces).isEmpty
      && !path.trimmingCharacters(in: .whitespaces).isEmpty
      && path.count <= 1024
  }

  /// What the link offers for this folder (matches `DeviceOffersSchema.workspace.folders`).
  var offer: Value {
    [
      "key": .string(key),
      "name": .string(String(name.prefix(120))),
      "path": .string(path),
      "readOnly": .bool(readOnly),
    ]
  }

  static func validKey(_ key: String) -> Bool {
    (1...40).contains(key.count)
      && key.unicodeScalars.allSatisfy { "abcdefghijklmnopqrstuvwxyz0123456789_-".unicodeScalars.contains($0) }
  }

  /// A new key from the folder name: ASCII letters and digits, then six random hex digits, unique among `taken`.
  static func newKey(_ name: String, taken: Set<String>) -> String {
    let slug = String(
      name.lowercased().unicodeScalars.map { CharacterSet.alphanumerics.contains($0) && $0.isASCII ? Character($0) : "-" }
    )
    .split(separator: "-").joined(separator: "-").prefix(24)
    let base = slug.isEmpty ? "folder" : String(slug)
    while true {
      let key = "\(base)-\(String(format: "%06x", UInt32.random(in: 0..<0x100_0000)))"
      if !taken.contains(key) { return key }
    }
  }
}

/// Whether Rei Link can read a lent folder right now (macOS TCC privacy prompt result).
struct FolderStatus: Codable, Equatable, Sendable {
  var key: String
  var readable: Bool
  var error: String?

  init(key: String, readable: Bool, error: String? = nil) {
    self.key = key
    self.readable = readable
    self.error = error
  }
}

/// A command running right now in a device workspace, for the menu bar status item.
struct WorkspaceActivity: Codable, Equatable, Sendable {
  var channel: String
  var folder: String?
  var command: String?
  var outsideSandbox: Bool

  init(channel: String, folder: String? = nil, command: String? = nil, outsideSandbox: Bool = false) {
    self.channel = channel
    self.folder = folder
    self.command = command
    self.outsideSandbox = outsideSandbox
  }
}
