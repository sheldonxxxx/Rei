import CommonCrypto
import CryptoKit
import Foundation

/// Who may use the browser relay (docs/device-link.md, "Your browser"): the one extension the owner paired with an
/// eight-character Crockford Base32 code. Pure logic and crypto, so the offline checks can run it; BrowserRelay holds
/// the socket.
struct BrowserPairing: Sendable {
  /// What the Keychain keeps: the secret the extension authenticates with, and the extension it was given to.
  struct Paired: Codable, Equatable, Sendable {
    var secret: String
    var extensionId: String
  }

  /// A code is good for ten minutes and one pairing; five wrong tries end it.
  static let codeLifetime: TimeInterval = 10 * 60
  static let maxWrongCodes = 5
  static let codeLength = 8
  static let codeAlphabet = Array("0123456789ABCDEFGHJKMNPQRSTVWXYZ")
  static let pairingIterations = 100_000
  static let host = "127.0.0.1"
  static let route = "/extension"

  private(set) var paired: Paired?
  private(set) var code: (value: String, expires: Date)?
  private var wrong = 0

  init(paired: Paired?) { self.paired = paired }

  /// Opens pairing with a fresh `XXXX-XXXX` code (replacing any earlier one). The canonical 8 characters are stored in
  /// `code`; use `format` when showing them to the owner.
  mutating func begin(now: Date, random: () -> UInt64 = { UInt64.random(in: 0..<codeLimit) }) -> String {
    let value = Self.code(from: random())
    code = (value, now.addingTimeInterval(Self.codeLifetime))
    wrong = 0
    return value
  }

  mutating func cancel() { code = nil }

