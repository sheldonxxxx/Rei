import Foundation

struct Operation: Decodable, Identifiable {
  let method, path, group, title, help: String
  let parameters: [Value]
  let file, binary: Bool
  let body: Value?
  var id: String { method + " " + path }
  var reading: Bool { method == "GET" }
  var destructive: Bool { method == "DELETE" || path.hasSuffix("/trash") }
  var action: String {
    if destructive { return path.hasSuffix("/trash") ? "Move to Trash" : "Delete" }
    if binary { return "Save As…" }
    if reading { return "Show" }
    if file { return "Upload" }
    if method == "PATCH" || method == "PUT" { return "Save" }
    return title.components(separatedBy: " ").first ?? "Run"
  }
  var label: String {
    let name = path.split(separator: "/").filter { !$0.hasPrefix("{") }.last.map(String.init) ?? path
    return name.displayName
  }

  static let all: [Operation] = {
    guard let url = Bundle.main.url(forResource: "Operations", withExtension: "json"),
      let data = try? Data(contentsOf: url),
      let routes = try? JSONDecoder().decode([Operation].self, from: data)
    else { return [] }
    return routes.filter { route in
      !["events", "system"].contains(route.group) && !route.path.contains("callback")
        && !route.path.hasSuffix("/stream") && route.path != "stream"
        && ![
          "auth/login", "auth/setup", "auth/logout", "auth/state", "push/key", "push/subscriptions",
          "devices/current/presence", "devices/current/channels", "connectors/oauth/finish",
        ].contains(route.path)
        && !route.path.contains("passkeys/login") && !route.path.contains("passkeys/register")
    }
  }()

  func target(_ values: Value) throws -> (String, [String: String]) {
    var result = path
    var query: [String: String] = [:]
    for p in parameters {
      let key = p["name"].text
      let input = values[key].text
      if input.isEmpty {
        if p["required"].flag { throw ClientError.server("Enter \(key.displayName).") }
        continue
      }
      if p["in"] == "path" {
        guard ![".", ".."].contains(input), input.rangeOfCharacter(from: CharacterSet(charactersIn: "/\\?#%")) == nil
        else {
          throw ClientError.server("Invalid \(key.displayName).")
        }
        result = result.replacingOccurrences(of: "{\(key)}", with: input)
      } else {
        query[key] = input
      }
    }
    return (result, query)
  }
}

extension Value {
  var initial: Value {
    if let fixed = fields["const"] { return fixed }
    if self["enum"].list.contains("deny") { return "deny" }
    if let choice = self["enum"].list.first { return choice }
    if let variant = self["anyOf"].list.first { return variant.initial }
    switch self["type"].text {
    case "boolean": return .bool(false)
    case "integer", "number": return .number(self["minimum"].numeric)
    case "array": return .array([])
    case "object":
      var object: Value = [:]
      for key in self["required"].list { object[key.text] = self["properties"][key.text].initial }
      return object
    case "null": return .null
    default: return ""
    }
  }
}
