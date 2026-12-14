import Foundation

/// The device link's frames (docs/device-link.md, packages/protocol/src/contract/device-link.ts). Rei Link holds the
/// link; Rei.app and the offline checks share this file.
enum LinkWire {
  static let protocolVersion = 1
  static let path = "api/devices/current/link"
  static let streamIdBytes = 16
  static let streamChunkBytes = 1024 * 1024
  static let maxMessageBytes = 64 * 1024 * 1024

  /// How the server closed the link. URLSessionWebSocketTask does not report codes it does not know (4401 reads as
  /// `.invalid`), so the server's fixed reason words are the reliable signal; the code is used when it gets through.
  enum Closed: Equatable {
    /// The credential was refused (4401): sign in again.
    case denied
    /// The device was revoked or signed out (4410): sign in again.
    case revoked
    /// A newer link of this device took over (4409).
    case replaced
    case other

    init(code: Int, reason: String) {
      switch (code, reason) {
      case (4401, _), (_, "denied"): self = .denied
      case (4410, _), (_, "revoked"): self = .revoked
      case (4409, _), (_, "replaced"): self = .replaced
      default: self = .other
      }
    }

    /// Retrying cannot help: the owner must sign in again.
    var final: Bool { self == .denied || self == .revoked }
  }

  /// What a device lends. `browser` and `workspace` stay null until the extension and folders exist.
  struct Offers: Equatable, Sendable {
    var browser: Value = .null
    var workspace: Value = .null
    var mcp: [Value] = []

    var json: Value { ["browser": browser, "workspace": workspace, "mcp": .array(mcp)] }
  }

  /// A frame from the server.
  enum Incoming: Equatable, Sendable {
    case welcome(deviceId: String, label: String, transferBytes: Int)
    case call(id: String, channel: String, method: String, params: Value, deadlineMs: Int)
    case cancel(id: String)
  }

  static func decode(_ text: String) -> Incoming? {
    guard let frame = try? JSONDecoder().decode(Value.self, from: Data(text.utf8)) else { return nil }
    switch frame["type"].text {
    case "welcome":
      guard !frame["deviceId"].text.isEmpty else { return nil }
      return .welcome(
        deviceId: frame["deviceId"].text, label: frame["label"].text,
        transferBytes: Int(frame["limits"]["transferBytes"].numeric))
    case "call":
      guard !frame["id"].text.isEmpty, !frame["channel"].text.isEmpty, !frame["method"].text.isEmpty else { return nil }
      return .call(
        id: frame["id"].text, channel: frame["channel"].text, method: frame["method"].text, params: frame["params"],
        deadlineMs: Int(frame["deadlineMs"].numeric))
    case "cancel":
      guard !frame["id"].text.isEmpty else { return nil }
      return .cancel(id: frame["id"].text)
    default: return nil
    }
  }

  static func hello(version: String, offers: Offers) -> Value {
    [
      "type": "hello", "protocol": .number(Double(protocolVersion)),
      "client": ["kind": "macos", "version": .string(version)], "offers": offers.json,
    ]
  }

  static func offers(_ offers: Offers) -> Value { ["type": "offers", "offers": offers.json] }

  static func result(_ id: String, _ result: Value) -> Value { ["type": "result", "id": .string(id), "result": result] }

  /// `code` is one of refused, unavailable, not_found, too_large, timeout, cancelled, failed. The message is shown to
  /// the agent as it stands.
  static func error(_ id: String, code: String, message: String) -> Value {
    ["type": "error", "id": .string(id), "code": .string(code), "message": .string(message)]
  }

  static func event(_ channel: String, _ event: Value, transfer: (stream: String, size: Int, sha256: String)? = nil)
    -> Value
  {
    var frame: [String: Value] = ["type": "event", "channel": .string(channel), "event": event]
    if let transfer {
      frame["transfer"] = [
        "stream": .string(transfer.stream), "size": .number(Double(transfer.size)), "sha256": .string(transfer.sha256),
      ]
    }
    return .object(frame)
  }

  static func text(_ frame: Value) -> String {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
    return String(decoding: (try? encoder.encode(frame)) ?? Data("{}".utf8), as: UTF8.self)
  }

  /// A new stream id: 16 random bytes as 32 lowercase hex digits.
  static func newStreamId() -> String {
    var generator = SystemRandomNumberGenerator()
    return (0..<streamIdBytes).map { _ in String(format: "%02x", UInt8.random(in: 0...255, using: &generator)) }.joined()
  }

  /// A binary frame: the stream id's 16 bytes, then the data. No data closes the stream.
  static func streamFrame(_ stream: String, _ data: Data) -> Data? {
    guard let id = hexBytes(stream), id.count == streamIdBytes, data.count <= streamChunkBytes else { return nil }
    return id + data
  }

  static func decodeStreamFrame(_ frame: Data) -> (stream: String, data: Data)? {
    guard frame.count >= streamIdBytes else { return nil }
    let bytes = [UInt8](frame)
    let id = bytes[0..<streamIdBytes].map { String(format: "%02x", $0) }.joined()
    return (id, Data(bytes[streamIdBytes...]))
  }

  private static func hexBytes(_ hex: String) -> Data? {
    guard hex.count % 2 == 0, hex.allSatisfy({ $0.isHexDigit && !$0.isUppercase }) else { return nil }
    var data = Data()
    var index = hex.startIndex
    while index < hex.endIndex {
      let next = hex.index(index, offsetBy: 2)
      guard let byte = UInt8(hex[index..<next], radix: 16) else { return nil }
      data.append(byte)
      index = next
    }
    return data
  }
}
