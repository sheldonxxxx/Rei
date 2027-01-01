import Foundation
import Observation

// Knowledge response shapes (packages/protocol/src/knowledge.ts). Numbers stay Double: Value keeps every number as one.

struct KnowledgeActor: Decodable, Hashable {
  let kind: String
  let id: String?
  let name: String
}

struct KnowledgeMetadata: Decodable, Hashable {
  let tags: [String]
}

struct KnowledgePageInfo: Decodable, Hashable {
  let id: String
  let parentId: String?
  let title, description: String
  let metadata: KnowledgeMetadata
  let revision: Double
  let locked, pinned, inbox, external: Bool
  let createdBy: KnowledgeActor
  let createdAt: Double
  let updatedBy: KnowledgeActor
  let updatedAt: Double
  let trashedAt: Double?
}

struct KnowledgeNode: Decodable, Hashable, Identifiable {
  let id: String
  let parentId: String?
  let title, description: String
  let activityAt, updatedAt: Double
  let updatedBy: KnowledgeActor
  let locked, pinned, inbox: Bool
  let childCount: Double
  let path: String?
  let trashedAt: Double?
  var children: Int { Int(childCount) }
}

struct KnowledgeRevision: Decodable, Hashable, Identifiable {
  let metadata: KnowledgeMetadata
  let revision: Double
  let title, description: String
  let actor: KnowledgeActor
  let sessionId, sessionTitle, runId: String?
  let external: Bool
  let note: String?
  let createdAt, updatedAt: Double
  var id: Double { revision }
}

struct KnowledgeDetail: Decodable {
  struct Link: Decodable, Hashable, Identifiable {
    let id, title: String
    let path: String?
  }
  struct FileLink: Decodable, Hashable, Identifiable {
    let fileId: String
    let versionId, name: String?
    let available: Bool
    let contentVersionId, mediaType: String?
    var id: String { fileId + "@" + (versionId ?? "") }
  }
  let page: KnowledgePageInfo
  let body: String
  let ancestors: [Link]
  let children: [KnowledgeNode]
  let backlinks: [Link]
  let files: [FileLink]
  let revisions: [KnowledgeRevision]
}

struct KnowledgeHit: Decodable, Hashable, Identifiable {
  let pageId, title, path, section, snippet: String
  let updatedAt: Double
  let matched: [String]
  var id: String { pageId + "#" + section }
}

struct KnowledgeOverview: Decodable {
  struct Week: Decodable, Hashable {
    let actor: KnowledgeActor
    let created, edited: Double
  }
  struct Inbox: Decodable {
    let id: String
    let count: Double
    let newest: [KnowledgeNode]
  }
  struct Meaning: Decodable {
    let state: String
    let sections, embedded: Double
    let lastError: String?
    var text: String {
      switch state {
      case "off": "Keyword search only"
      case "down": "Embedder down — keyword search only"
      case "indexing": "Meaning search: \(Int(embedded)) of \(Int(sections)) sections ready"
      default: "Keyword and meaning search"
      }
    }
  }
  let pinned, recent: [KnowledgeNode]
  let week: [Week]
  let inbox: Inbox
  let external, locked: [KnowledgeNode]
  let trashCount, pageCount: Double
  let meaning: Meaning
}

/// An unsaved edit of a page: properties and body, or the whole Markdown source with its YAML header.
struct KnowledgeDraft: Equatable {
  var title: String
  var description: String
  var tags: [String]
  var body: String
  /// The revision the editor opened. Saving against an older one is a conflict.
  var base: Double
  var source: String?

  init(_ detail: KnowledgeDetail) {
    title = detail.page.title
    description = detail.page.description
    tags = detail.page.metadata.tags
    body = detail.body
    base = detail.page.revision
  }

  /// What is left to save after `sent` was saved as `saved`: nil when nothing was typed since, otherwise this draft on
  /// top of the saved revision.
  func remaining(after sent: KnowledgeDraft, saved: KnowledgeDetail) -> KnowledgeDraft? {
    guard self != sent else { return nil }
    var next = self
    next.base = saved.page.revision
    return next
  }

  func differs(from detail: KnowledgeDetail) -> Bool {
    if let source { return source != KnowledgeDraft(detail).serialized }
    return title != detail.page.title || description != detail.page.description || body != detail.body
      || tags != detail.page.metadata.tags
  }

  /// Parses raw Markdown source with its YAML header back into the editable fields, throwing without mutating `self`
  /// when the header is invalid.
  mutating func applySource(_ source: String) throws {
    let parsed = try KnowledgeSourceParser.parse(source)
    title = parsed.title
    description = parsed.description
    tags = parsed.tags
    body = parsed.body
    self.source = nil
  }