  mutating func forget() {
    paired = nil
    code = nil
    wrong = 0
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

  /// The pairing bound to `extensionId`, when it matches the origin's extension.
  func paired(for extensionId: String) -> Paired? {
    guard let paired, !extensionId.isEmpty, paired.extensionId == extensionId else { return nil }
    return paired
  }

  /// Whether another pairing challenge may start now, accounting for challenges already open.
  func canStartPair(active: Int, now: Date) -> Bool {
    guard shown(now: now) != nil else { return false }
    return wrong + max(0, active) < Self.maxWrongCodes
  }

  /// Counts a failed pairing attempt (a wrong code or an abandoned challenge) against the open code. Returns whether
  /// this ended pairing.
  @discardableResult mutating func failAttempt(now: Date) -> Bool {
    guard shown(now: now) != nil else {
      code = nil
      return false
    }
    wrong += 1
    if wrong >= Self.maxWrongCodes {
      code = nil
      return true
    }
    return false
  }

  /// Consumes the open code after the extension proved it knows it. Returns the new pairing to store.
  mutating func complete(code given: String, extensionId: String, secret: String, now: Date) -> Paired? {
    guard Self.validExtensionId(extensionId), let open = shown(now: now), Self.equal(given, open.value) else {
      return nil
    }
    let next = Paired(secret: secret, extensionId: extensionId)
    paired = next
    code = nil
    wrong = 0
    return next
  }

  // MARK: Crockford Base32 codes

  static let codeLimit: UInt64 = 1 << 40

  /// The 40-bit value as 8 Crockford Base32 characters (most significant first).
  static func code(from value: UInt64) -> String {
    var n = value & (codeLimit - 1)
    var characters = Array(repeating: Character("0"), count: codeLength)
    for index in stride(from: codeLength - 1, through: 0, by: -1) {
      characters[index] = codeAlphabet[Int(n & 31)]
      n >>= 5
    }
    return String(characters)
  }

  /// Accepts lowercase, spaces/hyphens, and Crockford's O→0, I/L→1 aliases. Anything else is invalid.
  static func normalizeCode(_ raw: String) -> String? {
    var normalized = ""
    normalized.reserveCapacity(codeLength)
    for character in raw.uppercased() {
      if character == "-" || character.isWhitespace { continue }
      let mapped: Character =
        switch character {
        case "O": "0"
        case "I", "L": "1"
        default: character
        }
      guard codeAlphabet.contains(mapped) else { return nil }
      normalized.append(mapped)
    }
    guard normalized.count == codeLength else { return nil }
    return normalized
  }

  /// `XXXX-XXXX` for an 8-character code; anything else is returned as it is.
  static func format(_ code: String) -> String {
    guard let normalized = normalizeCode(code) else { return code }
    let split = normalized.index(normalized.startIndex, offsetBy: 4)
    return "\(normalized[..<split])-\(normalized[split...])"
  }

  // MARK: Pairing crypto

  struct PairKeys: Equatable, Sendable {
    var codeKey: Data
    var channelKey: Data
    var confirmKey: Data
  }

  struct SealedSecret: Equatable, Sendable {
    var iv: String
    var ciphertext: String
    var tag: String
  }

  struct PairChallenge: Equatable, Sendable {
    var serverPublicKey: String
    var serverNonce: String
    var serverHmac: String
    var clientHmac: String
    var channelKey: Data
    var aad: Data
  }

  /// 32-byte P-256 shared secret from our private key and the peer's uncompressed public key (65 bytes).
  static func sharedSecret(privateKey: Data, peerPublicKey: Data) -> Data? {
    guard let privateKey = try? P256.KeyAgreement.PrivateKey(rawRepresentation: privateKey),
      let publicKey = try? P256.KeyAgreement.PublicKey(x963Representation: peerPublicKey)
    else { return nil }
    guard let secret = try? privateKey.sharedSecretFromKeyAgreement(with: publicKey) else { return nil }
    return secret.withUnsafeBytes { Data($0) }
  }

  static func derivePairingKeys(code: String, salt: Data, sharedSecret: Data) -> PairKeys? {
    guard let normalized = normalizeCode(code), sharedSecret.count == 32, salt.count == 32,
      let codeKey = pbkdf2(code: normalized, salt: salt), codeKey.count == 32
    else { return nil }
    let seed = codeKey + sharedSecret
    guard let channelKey = hkdf(seed: seed, salt: salt, info: "rei-browser-pair-v1/channel"),
      let confirmKey = hkdf(seed: seed, salt: salt, info: "rei-browser-pair-v1/confirm")
    else { return nil }
    return PairKeys(codeKey: codeKey, channelKey: channelKey, confirmKey: confirmKey)
  }

  /// Builds the server's ephemeral ECDH reply and mutual key-confirmation HMACs for a pairing request.
  static func pairChallenge(
    code: String, salt: Data, port: UInt16, route: String = route, clientPublicKey: Data, clientNonce: String,
    serverNonce: String = newNonce()
  ) -> PairChallenge? {
    let serverKey = P256.KeyAgreement.PrivateKey()
    guard let shared = sharedSecret(privateKey: serverKey.rawRepresentation, peerPublicKey: clientPublicKey),
      let keys = derivePairingKeys(code: code, salt: salt, sharedSecret: shared)
    else { return nil }
    let serverHmac = pairingHmac(
      key: keys.confirmKey, role: "server", port: port, route: route, clientNonce: clientNonce,
      serverNonce: serverNonce)
    let clientHmac = pairingHmac(
      key: keys.confirmKey, role: "client", port: port, route: route, clientNonce: clientNonce,
      serverNonce: serverNonce)
    let aad = pairingAAD(port: port, route: route, clientNonce: clientNonce, serverNonce: serverNonce)
    return PairChallenge(
      serverPublicKey: base64URL(serverKey.publicKey.x963Representation), serverNonce: serverNonce,
      serverHmac: serverHmac, clientHmac: clientHmac, channelKey: keys.channelKey, aad: aad)
  }

  static func pairingContext(
    role: String, port: UInt16, route: String = route, clientNonce: String, serverNonce: String
  ) -> Data {
    Data(
      "rei-browser-pair-v1\n\(role)\n\(host):\(port)\n\(route)\n\(clientNonce)\n\(serverNonce)".utf8)
  }

  static func pairingAAD(port: UInt16, route: String = route, clientNonce: String, serverNonce: String) -> Data {
    Data(
      "rei-browser-pair-v1\nseal\n\(host):\(port)\n\(route)\n\(clientNonce)\n\(serverNonce)".utf8)
  }

  static func authContext(
    role: String, port: UInt16, route: String = route, clientNonce: String, serverNonce: String
  ) -> Data {
    Data(
      "rei-browser-auth-v1\n\(role)\n\(host):\(port)\n\(route)\n\(clientNonce)\n\(serverNonce)".utf8)
  }

  static func hmac(key: Data, message: Data) -> Data {
    Data(HMAC<SHA256>.authenticationCode(for: message, using: SymmetricKey(data: key)))
  }

  static func pairingHmac(
    key: Data, role: String, port: UInt16, route: String = route, clientNonce: String, serverNonce: String
  ) -> String {
    base64URL(
      hmac(
        key: key,
        message: pairingContext(
          role: role, port: port, route: route, clientNonce: clientNonce, serverNonce: serverNonce)))
  }

  static func authHmac(
    secret: String, role: String, port: UInt16, route: String = route, clientNonce: String, serverNonce: String
  ) -> String {
    base64URL(
      hmac(
        key: Data(secret.utf8),
        message: authContext(
          role: role, port: port, route: route, clientNonce: clientNonce, serverNonce: serverNonce)))
  }

  static func seal(
    secret: String, channelKey: Data, aad: Data, iv: Data = newRandomBytes(12)
  ) -> SealedSecret? {
    guard iv.count == 12, let nonce = try? AES.GCM.Nonce(data: iv),
      let sealed = try? AES.GCM.seal(
        Data(secret.utf8), using: SymmetricKey(data: channelKey), nonce: nonce, authenticating: aad)
    else { return nil }
    return SealedSecret(
      iv: base64URL(iv), ciphertext: base64URL(sealed.ciphertext), tag: base64URL(sealed.tag))
  }

  static func open(_ sealed: SealedSecret, channelKey: Data, aad: Data) -> String? {
    guard let iv = data(base64URL: sealed.iv), let nonce = try? AES.GCM.Nonce(data: iv),
      let ciphertext = data(base64URL: sealed.ciphertext), let tag = data(base64URL: sealed.tag),
      let box = try? AES.GCM.SealedBox(nonce: nonce, ciphertext: ciphertext, tag: tag),
      let plain = try? AES.GCM.open(box, using: SymmetricKey(data: channelKey), authenticating: aad)
    else { return nil }
    return String(data: plain, encoding: .utf8)
  }

  private static func pbkdf2(code: String, salt: Data) -> Data? {
    let password = Array(code.utf8)
    let saltBytes = Array(salt)
    var derived = [UInt8](repeating: 0, count: 32)
    let status = derived.withUnsafeMutableBufferPointer { out in
      password.withUnsafeBufferPointer { passwordBytes in
        saltBytes.withUnsafeBufferPointer { saltPointer in
          CCKeyDerivationPBKDF(
            CCPBKDFAlgorithm(kCCPBKDF2), UnsafeRawPointer(passwordBytes.baseAddress)?.assumingMemoryBound(to: Int8.self),
            password.count, saltPointer.baseAddress, saltBytes.count,
            CCPseudoRandomAlgorithm(kCCPRFHmacAlgSHA256), UInt32(pairingIterations), out.baseAddress, out.count)
        }
      }
    }
    guard status == kCCSuccess else { return nil }
    return Data(derived)
  }

  private static func hkdf(seed: Data, salt: Data, info: String) -> Data? {
    let key = HKDF<SHA256>.deriveKey(
      inputKeyMaterial: SymmetricKey(data: seed), salt: salt, info: Data(info.utf8), outputByteCount: 32)
    return key.withUnsafeBytes { Data($0) }
  }

  // MARK: Encoding and utilities

  /// A Chrome extension id: 1–64 lowercase ASCII letters.
  static func validExtensionId(_ id: String) -> Bool {
    !id.isEmpty && id.count <= 64 && id.allSatisfy({ $0.isLetter && $0.isASCII && $0.isLowercase })
  }

  /// "chrome-extension://abc…" → "abc…"; nil for anything else.
  static func extensionId(origin: String?) -> String? {
    guard let origin, origin.hasPrefix("chrome-extension://") else { return nil }
    let id = String(origin.dropFirst("chrome-extension://".count))
    return validExtensionId(id) ? id : nil
  }

  /// True for a canonical base64url encoding of exactly 32 bytes (nonces and HMAC-SHA256 values). Delimiters in the
  /// HMAC transcript are newlines, so nonces must never contain them.
  static func isNonce(_ text: String) -> Bool {
    guard let bytes = data(base64URL: text), bytes.count == 32 else { return false }
    return base64URL(bytes) == text
  }

  /// 32 random bytes as hex.
  static func newSecret() -> String {
    let bytes = newRandomBytes(32)
    return bytes.map { String(format: "%02x", $0) }.joined()
  }

  static func newNonce() -> String { base64URL(newRandomBytes(32)) }

  static func newRandomBytes(_ count: Int) -> Data {
    var generator = SystemRandomNumberGenerator()
    var bytes = [UInt8](repeating: 0, count: count)
    for index in bytes.indices { bytes[index] = UInt8.random(in: 0...255, using: &generator) }
    return Data(bytes)
  }

  static func base64URL(_ data: Data) -> String {
    data.base64EncodedString()
      .replacingOccurrences(of: "+", with: "-")
      .replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: "=", with: "")
  }

