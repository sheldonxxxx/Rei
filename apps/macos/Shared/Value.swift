import Foundation
import SwiftUI

/// A protocol value for extensible surfaces, inspector records and settings.
enum Value: Codable, Sendable, Hashable, ExpressibleByStringLiteral, ExpressibleByDictionaryLiteral {
  case object([String: Value])
  case array([Value])
  case string(String)
  case number(Double)
  case bool(Bool)
  case null

  init(stringLiteral value: String) { self = .string(value) }
  init(dictionaryLiteral elements: (String, Value)...) { self = .object(Dictionary(uniqueKeysWithValues: elements)) }

  init(from decoder: Decoder) throws {
    let c = try decoder.singleValueContainer()
    if c.decodeNil() {
      self = .null
    } else if let value = try? c.decode(Bool.self) {
      self = .bool(value)
    } else if let value = try? c.decode(Double.self) {
      self = .number(value)
    } else if let value = try? c.decode(String.self) {
      self = .string(value)
    } else if let value = try? c.decode([Value].self) {
      self = .array(value)
    } else {
      self = .object(try c.decode([String: Value].self))
    }
  }

  func encode(to encoder: Encoder) throws {
    var c = encoder.singleValueContainer()
    switch self {
    case .null: try c.encodeNil()
    case .string(let s): try c.encode(s)
    case .number(let n): try c.encode(n)
    case .bool(let b): try c.encode(b)
    case .object(let o): try c.encode(o)
    case .array(let a): try c.encode(a)
    }
  }

  var fields: [String: Value] {
    if case .object(let o) = self { return o }
    return [:]
  }
  var list: [Value] {
    if case .array(let a) = self { return a }
    return []
  }
  var flag: Bool { self == .bool(true) }
  var numeric: Double {
    if case .number(let n) = self { return n }
    return Double(text) ?? 0
  }
  var text: String {
    switch self {
    case .string(let s): s
    case .number(let n): n.rounded() == n ? String(format: "%.0f", n) : String(n)
    case .bool(let b): String(b)
    default: ""
    }
  }
  var formatted: String {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
    return (try? String(decoding: encoder.encode(self), as: UTF8.self)) ?? ""
  }
  subscript(_ key: String) -> Value {
    get { fields[key] ?? .null }
    set {
      var o = fields
      o[key] = newValue
      self = .object(o)
    }
  }
  func decoded<T: Decodable>(_ type: T.Type) throws -> T {
    try JSONDecoder().decode(type, from: JSONEncoder().encode(self))
  }
  var title: String {
    for key in ["title", "name", "label", "summary", "headline", "text", "description", "id"]
    where !self[key].text.isEmpty {
      return self[key].text
    }
    return text
  }
}

extension String {
  var displayName: String {
    let words = replacingOccurrences(of: "([a-z])([A-Z])", with: "$1 $2", options: .regularExpression)
      .replacingOccurrences(of: "_", with: " ").replacingOccurrences(of: "-", with: " ")
    return words.prefix(1).uppercased() + words.dropFirst()
  }
}
extension Value {
  var isArray: Bool {
    if case .array = self { return true }
    return false
  }
}
extension Value {
  var isString: Bool {
    if case .string = self { return true }
    return false
  }
  /// Indented JSON for reading; a string shows as itself.
  var pretty: String {
    if case .string(let s) = self { return s }
    return formatted
  }
  /// One-line JSON.
  var compact: String {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
    return (try? String(decoding: encoder.encode(self), as: UTF8.self)) ?? ""
  }
}

/// A JSON row with a stable identity for `ForEach`.
///
/// Use `ForEach(list, key: "id")` instead of `ForEach(list, key: "id")`: SwiftUI compares the identity
/// key path when a `List` diffs its rows, and comparing a key path that carries a subscript argument
/// crashes the runtime ("UnsafeRawBufferPointer with negative count").
struct KeyedValue: Identifiable {
  let id: String
  let value: Value

  /// Rows keyed by `key`; a missing or repeated key falls back to the row's position, so identities stay unique.
  static func rows(_ list: [Value], key: String) -> [KeyedValue] {
    var seen = Set<String>()
    return list.enumerated().map { index, value in
      var id = value[key].text
      if id.isEmpty || !seen.insert(id).inserted { id = "#\(index)" }
      return KeyedValue(id: id, value: value)
    }
  }
}

extension ForEach where Data == [KeyedValue], ID == String, Content: View {
  init(_ data: [Value], key: String, @ViewBuilder content: @escaping (Value) -> Content) {
    self.init(KeyedValue.rows(data, key: key), id: \.id) { content($0.value) }
  }
}