  /// The page as one Markdown file with a YAML header, as web's "Edit Markdown source" writes it. JSON strings are
  /// valid YAML double-quoted scalars, so every value survives exactly.
  var serialized: String {
    func quote(_ text: String) -> String {
      let data = (try? JSONEncoder().encode(text)) ?? Data("\"\"".utf8)
      return String(decoding: data, as: UTF8.self)
    }
    var header = "title: \(quote(title))\n"
    if !description.isEmpty { header += "description: \(quote(description))\n" }
    header += "tags: [" + tags.map(quote).joined(separator: ", ") + "]\n"
    return "---\n" + header + "---\n" + body
  }
}

/// Ticks are saved one after another. One made on a revision that an earlier tick of ours replaced goes on top of the
/// result; a change by anyone else is still refused by the server, because the task's place may have moved.
struct KnowledgeTicks {
  private var ours: Set<Double> = []
  private var newest: Double = 0

  /// The revision to save a tick against, made while the page showed `shown`.
  mutating func base(shown: Double) -> Double {
    if !ours.contains(shown) {
      ours = [shown]
      newest = shown
    }
    return newest
  }

  mutating func saved(_ revision: Double) {
    ours.insert(revision)
    newest = revision
  }

  mutating func refused() { ours = [] }
}

enum KnowledgeSourceParser {
  struct Parsed: Equatable {
    let title: String
    let description: String
    let tags: [String]
    let body: String
  }

  private static let maxHeaderBytes = 16 * 1024

  static func parse(_ source: String) throws -> Parsed {
    let text = source.replacingOccurrences(of: "\r\n", with: "\n")
    guard text.hasPrefix("---\n") else {
      throw ClientError.server("sourceMarkdown: Start with a YAML header delimited by --- and containing title.")
    }
    let afterOpen = text.index(text.startIndex, offsetBy: 4)
    guard let closeRange = text.range(of: "\n---", range: afterOpen..<text.endIndex) else {
      throw ClientError.server("sourceMarkdown: Close the YAML header with --- on its own line.")
    }
    let afterClose = closeRange.upperBound
    guard afterClose == text.endIndex || text[afterClose] == "\n" else {
      throw ClientError.server("sourceMarkdown: Close the YAML header with --- on its own line.")
    }
    let header = String(text[afterOpen..<closeRange.lowerBound])
    guard header.utf8.count <= maxHeaderBytes else {
      throw ClientError.server("sourceMarkdown: The YAML header must be at most 16 KiB.")
    }

    let lines = header.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
    var values: [String: String] = [:]
    var rawTags: [String]?
    var seen = Set<String>()
    var i = 0
    while i < lines.count {
      let line = lines[i]
      let trimmed = line.trimmingCharacters(in: .whitespaces)
      if trimmed.isEmpty || trimmed.hasPrefix("#") {
        i += 1
        continue
      }
      if line.first == " " || line.first == "\t" {
        throw ClientError.server("sourceMarkdown: Unexpected indentation in YAML header (line \(i + 2)).")
      }
      guard let colon = line.firstIndex(of: ":") else {
        throw ClientError.server("sourceMarkdown: Expected a key: value entry (line \(i + 2)).")
      }
      let key = line[..<colon].trimmingCharacters(in: .whitespaces)
      guard ["title", "description", "tags"].contains(key) else {
        throw ClientError.server("\(key): Supported fields: title, description, tags.")
      }
      guard seen.insert(key).inserted else {
        throw ClientError.server("\(key): Duplicate field in YAML header.")
      }
      let rest = String(line[line.index(after: colon)...]).trimmingCharacters(in: .whitespaces)
      if key == "tags" {
        if rest.isEmpty {
          var list: [String] = []
          var j = i + 1
          while j < lines.count {
            let sub = lines[j]
            let subTrim = sub.trimmingCharacters(in: .whitespaces)
            if subTrim.isEmpty || subTrim.hasPrefix("#") {
              j += 1
              continue
            }
            if subTrim == "-" || subTrim.hasPrefix("- ") {
              let itemText = subTrim == "-" ? "" : String(subTrim.dropFirst(2)).trimmingCharacters(in: .whitespaces)
              list.append(try parseScalar(itemText, field: "tags"))
              j += 1
              continue
            }
            break
          }
          rawTags = list
          i = j
          continue
        } else {
          rawTags = try parseFlowList(rest)
        }
      } else {
        values[key] = try parseScalar(rest, field: key)
      }
      i += 1
    }

    let rawTitle = values["title"] ?? ""
    try checkTextField(rawTitle, field: "title", max: 200)
    let title = collapseWhitespace(rawTitle)
    guard !title.isEmpty else {
      throw ClientError.server("title: A title is required.")
    }
    let rawDescription = values["description"] ?? ""
    if !rawDescription.isEmpty {
      try checkTextField(rawDescription, field: "description", max: 300)
    }
    let description = collapseWhitespace(rawDescription)
    var tags: [String] = []
    for entry in rawTags ?? [] {
      tags = try KnowledgeTags.adding(entry, to: tags)
    }
    let bodyStart = afterClose < text.endIndex ? text.index(after: afterClose) : afterClose
    return Parsed(title: title, description: description, tags: tags, body: String(text[bodyStart...]))
  }

