import CoreGraphics
import Foundation

/// A file uploaded for the next message from Buddy's card.
struct BuddyAttachment: Identifiable, Equatable {
  let id: String
  let name: String
  let fileId: Value
  let versionId: Value
}

/// A message written in Buddy's card: on its way, or one that did not get through.
struct BuddyMessage: Identifiable, Equatable {
  let sessionID: String
  let text: String
  let files: [BuddyAttachment]
  let replyTo: MessageReference?
  /// The server runs a message once however often it arrives with the same id.
  let requestID: String
  var error = ""

  var id: String { requestID }

  var body: Value {
    var body: Value = ["text": .string(text), "requestId": .string(requestID)]
    if !files.isEmpty {
      body["files"] = .array(files.map { ["fileId": $0.fileId, "versionId": $0.versionId] })
    }
    if let replyTo { body["replyTo"] = .string(replyTo.messageId) }
    return body
  }
}

/// Messages that did not get through. They wait apart from the message box, so what was typed since stays there.
struct BuddyOutbox: Equatable {
  private(set) var unsent: [BuddyMessage] = []
  private var edited: BuddyMessage?

  func unsent(in sessionID: String?) -> [BuddyMessage] { unsent.filter { $0.sessionID == sessionID } }

  /// The message to send. One put back in the box and sent unchanged keeps its id, in case the server had it already.
  mutating func compose(
    _ text: String, files: [BuddyAttachment], replyTo: MessageReference?, in sessionID: String
  ) -> BuddyMessage {
    let same = edited.map {
      $0.sessionID == sessionID && $0.text == text && $0.files == files && $0.replyTo == replyTo
    }
    let requestID = same == true ? edited!.requestID : UUID().uuidString
    edited = nil
    return BuddyMessage(sessionID: sessionID, text: text, files: files, replyTo: replyTo, requestID: requestID)
  }

  mutating func failed(_ message: BuddyMessage, error: String) {
    var message = message
    message.error = error
    unsent.removeAll { $0.id == message.id }
    unsent.append(message)
  }

  /// Takes a message out to try it again as it is.
  mutating func take(_ id: String) -> BuddyMessage? {
    guard let index = unsent.firstIndex(where: { $0.id == id }) else { return nil }
    return unsent.remove(at: index)
  }

  /// Takes a message out to change it: it goes in front of what the box holds now.
  mutating func edit(
    _ id: String, draft: inout String, files: inout [BuddyAttachment], replyTo: inout MessageReference?
  ) {
    guard let message = take(id) else { return }
    edited = message
    draft = [message.text, draft].filter { !$0.isEmpty }.joined(separator: "\n")
    files = message.files + files
    replyTo = replyTo ?? message.replyTo
  }
}

/// Which reply Buddy's bubble should show: each one once, as soon as it has words, and none of those that were there
/// when the chat opened.
struct BuddyPeek: Equatable {
  private var seen: String?
  private var opened = false

  /// Whether the newest reply is one to show now. `visible` is true while the card shows the chat itself.
  mutating func shows(_ id: String?, hasText: Bool, visible: Bool) -> Bool {
    defer { opened = true }
    guard let id, hasText, id != seen else { return false }
    seen = id
    return opened && !visible
  }
}

/// A browser takeover an agent asked for, with the chat it belongs to.
struct BuddyTakeover: Identifiable, Equatable {
  let sessionID: String
  let title: String
  let request: Value

  var id: String { request["id"].text.isEmpty ? sessionID : request["id"].text }

  init?(sessionID chat: String, title: String, browser: Value?) {
    guard var request = browser?["takeover"], request["status"] == "pending", request["requestedBy"] == "agent" else {
      return nil
    }
    if request["sessionId"].text.isEmpty { request["sessionId"] = .string(chat) }
    sessionID = request["sessionId"].text
    self.title = title
    self.request = request
  }
}

/// How large Buddy's card may be.
enum BuddyCardSize {
  /// The header, the message box and the rows that can show around it.
  static let fixedRows: CGFloat = 270

  static func width(expanded: Bool) -> CGFloat { expanded ? 560 : 368 }

  /// The most height the waiting requests and the conversation may take, so the card fits on the screen.
  static func limits(screenHeight: CGFloat, expanded: Bool, waiting: Bool) -> (
    requests: CGFloat, conversation: CGFloat
  ) {
    let room = max(200, screenHeight - 16 - fixedRows)
    guard waiting else { return (0, min(expanded ? 340 : 220, room)) }
    let conversation = min(expanded ? 340 : 120, room * (expanded ? 0.5 : 0.35))
    return (min(280, room - conversation), conversation)
  }
}

/// The pictures Buddy takes, or gets by drop or paste, while they wait to be uploaded. They show other apps' windows,
/// so none stays on disk after that.
enum BuddyFiles {
  static let folder = FileManager.default.temporaryDirectory.appending(path: "rei-buddy", directoryHint: .isDirectory)

  static func url(prefix: String, fileExtension: String = "png", in folder: URL = BuddyFiles.folder) throws -> URL {
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    let name = "\(prefix)-\(Int(Date().timeIntervalSince1970))-\(UUID().uuidString.prefix(6)).\(fileExtension)"
    return folder.appending(path: name)
  }

  /// Deletes a picture Buddy made. Any other file is the user's own and stays.
  static func discard(_ url: URL, in folder: URL = BuddyFiles.folder) {
    guard url.deletingLastPathComponent().standardizedFileURL.path == folder.standardizedFileURL.path else { return }
    try? FileManager.default.removeItem(at: url)
  }

  /// Deletes what an earlier run left, also where older versions kept it.
  static func clear(_ folder: URL = BuddyFiles.folder) {
    let manager = FileManager.default
    try? manager.removeItem(at: folder)
    let parent = folder.deletingLastPathComponent()
    let prefixes = ["rei-window-", "rei-region-", "rei-capture-", "rei-paste-", "rei-drop-"]
    for name in (try? manager.contentsOfDirectory(atPath: parent.path)) ?? []
    where name.hasSuffix(".png") && prefixes.contains(where: name.hasPrefix) {
      try? manager.removeItem(at: parent.appending(path: name))
    }
  }
}
