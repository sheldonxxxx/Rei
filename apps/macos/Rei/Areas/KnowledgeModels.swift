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

  func differs(from detail: KnowledgeDetail) -> Bool {
    source != nil || title != detail.page.title || description != detail.page.description || body != detail.body
      || tags != detail.page.metadata.tags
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
