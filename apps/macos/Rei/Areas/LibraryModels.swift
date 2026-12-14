import AppKit
import Foundation
import Observation

// Library response shapes (packages/protocol/src/library.ts). Numbers stay Double: Value keeps every number as one.

struct LibraryVersion: Decodable, Hashable, Identifiable {
  let fileId, versionId: String
  let attachmentId: String?
  let number: Double
  let name, mediaType: String
  let size, createdAt: Double
  let creator: String
  var id: String { versionId }
  var contentPath: String { "files/\(fileId.segment)/versions/\(versionId.segment)/content" }
}

struct LibraryFile: Decodable, Hashable, Identifiable {
  let id, name, origin, creator: String
  let createdAt, updatedAt: Double
  let folderId: String?
  let favorite: Bool
  let trashedAt: Double?
  let current: LibraryVersion

  var kind: LibraryPreviewKind { LibraryPreviewKind(name: name, mediaType: current.mediaType) }
  var originLabel: String { origin == "upload" ? "Uploaded" : "Agent-created" }
  var meta: String {
    "\(Format.bytes(current.size)) · v\(Int(current.number)) · \(origin == "upload" ? "Uploaded" : creator)"
  }
  /// The value the composer keeps for an attached Library file.
  var attachment: Value {
    [
      "fileId": .string(current.fileId), "versionId": .string(current.versionId), "name": .string(name),
      "mediaType": .string(current.mediaType), "size": .number(current.size),
      "id": .string(current.attachmentId ?? current.versionId),
    ]
  }
}

struct LibraryFolder: Decodable, Hashable, Identifiable {
  let id, name: String
  let parentId: String?
}

struct LibraryList: Decodable {
  var files: [LibraryFile]
  var folders: [LibraryFolder]
  var nextCursor: String?
}

struct LibraryDetail: Decodable {
  struct ChatRef: Decodable, Hashable, Identifiable {
    let id, title: String
  }
  let folder: LibraryFolder?
  let file: LibraryFile
  let versions: [LibraryVersion]
  let chats: [ChatRef]
}

struct LibraryPageRef: Decodable, Hashable, Identifiable {
  let id, title: String
  let path: String?
}

/// The preview kind web uses for a file (protocol file-preview.ts): extension first, then media type.
enum LibraryPreviewKind: String, CaseIterable {
  case text, markdown, html, csv, tsv, image, pdf, audio, video, office, unsupported

  init(name: String, mediaType: String) {
    let ext = (name as NSString).pathExtension.lowercased()
    if let known = Self.extensions[ext] {
      self = known
      return
    }
    let type = mediaType.lowercased().split(separator: ";").first.map { $0.trimmingCharacters(in: .whitespaces) } ?? ""
    switch type {
    case "text/markdown": self = .markdown
    case "text/html": self = .html
    case "text/csv": self = .csv
    case "text/tab-separated-values": self = .tsv
    case "application/pdf": self = .pdf
    default:
      if type.hasPrefix("image/") {
        self = .image
      } else if type.hasPrefix("audio/") {
        self = .audio
      } else if type.hasPrefix("video/") {
        self = .video
      } else if type.contains("officedocument") || type.contains("opendocument") || type.contains("msword")
        || type.contains("ms-excel") || type.contains("ms-powerpoint") || type.contains("rtf")
      {
        self = .office
      } else if type.hasPrefix("text/") {
        self = .text
      } else {
        self = .unsupported
      }
    }
  }

  private static let extensions: [String: LibraryPreviewKind] = {
    var map: [String: LibraryPreviewKind] = [:]
    func add(_ names: String, _ kind: LibraryPreviewKind) { for name in names.split(separator: " ") { map[String(name)] = kind } }
    add(
      "txt log ini cfg conf env sh bash zsh py js jsx ts tsx css scss sql c h cpp hpp java go rs rb php swift toml yaml yml json jsonl xml tex diff patch eml",
      .text)
    add("md markdown mdx", .markdown)
    add("html htm", .html)
    add("csv", .csv)
    add("tsv", .tsv)
    add("png jpg jpeg gif webp avif bmp ico svg", .image)
    add("pdf", .pdf)
    add("mp3 wav ogg m4a aac flac", .audio)
    add("mp4 webm mov ogv", .video)
    add("doc docx dot dotx xls xlsx xlt xltx xlsm xltm xlsb ppt pptx pps ppsx pot potx odt ods odp rtf", .office)
    return map
  }()

