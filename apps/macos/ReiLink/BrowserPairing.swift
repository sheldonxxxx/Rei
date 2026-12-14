import Foundation

/// Who may use the browser relay (docs/device-link.md, "Your browser"): the one extension the owner paired with a
/// six-digit code. Pure logic, so the offline checks can run it; BrowserRelay holds the socket.
struct BrowserPairing: Sendable {
  /// What the Keychain keeps: the secret the extension says hello with, and the extension it was given to.
  struct Paired: Codable, Equatable, Sendable {
    var secret: String
    var extensionId: String
  }

  /// A code is good for five minutes and one pairing; five wrong tries end it.
  static let codeLifetime: TimeInterval = 5 * 60
  static let maxWrongCodes = 5

  private(set) var paired: Paired?
  private(set) var code: (value: String, expires: Date)?
  private var wrong = 0

  init(paired: Paired?) { self.paired = paired }

  /// Opens pairing with a fresh code (replacing any earlier one).
  mutating func begin(now: Date, random: () -> UInt32 = { UInt32.random(in: 0..<1_000_000) }) -> String {
    let value = String(format: "%06u", random() % 1_000_000)
    code = (value, now.addingTimeInterval(Self.codeLifetime))
    wrong = 0
    return value
  }

  mutating func cancel() { code = nil }

  mutating func forget() {
    paired = nil
    code = nil
  }

  /// The code shown, unless it has run out.
  func shown(now: Date) -> (value: String, expires: Date)? {
    guard let code, code.expires > now else { return nil }
    return code
  }

  /// Whether a WebSocket handshake from `origin` may go on: an extension's origin, and once paired only the paired
  /// extension's unless a code is open. A web page (https://…) never gets through.
  func allows(origin: String?, now: Date) -> Bool {
    guard let id = Self.extensionId(origin: origin) else { return false }
    if shown(now: now) != nil { return true }
    return paired?.extensionId == id
  }

  enum Outcome: Equatable {
    /// Accepted; `secret` is set when this was a pairing (send `paired` first).
    case ready(secret: String?)
    case refused(String)
  }

  /// A `pair` frame. `secret` is drawn only when the code is right.
  mutating func pair(code given: String, extensionId: String, now: Date, secret: () -> String) -> Outcome {
    guard let open = shown(now: now) else {
      code = nil
      return .refused("Rei is not pairing now. In Rei, open Settings → This Mac → Browser and choose Pair a browser.")
    }
    guard Self.equal(given, open.value), !extensionId.isEmpty else {
      wrong += 1
      if wrong >= Self.maxWrongCodes { code = nil }
      return .refused("That code is not the one Rei shows.")
    }
    let next = Paired(secret: secret(), extensionId: extensionId)
    paired = next
    code = nil
    return .ready(secret: next.secret)
  }

  /// A `hello` frame from `extensionId` (taken from the connection's origin).
  func hello(secret: String, extensionId: String) -> Outcome {
    guard let paired, paired.extensionId == extensionId, Self.equal(secret, paired.secret) else {
      return .refused("This browser is no longer paired with Rei. Pair it again under Settings → This Mac → Browser.")
    }
    return .ready(secret: nil)
  }

  /// "chrome-extension://abc…" → "abc…"; nil for anything else.
  static func extensionId(origin: String?) -> String? {
    guard let origin, origin.hasPrefix("chrome-extension://") else { return nil }
    let id = String(origin.dropFirst("chrome-extension://".count))
    guard !id.isEmpty, id.count <= 64, id.allSatisfy({ $0.isLetter && $0.isASCII && $0.isLowercase }) else { return nil }
    return id
  }

  /// 32 random bytes as hex.
  static func newSecret() -> String {
    var generator = SystemRandomNumberGenerator()
    return (0..<32).map { _ in String(format: "%02x", UInt8.random(in: 0...255, using: &generator)) }.joined()
  }

  /// Compares without stopping at the first difference.
  static func equal(_ a: String, _ b: String) -> Bool {
    let x = Array(a.utf8)
    let y = Array(b.utf8)
    guard x.count == y.count else { return false }
    var diff: UInt8 = 0
    for i in x.indices { diff |= x[i] ^ y[i] }
    return diff == 0
  }
}

/// The frames the extension sends Rei Link (apps/browser-extension/src/wire.ts).
enum ExtensionFrame: Equatable, Sendable {
  case pair(code: String, browser: Value, extensionId: String)
  case hello(secret: String, browser: Value)
  case result(id: String, result: Value)
  case error(id: String, message: String)
  case event(Value)
  case ping

  static func decode(_ text: String) -> ExtensionFrame? {
    guard let frame = try? JSONDecoder().decode(Value.self, from: Data(text.utf8)) else { return nil }
    switch frame["type"].text {
    case "pair": return .pair(code: frame["code"].text, browser: browser(frame["browser"]), extensionId: frame["id"].text)
    case "hello": return .hello(secret: frame["secret"].text, browser: browser(frame["browser"]))
    case "result" where !frame["id"].text.isEmpty: return .result(id: frame["id"].text, result: frame["result"])
    case "error" where !frame["id"].text.isEmpty:
      return .error(id: frame["id"].text, message: frame["message"].text.isEmpty ? "The browser failed." : frame["message"].text)
    case "event" where !frame["event"]["type"].text.isEmpty: return .event(frame["event"])
    case "ping": return .ping
    default: return nil
    }
  }

  /// The browser offer as the server's schema has it: name, version and the extension's version, each cut to 40.
  private static func browser(_ info: Value) -> Value {
    let cut = { (text: String, fallback: String) in Value.string(String((text.isEmpty ? fallback : text).prefix(40))) }
    return ["name": cut(info["name"].text, "Chrome"), "version": cut(info["version"].text, ""), "extension": cut(info["extension"].text, "")]
  }
}