  private static func parseScalar(_ raw: String, field: String) throws -> String {
    let trimmed = raw.trimmingCharacters(in: .whitespaces)
    guard !trimmed.isEmpty else { return "" }
    if trimmed.hasPrefix("\"") {
      guard let decoded = try? JSONDecoder().decode(String.self, from: Data(trimmed.utf8)) else {
        throw ClientError.server("\(field): Invalid double-quoted string in YAML header.")
      }
      return decoded
    }
    if trimmed.hasPrefix("'") {
      guard trimmed.count >= 2, trimmed.hasSuffix("'") else {
        throw ClientError.server("\(field): Invalid single-quoted string in YAML header.")
      }
      let inner = trimmed.dropFirst().dropLast()
      var out = ""
      var idx = inner.startIndex
      while idx < inner.endIndex {
        let ch = inner[idx]
        if ch == "'" {
          let next = inner.index(after: idx)
          if next < inner.endIndex, inner[next] == "'" {
            out.append("'")
            idx = inner.index(after: next)
            continue
          }
          throw ClientError.server("\(field): Unescaped single quote in YAML header.")
        }
        out.append(ch)
        idx = inner.index(after: idx)
      }
      return out
    }
    if let first = trimmed.first, "&*!".contains(first) {
      throw ClientError.server("\(field): YAML anchors, aliases and explicit tags are not supported.")
    }
    return trimmed
  }

  private static func parseFlowList(_ raw: String) throws -> [String] {
    let trimmed = raw.trimmingCharacters(in: .whitespaces)
    if let first = trimmed.first, "&*!".contains(first) {
      throw ClientError.server("tags: YAML anchors, aliases and explicit tags are not supported.")
    }
    guard trimmed.hasPrefix("["), trimmed.hasSuffix("]") else {
      throw ClientError.server("tags: Use a list of strings.")
    }
    let inner = String(trimmed.dropFirst().dropLast())
    if inner.trimmingCharacters(in: .whitespaces).isEmpty { return [] }
    var items: [String] = []
    var current = ""
    var quote: Character?
    var escaped = false
    for ch in inner {
      if let q = quote {
        current.append(ch)
        if q == "\"" {
          if escaped {
            escaped = false
          } else if ch == "\\" {
            escaped = true
          } else if ch == "\"" {
            quote = nil
          }
        } else if ch == "'" {
          quote = nil
        }
        continue
      }
      if ch == "\"" || ch == "'" {
        quote = ch
        current.append(ch)
      } else if ch == "," {
        items.append(try parseScalar(current, field: "tags"))
        current = ""
      } else {
        current.append(ch)
      }
    }
    if quote != nil {
      throw ClientError.server("tags: Unclosed quote in tag list.")
    }
    items.append(try parseScalar(current, field: "tags"))
    return items
  }

  private static func checkTextField(_ value: String, field: String, max: Int) throws {
    let hasControl = value.unicodeScalars.contains {
      $0.properties.generalCategory == .control || $0.properties.generalCategory == .format
    }
    if hasControl || value.count > max {
      throw ClientError.server("\(field): Use one line of at most \(max) characters.")
    }
  }

  private static func collapseWhitespace(_ value: String) -> String {
    value.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
      .trimmingCharacters(in: .whitespaces)
  }
}

enum KnowledgeTags {
  /// The key two tags compare by (protocol knowledge-source.ts tagKey).
  static func key(_ tag: String) -> String {
    tag.precomposedStringWithCompatibilityMapping.lowercased()
      .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
      .trimmingCharacters(in: .whitespaces)
  }

  /// Adds a tag with web's rules: 1–40 characters, no control characters, at most 20, no duplicates.
  static func adding(_ entry: String, to tags: [String]) throws -> [String] {
    let label = entry.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
      .trimmingCharacters(in: .whitespaces)
    if label.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }) {
      throw ClientError.server("Tags cannot contain control characters.")
    }
    let k = key(label)
    guard !k.isEmpty, k.count <= 40 else { throw ClientError.server("Each tag must have 1–40 characters.") }
    if tags.contains(where: { key($0) == k }) { return tags }
    guard tags.count < 20 else { throw ClientError.server("Use at most 20 tags.") }
    return tags + [label]
  }
}

/// Lets other areas open a page in Knowledge, and keeps unsaved page drafts while the area is closed.
@MainActor @Observable
final class KnowledgeRoute {
  static let shared = KnowledgeRoute()
  var pageID: String?
  var anchor: String?
  var drafts: [String: KnowledgeDraft] = [:]

  /// Shows a page in the Knowledge area.
  func open(_ id: String, anchor: String? = nil, in model: Workspace) {
    pageID = id
    self.anchor = anchor
    model.panel = "knowledge"
  }
}
