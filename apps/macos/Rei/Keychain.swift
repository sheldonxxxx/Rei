import Foundation
import Security

/// The device token for each Rei server.
///
/// A team-signed build keeps it in the data protection keychain: access comes from the Keychain access group in the
/// app's signature, so macOS never asks. A token an older build left in the login keychain moves over the first time
/// it is read. An ad hoc build has no access group and stays with the login keychain, where macOS asks whenever the
/// app's signature changes.
enum Keychain {
  private static func query(_ address: String, modern: Bool) -> [String: Any] {
    var query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: "org.rei.desktop.device",
      kSecAttrAccount as String: address,
    ]
    // Always set, never left out: on macOS a query without it reaches both keychains, so deleting the old copy
    // also deleted the one just moved.
    query[kSecUseDataProtectionKeychain as String] = modern
    return query
  }

  static func read(_ address: String) throws -> String? {
    switch copy(query(address, modern: true)) {
    case .found(let token): return token
    case .failed(let status) where status != errSecMissingEntitlement: throw failure(status)
    case .missing:
      // Not moved yet: take it from the login keychain once, then keep only the new copy.
      guard case .found(let token) = copy(query(address, modern: false)) else { return nil }
      if (try? add(token, query(address, modern: true))) != nil {
        SecItemDelete(query(address, modern: false) as CFDictionary)
      }
      return token
    case .failed:
      // No access group (an ad hoc build): the login keychain only.
      switch copy(query(address, modern: false)) {
      case .found(let token): return token
      case .missing: return nil
      case .failed(let status): throw failure(status)
      }
    }
  }

  static func save(_ token: String, for address: String) throws {
    do {
      try add(token, query(address, modern: true))
      SecItemDelete(query(address, modern: false) as CFDictionary)
    } catch let error as Status where error.code == errSecMissingEntitlement {
      do { try add(token, query(address, modern: false)) } catch let error as Status { throw failure(error.code) }
    } catch let error as Status {
      throw failure(error.code)
    }
  }

  static func remove(_ address: String) throws {
    for modern in [true, false] {
      let status = SecItemDelete(query(address, modern: modern) as CFDictionary)
      guard status == errSecSuccess || status == errSecItemNotFound || status == errSecMissingEntitlement else {
        throw failure(status)
      }
    }
  }

  private struct Status: Error { let code: OSStatus }

  private enum Lookup {
    case found(String)
    case missing
    case failed(OSStatus)
  }

  private static func copy(_ query: [String: Any]) -> Lookup {
    var search = query
    search[kSecReturnData as String] = true
    var result: CFTypeRef?
    let status = SecItemCopyMatching(search as CFDictionary, &result)
    if status == errSecItemNotFound { return .missing }
    guard status == errSecSuccess, let data = result as? Data, let token = String(data: data, encoding: .utf8) else {
      return .failed(status == errSecSuccess ? errSecDecode : status)
    }
    return .found(token)
  }

  private static func add(_ token: String, _ query: [String: Any]) throws {
    let fields = [kSecValueData as String: Data(token.utf8)]
    let status = SecItemAdd(query.merging(fields) { _, new in new } as CFDictionary, nil)
    if status == errSecDuplicateItem {
      let update = SecItemUpdate(query as CFDictionary, fields as CFDictionary)
      guard update == errSecSuccess else { throw Status(code: update) }
    } else if status != errSecSuccess {
      throw Status(code: status)
    }
  }

  private static func failure(_ status: OSStatus) -> ClientError {
    .server(SecCopyErrorMessageString(status, nil) as String? ?? "Keychain error \(status)")
  }
}
