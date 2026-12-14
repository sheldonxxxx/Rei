import CryptoKit
import Foundation

/// A local MCP server the owner lends (ADR 0033, ticket 07): a stdio program Rei Link starts when the server opens its
/// `mcp:<key>` stream. Only environment variable *names* live here and in `link.json`; their values are in the
/// Keychain under the server's key, and never in an offer.
struct McpServerConfig: Codable, Equatable, Hashable, Sendable, Identifiable {
  /// Stable id on this Mac (`^[a-z0-9_-]{1,40}$`), generated once.
  var key: String
  var name: String
  /// A path, or a program name looked up on the owner's login-shell `PATH`.
  var command: String
  var arguments: [String] = []
  /// Where it runs; nil is the home folder.
  var workingDirectory: String?
  /// Names of the environment variables it gets; the values are in the Keychain.
  var environment: [String] = []
  var enabled = true

  var id: String { key }

  init(
    key: String, name: String, command: String, arguments: [String] = [], workingDirectory: String? = nil,
    environment: [String] = [], enabled: Bool = true
  ) {
    self.key = key
    self.name = name
    self.command = command
    self.arguments = arguments
    self.workingDirectory = workingDirectory
    self.environment = environment
    self.enabled = enabled
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    key = try c.decode(String.self, forKey: .key)
    name = try c.decode(String.self, forKey: .name)
    command = try c.decode(String.self, forKey: .command)
    arguments = try c.decodeIfPresent([String].self, forKey: .arguments) ?? []
    workingDirectory = try c.decodeIfPresent(String.self, forKey: .workingDirectory)
    environment = try c.decodeIfPresent([String].self, forKey: .environment) ?? []
    enabled = try c.decodeIfPresent(Bool.self, forKey: .enabled) ?? true
  }

  /// A server Rei Link can offer: a valid key, a name and a command.
  var valid: Bool {
    Self.validKey(key) && !name.trimmingCharacters(in: .whitespaces).isEmpty
      && !command.trimmingCharacters(in: .whitespaces).isEmpty
  }

  /// SHA-256 (hex) over the command, arguments, environment names and working directory: a changed definition is a
  /// new one to the server, which asks for approval again. The name and the switch are not part of it.
  var fingerprint: String {
    let parts: [String: Value] = [
      "command": .string(command),
      "arguments": .array(arguments.map(Value.string)),
      "environment": .array(Set(environment).sorted().map(Value.string)),
      "workingDirectory": .string(workingDirectory ?? ""),
    ]
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
    return ((try? encoder.encode(Value.object(parts))) ?? Data()).sha256
  }

  /// What the link offers for it: no command, no environment.
  var offer: Value { ["key": .string(key), "name": .string(String(name.prefix(120))), "fingerprint": .string(fingerprint)] }

  static func validKey(_ key: String) -> Bool {
    (1...40).contains(key.count) && key.unicodeScalars.allSatisfy { "abcdefghijklmnopqrstuvwxyz0123456789_-".unicodeScalars.contains($0) }
  }

  /// A new key from the name: its letters and digits, then six random hex digits, unique among `taken`.
  static func newKey(_ name: String, taken: Set<String>) -> String {
    let slug = String(
      name.lowercased().unicodeScalars.map { CharacterSet.alphanumerics.contains($0) && $0.isASCII ? Character($0) : "-" }
    )
    .split(separator: "-").joined(separator: "-").prefix(24)
    let base = slug.isEmpty ? "mcp" : String(slug)
    while true {
      let key = "\(base)-\(String(format: "%06x", UInt32.random(in: 0..<0x100_0000)))"
      if !taken.contains(key) { return key }
    }
  }
}

/// Imports servers from a JSON file in the common `mcpServers` shape:
/// `{ "mcpServers": { "<name>": { "command", "args", "env", "cwd" } } }` (also `servers`, or the map on its own).
/// Servers without a `command` (remote ones) are skipped and named.
enum McpImport {
  struct Imported: Equatable, Sendable {
    var server: McpServerConfig
    /// The environment values from the file, for the Keychain.
    var values: [String: String]
  }

  struct Result: Equatable, Sendable {
    var servers: [Imported] = []
    /// Names of entries that are not stdio servers.
    var skipped: [String] = []
  }

  enum Failure: Error, Equatable { case notJSON, noServers }

  static func parse(_ data: Data, taken: Set<String> = []) throws(Failure) -> Result {
    guard let root = try? JSONDecoder().decode(Value.self, from: data), case .object(let top) = root else {
      throw .notJSON
    }
    let map: [String: Value]
    if case .object(let m) = top["mcpServers"] ?? .null {
      map = m
    } else if case .object(let m) = top["servers"] ?? .null {
      map = m
    } else {
      map = top
    }
    var result = Result()
    var keys = taken
    for name in map.keys.sorted() {
      guard case .object(let entry) = map[name] ?? .null else { continue }
      let command = (entry["command"] ?? .null).text
      guard !command.isEmpty else {
        result.skipped.append(name)
        continue
      }
      var arguments: [String] = []
      if case .array(let args) = entry["args"] ?? .null { arguments = args.map(\.text) }
      var values: [String: String] = [:]
      if case .object(let env) = entry["env"] ?? .null {
        for (k, v) in env where !k.isEmpty { values[k] = v.text }
      }
      let cwd = (entry["cwd"] ?? .null).text
      let key = McpServerConfig.newKey(name, taken: keys)
      keys.insert(key)
      result.servers.append(
        Imported(
          server: McpServerConfig(
            key: key, name: name, command: command, arguments: arguments, workingDirectory: cwd.isEmpty ? nil : cwd,
            environment: values.keys.sorted()),
          values: values))
    }
    if result.servers.isEmpty && result.skipped.isEmpty { throw .noServers }
    return result
  }
}

/// A running or stopped server, for This Mac → MCP Servers and the status item.
struct McpServerStatus: Codable, Equatable, Sendable {
  var key: String
  var running = false
  /// The last line it wrote to stderr before it failed, or why it could not start.
  var lastError: String?
  /// Environment names without a saved value.
  var missing: [String] = []

  init(key: String, running: Bool = false, lastError: String? = nil, missing: [String] = []) {
    self.key = key
    self.running = running
    self.lastError = lastError
    self.missing = missing
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    key = try c.decode(String.self, forKey: .key)
    running = try c.decodeIfPresent(Bool.self, forKey: .running) ?? false
    lastError = try c.decodeIfPresent(String.self, forKey: .lastError)
    missing = try c.decodeIfPresent([String].self, forKey: .missing) ?? []
  }
}

/// New environment values for one server, sent once from Rei.app to Rei Link, which keeps them in the Keychain. An
/// empty value removes the name's value; names not listed keep theirs.
struct McpSecretsUpdate: Codable, Equatable, Sendable {
  var key: String
  var values: [String: String]
}

extension Data {
  /// Lowercase hex SHA-256.
  var sha256: String { SHA256.hash(data: self).map { String(format: "%02x", $0) }.joined() }
}