  static func data(base64URL text: String) -> Data? {
    guard !text.isEmpty, text.count % 4 != 1,
      text.unicodeScalars.allSatisfy({
        ("A"..."Z").contains($0) || ("a"..."z").contains($0) || ("0"..."9").contains($0) || $0 == "-" || $0 == "_"
      })
    else { return nil }
    var base64 = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
    base64 += String(repeating: "=", count: (4 - base64.count % 4) % 4)
    return Data(base64Encoded: base64)
  }

  /// Compares without stopping at the first difference.
  static func equal(_ a: String, _ b: String) -> Bool {
    equal(Data(a.utf8), Data(b.utf8))
  }

  static func equal(_ a: Data, _ b: Data) -> Bool {
    let x = [UInt8](a)
    let y = [UInt8](b)
    guard x.count == y.count else { return false }
    var diff: UInt8 = 0
    for i in x.indices { diff |= x[i] ^ y[i] }
    return diff == 0
  }
}

/// The frames the extension sends Rei Link (apps/browser-extension/src/wire.ts).
enum ExtensionFrame: Equatable, Sendable {
  case pair(browser: Value, extensionId: String, publicKey: String, salt: String, clientNonce: String)
  case pairAuth(hmac: String)
  case hello(extensionId: String, browser: Value, clientNonce: String)
  case auth(hmac: String)
  case result(id: String, result: Value)
  case error(id: String, message: String)
  case event(Value)
  case ping

  static func decode(_ text: String) -> ExtensionFrame? {
    guard let frame = try? JSONDecoder().decode(Value.self, from: Data(text.utf8)) else { return nil }
    switch frame["type"].text {
    case "pair":
      let extensionId = frame["id"].text
      let publicKey = frame["publicKey"].text
      let salt = frame["salt"].text
      let nonce = frame["clientNonce"].text
      guard !extensionId.isEmpty, !publicKey.isEmpty, !salt.isEmpty, !nonce.isEmpty else { return nil }
      return .pair(
        browser: browser(frame["browser"]), extensionId: extensionId, publicKey: publicKey, salt: salt,
        clientNonce: nonce)
    case "pair_auth":
      let hmac = frame["hmac"].text
      return hmac.isEmpty ? nil : .pairAuth(hmac: hmac)
    case "hello":
      let extensionId = frame["extensionId"].text
      let nonce = frame["clientNonce"].text
      guard !extensionId.isEmpty, !nonce.isEmpty else { return nil }
      return .hello(extensionId: extensionId, browser: browser(frame["browser"]), clientNonce: nonce)
    case "auth":
      let hmac = frame["hmac"].text
      return hmac.isEmpty ? nil : .auth(hmac: hmac)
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