  /// Filter choices, in web's order.
  static let filters: [LibraryPreviewKind] = [.image, .office, .pdf, .html, .markdown, .text, .csv, .audio, .video]

  var label: String {
    switch self {
    case .pdf: "PDF"
    case .html: "HTML"
    case .csv: "CSV"
    case .tsv: "TSV"
    case .office: "Office documents"
    case .image: "Images"
    case .audio: "Audio"
    case .video: "Video"
    case .markdown: "Markdown"
    case .text: "Text"
    case .unsupported: "Other"
    }
  }

  func symbol(for name: String) -> String {
    let ext = (name as NSString).pathExtension.lowercased()
    if ["xls", "xlsx", "xlsm", "xlsb", "xlt", "xltx", "ods", "csv", "tsv"].contains(ext) { return "tablecells" }
    if ["ppt", "pptx", "pps", "ppsx", "odp"].contains(ext) { return "rectangle.on.rectangle" }
    switch self {
    case .image: return "photo"
    case .pdf: return "doc.richtext"
    case .audio: return "waveform"
    case .video: return "film"
    case .html, .text: return "chevron.left.forwardslash.chevron.right"
    case .markdown: return "doc.text"
    default: return "doc"
    }
  }
}

/// Cross-area navigation: another area asks Library to open a file, or Knowledge to open a page. Drafts of Knowledge
/// pages live here too, so leaving the area does not lose unsaved edits.
@MainActor @Observable
final class LibraryRoute {
  static let shared = LibraryRoute()
  var fileID: String?
}

/// Small image thumbnails, loaded once per version with the account's token.
@MainActor
enum LibraryThumbnails {
  private static var cache: [String: NSImage] = [:]
  private static var failed: Set<String> = []

  static func image(for version: LibraryVersion, model: Workspace) async -> NSImage? {
    let key = version.versionId
    if let image = cache[key] { return image }
    if failed.contains(key) { return nil }
    let directory = FileManager.default.temporaryDirectory.appending(path: "rei-thumbs-" + UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    do {
      try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
      let url = directory.appending(component: "thumb")
      try await model.api.download(version.contentPath, to: url, query: ["thumbnail": "1"])
      guard let image = NSImage(contentsOf: url) else {
        failed.insert(key)
        return nil
      }
      if cache.count > 300 { cache.removeAll() }
      cache[key] = image
      return image
    } catch {
      if !Task.isCancelled { failed.insert(key) }
      return nil
    }
  }
}

extension Workspace {
  /// Starts a chat with an agent and puts Library files in its composer, ready to send (web's "Use in chat").
  func libraryUseInChat(_ files: [LibraryFile], agentID: String) async {
    do {
      let chat = try await api.create(agent: agentID)
      chats.removeAll { $0.id == chat.id }
      chats.insert(chat, at: 0)
      self.files[chat.id] = files.map(\.attachment)
      self.agentID = agentID
      openChat(chat.id)
    } catch { report(error) }
  }

  /// Starts a chat and sends a first message, optionally mentioning a Knowledge page (web's "Ask about this page").
  func libraryStartChat(agentID: String, text: String, mentions: [Value] = []) async throws {
    let chat = try await api.create(agent: agentID)
    chats.removeAll { $0.id == chat.id }
    chats.insert(chat, at: 0)
    var payload: Value = ["text": .string(text), "requestId": .string(UUID().uuidString)]
    if !mentions.isEmpty { payload["mentions"] = .array(mentions) }
    try await api.call("sessions/\(chat.id.segment)/messages", method: "POST", body: payload)
    self.agentID = agentID
    openChat(chat.id)
  }
}
