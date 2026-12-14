import Foundation

// A2UI dynamic values and checks against a surface's data model, matching `surface-eval.ts` in the protocol package:
// bindings (`{"@path": ...}`), Rei's catalog functions and `@index`. Pure, so the renderer and tests share it.

extension Value {
  /// The absolute JSON Pointer of `path` inside `scope` (a path inside a template is relative to its item).
  static func absolute(_ path: String, scope: String?) -> String {
    if path.hasPrefix("/") { return path }
    if path.isEmpty || path == "." { return scope ?? "/" }
    let base = (scope ?? "") == "/" ? "" : (scope ?? "")
    return base + "/" + path
  }

  func segments(_ path: String, scope: String) -> [String] {
    let full = Value.absolute(path, scope: scope)
    return full.split(separator: "/", omittingEmptySubsequences: true).map {
      $0.replacingOccurrences(of: "~1", with: "/").replacingOccurrences(of: "~0", with: "~")
    }
  }

  func read(_ path: String, scope: String = "") -> Value {
    segments(path, scope: scope).reduce(self) { node, name in
      if node.isArray, let i = Int(name), node.list.indices.contains(i) { return node.list[i] }
      return node[name]
    }
  }

  mutating func write(_ path: String, value: Value, scope: String = "") {
    let parts = segments(path, scope: scope)
    if parts.isEmpty {
      if case .object = value { self = value }
      return
    }
    guard parts.count <= 64, !parts.contains(where: { ["__proto__", "constructor", "prototype"].contains($0) }) else {
      return
    }
    func changed(_ node: Value, at index: Int) -> Value {
      if index == parts.count { return value }
      let key = parts[index]
      if node.isArray {
        var list = node.list
        guard let i = Int(key), i >= 0, i <= list.count else { return node }
        if i == list.count { list.append(changed(.null, at: index + 1)) } else { list[i] = changed(list[i], at: index + 1) }
        return .array(list)
      }
      if node == .null, let i = Int(key), i == 0 { return .array([changed(.null, at: index + 1)]) }
      var object: Value = node.fields.isEmpty && node != .object([:]) ? [:] : node
      object[key] = changed(node[key], at: index + 1)
      return object
    }
    self = changed(self, at: 0)
  }

  /// A value as text, the way the web renderer shows it: objects and arrays as compact JSON.
  var plain: String {
    switch self {
    case .null: return ""
    case .object, .array:
      let encoder = JSONEncoder()
      encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
      return (try? String(decoding: encoder.encode(self), as: UTF8.self)) ?? ""
    default: return text
    }
  }

  /// Resolves one dynamic value: a literal as it is, a binding looked up, a function called.
  func dynamic(_ value: Value, scope: String? = nil, index: Int? = nil) -> Value {
    if case .string(let path)? = value.fields["@path"] { return read(Value.absolute(path, scope: scope)) }
    if case .string(let name)? = value.fields["@call"] { return call(name, args: value["args"], scope: scope, index: index) }
    return value
  }

  func text(_ value: Value, scope: String? = nil, index: Int? = nil) -> String {
    dynamic(value, scope: scope, index: index).plain
  }

  /// Resolves dynamic leaves inside nested objects and arrays (the values of a `rei:mutate` payload, legacy callers).
  func resolve(_ expression: Value, scope: String = "", index: Int? = nil, depth: Int = 0) -> Value {
    if depth > 8 { return expression }
    if expression.fields["@path"] != nil || expression.fields["@call"] != nil {
      return dynamic(expression, scope: scope.isEmpty ? nil : scope, index: index ?? Value.index(of: scope))
    }
    switch expression {
    case .array(let items): return .array(items.map { resolve($0, scope: scope, index: index, depth: depth + 1) })
    case .object(let fields):
      return .object(fields.mapValues { resolve($0, scope: scope, index: index, depth: depth + 1) })
    default: return expression
    }
  }

