import Darwin
import Foundation
import Security

/// How Rei.app and Rei Link talk: one JSON request and one JSON reply per connection, over a Unix socket in their
/// shared app group folder. Each side checks the other's code signature (same team, the expected identifier) from
/// the socket's audit token before reading a byte. XPC is not an option: macOS lets a sandboxed app register only a
/// sandboxed login item, so Rei Link is not a launchd job with a Mach service (ADR 0033).
enum LinkSocket {
  static let maxMessageBytes = 1024 * 1024

  /// `~/Library/Group Containers/<team>.org.rei/link.sock`, or nil without a team.
  static func path() -> String? {
    guard let team = LinkIdentity.team,
      let folder = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: LinkIdentity.appGroup(team))
    else { return nil }
    try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    return folder.appending(path: "link.sock").path
  }

  /// True when the process at the other end of `fd` is signed by `team` with `identifier`.
  static func peer(_ fd: Int32, is identifier: String, team: String) -> Bool {
    var token = audit_token_t()
    var size = socklen_t(MemoryLayout<audit_token_t>.size)
    guard getsockopt(fd, SOL_LOCAL, LOCAL_PEERTOKEN, &token, &size) == 0 else { return false }
    let data = withUnsafeBytes(of: &token) { Data($0) }
    var code: SecCode?
    guard SecCodeCopyGuestWithAttributes(nil, [kSecGuestAttributeAudit: data] as CFDictionary, [], &code) == errSecSuccess,
      let code
    else { return false }
    var requirement: SecRequirement?
    let text = LinkIdentity.requirement(identifier: identifier, team: team) as CFString
    guard SecRequirementCreateWithString(text, [], &requirement) == errSecSuccess, let requirement else { return false }
    return SecCodeCheckValidity(code, [], requirement) == errSecSuccess
  }

  static func address(_ path: String) -> sockaddr_un? {
    var address = sockaddr_un()
    address.sun_family = sa_family_t(AF_UNIX)
    let bytes = Array(path.utf8)
    guard bytes.count < MemoryLayout.size(ofValue: address.sun_path) else { return nil }
    withUnsafeMutableBytes(of: &address.sun_path) { raw in
      raw.copyBytes(from: bytes)
      raw[bytes.count] = 0
    }
    return address
  }

  /// Sends one request and reads its reply. Blocking: call it off the main actor.
  static func exchange(_ request: Data, path: String, peer identifier: String, team: String, timeout: Int = 5) -> Data? {
    guard var address = address(path) else { return nil }
    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    guard fd >= 0 else { return nil }
    defer { close(fd) }
    var wait = timeval(tv_sec: timeout, tv_usec: 0)
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &wait, socklen_t(MemoryLayout<timeval>.size))
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &wait, socklen_t(MemoryLayout<timeval>.size))
    var noSignal: Int32 = 1
    setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &noSignal, socklen_t(MemoryLayout<Int32>.size))
    let connected = withUnsafePointer(to: &address) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
    }
    guard connected == 0, peer(fd, is: identifier, team: team) else { return nil }
    guard write(fd, request + Data("\n".utf8)) else { return nil }
    return readLine(fd)
  }

  static func write(_ fd: Int32, _ data: Data) -> Bool {
    data.withUnsafeBytes { raw in
      var offset = 0
      while offset < raw.count {
        let sent = Darwin.write(fd, raw.baseAddress! + offset, raw.count - offset)
        if sent <= 0 { return false }
        offset += sent
      }
      return true
    }
  }

  /// Reads up to the first newline (not included), at most `maxMessageBytes`.
  static func readLine(_ fd: Int32) -> Data? {
    var data = Data()
    var buffer = [UInt8](repeating: 0, count: 64 * 1024)
    while data.count <= maxMessageBytes {
      let count = read(fd, &buffer, buffer.count)
      if count <= 0 { return nil }
      if let end = buffer[0..<count].firstIndex(of: 0x0A) {
        data.append(contentsOf: buffer[0..<end])
        return data
      }
      data.append(contentsOf: buffer[0..<count])
    }
    return nil
  }
}

/// A request from Rei.app to Rei Link.
struct LinkRequest: Codable, Sendable {
  enum Op: String, Codable, Sendable {
    /// The current `LinkStatus`.
    case status
    /// Replace the settings the owner can change (the server address is kept).
    case update
    /// The server this Mac is signed in to (its origin), whose credential Rei Link reads from the keychain.
    case signedIn
    /// Signed out: close the link, forget the server, turn every switch off.
    case signedOut
    /// Close the link and turn every switch off.
    case stopLending
    /// Rei.app is quitting with "Quit Rei Link with Rei" on: close the link and device work, keep saved switches,
    /// and quit.
    case quit
    /// Open browser pairing: the status carries the eight-character Crockford Base32 code for the extension.
    case pairBrowser
    /// Forget the paired browser extension.
    case unpairBrowser
    /// Save environment values for a local MCP server in the Keychain (`mcpSecrets`).
    case setMcpSecrets
  }

  var op: Op
  var settings: LinkSettings?
  var server: String?
  var mcpSecrets: McpSecretsUpdate?
}
