import Foundation

// Rules behind the Settings panes, kept apart from their views so the offline checks can read them.

/// A plugin package as the editor holds it. Other files of each skill are kept as they are.
struct PluginPackageDraft: Equatable {
  struct Skill: Identifiable, Equatable {
    let id = UUID()
    var name: String
    var skillMd: String
    var files: [Value]
  }
  struct Connection: Identifiable, Equatable {
    let id = UUID()
    var name: String
    var url: String
    var auth: String
    /// The skills to read first, by id: a renamed skill stays chosen.
    var skills: [Skill.ID]
  }
  var name = ""
  var description = ""
  var skills: [Skill] = []
  var mcp: [Connection] = []

  init() {}
  init(_ value: Value) {
    name = value["name"].text
    description = value["description"].text
    skills = value["skills"].list.map { skill in
      let files = skill["files"].list
      return Skill(name: skill["name"].text,
                   skillMd: files.first { $0["path"].text == "SKILL.md" }?["content"].text ?? "", files: files)
    }
    let byName = Dictionary(skills.map { ($0.name, $0.id) }, uniquingKeysWith: { first, _ in first })
    mcp = value["mcp"].list.map {
      Connection(name: $0["name"].text, url: $0["url"].text, auth: $0["auth"].text.isEmpty ? "none" : $0["auth"].text,
                 skills: $0["skills"].list.compactMap { byName[$0.text] })
    }
  }

  var value: Value {
    [
      "formatVersion": .number(1),
      "name": .string(name.trimmingCharacters(in: .whitespaces)),
      "description": .string(description.trimmingCharacters(in: .whitespacesAndNewlines)),
      "skills": .array(skills.map { skill in
        var files = skill.files.filter { $0["path"].text != "SKILL.md" }
        files.insert(["path": "SKILL.md", "encoding": "text", "content": .string(skill.skillMd)], at: 0)
        return ["name": .string(skill.name), "files": .array(files)]
      }),
      "mcp": .array(mcp.map { connection -> Value in
        let chosen = connection.skills.compactMap { id in skills.first { $0.id == id }?.name }
        return ["name": .string(connection.name), "url": .string(connection.url.trimmingCharacters(in: .whitespaces)),
                "auth": .string(connection.auth), "skills": .array(chosen.map(Value.string))]
      }),
    ]
  }
}

/// What changes in a skill when its SKILL.md is edited. The other files are those of the version the edit began on, also
/// when another version is shown in the meantime.
struct SkillEdit: Equatable {
  let files: [Value]
  var text: String

  init(files: [Value]) {
    self.files = files
    text = files.first { $0["path"].text == "SKILL.md" }?["content"].text ?? ""
  }

  var changed: Bool { self != SkillEdit(files: files) }

  var result: [Value] {
    files.map { file in
      guard file["path"].text == "SKILL.md" else { return file }
      var next = file
      next["encoding"] = "text"
      next["content"] = .string(text)
      return next
    }
  }
}

/// A clock time as it is typed, such as "2027-01-05T09:00". The zone it is meant in is a separate setting, so this reads
/// and writes what a date picker on this Mac shows, whatever that zone is.
enum ClockTime {
  private static func formatter(_ zone: TimeZone) -> DateFormatter {
    let f = DateFormatter()
    f.locale = Locale(identifier: "en_US_POSIX")
    f.calendar = Calendar(identifier: .gregorian)
    f.timeZone = zone
    f.dateFormat = "yyyy-MM-dd'T'HH:mm"
    return f
  }

  static func text(_ date: Date, shownIn zone: TimeZone = .current) -> String { formatter(zone).string(from: date) }

  static func date(_ text: String, shownIn zone: TimeZone = .current) -> Date? {
    let f = formatter(zone)
    if let date = f.date(from: text) { return date }
    // A time this Mac's own clock skips (summer time) moves to the next one it has.
    f.isLenient = true
    return f.date(from: text)
  }

  /// The day a date picker shows, such as "2027-01-05".
  static func day(_ date: Date, shownIn zone: TimeZone = .current) -> String {
    String(text(date, shownIn: zone).prefix(10))
  }
}

/// A list that is read again from its newest page while older pages are loaded.
enum PagedRows {
  /// The fresh page on top of the older rows, or nil when the two no longer meet and only the fresh page is sure.
  static func refreshed<Row>(_ rows: [Row], with page: [Row], id: (Row) -> String) -> [Row]? {
    let fresh = Set(page.map(id))
    guard rows.count > page.count, rows.contains(where: { fresh.contains(id($0)) }) else { return nil }
    return page + rows.filter { !fresh.contains(id($0)) }
  }

  static func appended<Row>(_ page: [Row], to rows: [Row], id: (Row) -> String) -> [Row] {
    let known = Set(rows.map(id))
    return rows + page.filter { !known.contains(id($0)) }
  }
}

/// A program's arguments in a text field, one on each line.
enum ArgumentLines {
  static func text(_ arguments: [String]) -> String { arguments.joined(separator: "\n") }

  /// The arguments a text means. Those of `saved` that were not touched stay exactly as they were, also when they hold
  /// line breaks or nothing at all, which a line cannot say.
  static func arguments(_ text: String, saved: [String]) -> [String] {
    let lines = text.components(separatedBy: "\n")
    var (first, last) = (0, lines.count)
    var (head, tail) = (0, saved.count)
    while head < tail {
      let own = saved[head].components(separatedBy: "\n")
      guard first + own.count <= last, Array(lines[first..<(first + own.count)]) == own else { break }
      first += own.count
      head += 1
    }
    while tail > head {
      let own = saved[tail - 1].components(separatedBy: "\n")
      guard last - own.count >= first, Array(lines[(last - own.count)..<last]) == own else { break }
      last -= own.count
      tail -= 1
    }
    let edited = lines[first..<last].map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
    return Array(saved[..<head]) + edited + Array(saved[tail...])
  }
}

/// A page an MCP token may be given, as the token's editor lists it.
struct MCPTokenPage: Identifiable, Hashable {
  let id, title: String
  var depth = 0
  /// "In Trash" or "Missing", for a page the token still holds though Knowledge no longer lists it.
  var gone: String?

  /// Pages of the token that the page tree leaves out. Listed, they can be taken away from the token.
  static func gone(of token: Value?, listed: Set<String>) -> [MCPTokenPage] {
    (token?["allowedPages"].list ?? []).compactMap { page in
      let id = page["pageId"].text
      guard !id.isEmpty, !listed.contains(id) else { return nil }
      let title = page["title"].text
      return MCPTokenPage(
        id: id, title: title.isEmpty ? "Unknown page" : title, gone: page["status"] == "trashed" ? "In Trash" : "Missing")
    }
  }
}

/// How long Rei waits for a model unless told otherwise: DEFAULT_MODEL_DEADLINES in packages/protocol/src/api.ts.
enum ModelDeadlineDefaults {
  static let milliseconds: [String: Double] = ["firstEventMs": 900_000, "idleMs": 900_000, "totalMs": 7_200_000]
}