  /// The messages of a component's failing `@checks` (empty when it passes).
  func failingChecks(_ component: Value, scope: String? = nil, index: Int? = nil) -> [String] {
    component["@checks"].list.compactMap { rule in
      let result = Value.check(dynamic(rule["condition"], scope: scope, index: index))
      if result.valid { return nil }
      if case .string(let message) = rule["message"] { return message }
      return result.message ?? "This value is not valid."
    }
  }

  /// An action event's context: each value resolved against the data model.
  func context(_ context: Value, scope: String? = nil, index: Int? = nil) -> Value {
    .object(context.fields.mapValues { dynamic($0, scope: scope, index: index) })
  }

  /// formatString's `${...}` interpolation: data paths only (a nested function call yields nothing).
  func interpolate(_ template: String, scope: String?) -> String {
    var output = ""
    var rest = Substring(template)
    while let start = rest.range(of: "${") {
      let escaped = start.lowerBound > rest.startIndex && rest[rest.index(before: start.lowerBound)] == "\\"
      guard let end = rest[start.upperBound...].firstIndex(of: "}") else { break }
      if escaped {
        output += rest[..<rest.index(before: start.lowerBound)] + rest[start.lowerBound...end]
      } else {
        output += rest[..<start.lowerBound]
        let expression = rest[start.upperBound..<end].trimmingCharacters(in: .whitespaces)
        if expression.range(of: #"^[A-Za-z_@]\w*\("#, options: .regularExpression) == nil {
          output += read(Value.absolute(expression, scope: scope)).plain
        }
      }
      rest = rest[rest.index(after: end)...]
    }
    return output + rest
  }

  private static func index(of scope: String) -> Int? {
    scope.split(separator: "/").last.flatMap { Int($0) }
  }

  private static func check(_ value: Value) -> (valid: Bool, message: String?) {
    if case .bool(let valid)? = value.fields["valid"] {
      return (valid, value["message"].text.isEmpty ? nil : value["message"].text)
    }
    return (value == .bool(true), nil)
  }

  private func call(_ name: String, args: Value, scope: String?, index: Int?) -> Value {
    let arg = { (key: String) in self.dynamic(args[key], scope: scope, index: index) }
    func bound(_ n: Double) -> Bool {
      if case .number(let low) = args["min"], n < low { return false }
      if case .number(let high) = args["max"], n > high { return false }
      return true
    }
    switch name {
    case "required":
      let v = arg("value")
      return .bool(!(v == .null || v == "" || v == .array([])))
    case "regex":
      guard case .string(let pattern) = args["pattern"],
        let regex = try? NSRegularExpression(pattern: pattern)
      else { return .bool(false) }
      let text = arg("value").plain
      return .bool(regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) != nil)
    case "length": return .bool(bound(Double(arg("value").plain.utf16.count)))
    case "numeric":
      let raw = arg("value")
      let number: Double?
      switch raw {
      case .number(let n): number = n
      case .string(let s): number = s.trimmingCharacters(in: .whitespaces).isEmpty ? nil : Double(s.trimmingCharacters(in: .whitespaces))
      case .bool(let b): number = b ? 1 : 0
      default: number = nil
      }
      guard let number, number.isFinite else { return .bool(false) }
      return .bool(bound(number))
    case "email":
      return .bool(arg("value").plain.range(of: #"^[^\s@]+@[^\s@]+\.[^\s@]+$"#, options: .regularExpression) != nil)
    case "formatString":
      guard case .string(let template) = arg("value") else { return "" }
      return .string(interpolate(template, scope: scope))
    case "and":
      guard args["values"].isArray else { return .bool(false) }
      return .bool(args["values"].list.allSatisfy { Value.check(dynamic($0, scope: scope, index: index)).valid })
    case "or":
      return .bool(args["values"].list.contains { Value.check(dynamic($0, scope: scope, index: index)).valid })
    case "not": return .bool(!Value.check(arg("value")).valid)
    case "@index":
      let offset: Double = if case .number(let n) = args["offset"] { n } else { 0 }
      return .number(Double(index ?? Value.index(of: scope ?? "") ?? 0) + offset)
    default: return .null
    }
  }
}
