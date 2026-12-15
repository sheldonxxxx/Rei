import Foundation

struct Agent: Decodable, Identifiable {
  let id, name, homeSessionId: String
  // Optional so older servers and partial events still decode.
  /// `bot:<id>`, a `data:image/...;base64,` picture, or an emoji or short text badge.
  let avatar: String?
  let description: String?
  /// Null: the server's default model.
  let model: String?
  let thinkingLevel: String?
  let networkMode: String?
  let defaultProfile: String?
  /// Null or missing allows all; an empty list allows none.
  let allowedConnectorIds, allowedKnowledgePageIds, allowedSpaceIds: [String]?
  let canCreateTriggersForOtherAgents: Bool?
  let capabilities: Value?
}

struct Directory: Decodable {
  struct Companion: Decodable { let agentId: String }
  let agents: [Agent]
  let companion: Companion
  let defaultAgentId: String?
}

struct Chat: Decodable, Identifiable {
  let id, agentId, title, preview, origin, status: String
  let updatedAt: Double?
  let pinned, hideInList: Bool?
  let pendingApprovals, unread: Int?
  let profile: String?
  let browser: Value?
  let workspace: Value?
  let parentSessionId, triggerId: String?
  let forkedFrom: Value?
  let createdAt: Double?
  var name: String { origin == "home" ? "Home" : title.isEmpty ? "New chat" : title }
}

struct Approval: Decodable, Identifiable {
  let id, status, summary, tool, argsPreview: String
  let destination, operation, sessionId, agentId, groupId: String?
  let preview: Value?
  let taint, lengths: [String]
  // Chat workstream: optional fields the approval cards read. Missing values keep older servers decoding.
  let number: Double?
  let sessionTitle, connector, actionClass, parentCallId, cancelReason, execution, grantLength: String?
  let resumesTool: Bool?
  let grantExpiresAt, createdAt, expiresAt, decidedAt: Double?
}

struct Message: Decodable, Identifiable {
  struct Attachment: Decodable, Identifiable {
    let id, name: String
    let versionId, fileId, unavailable: String?
    let mediaType: String?
    let size: Double?
  }
  struct Part: Decodable {
    let type: String
    let text: String?
    let surface: Value?
  }
  let createdAt: Double?
  let editable, forkable: Bool?
  let versions, takeover: Value?
  struct Failure: Decodable {
    let message: String?
    let code: String?
  }
  let id, role, text, status: String
  let `internal`: Bool?
  let attachments: [Attachment]?
  let approval: Approval?
  let parts: [Part]?
  let error: Failure?
  // Chat workstream: optional fields for the transcript. Structured extras stay `Value` so decoding stays tolerant.
  let sessionId, runId, requestId: String?
  let finishedAt: Double?
  let steer: Bool?
  let thinking: [String]?
  let mentions, selectedSkills: [Value]?
  let from, report, trigger, memory, surfaceAction: Value?
  var visible: Bool { self.internal != true }
}

struct Page: Decodable {
  let items: [Message]
  let before: String?
}

struct Conversation: Decodable {
  struct Run: Decodable {
    let status: String
    let id: String?
  }
  struct Live: Decodable {
    let runId: String?
    let tools: [Value]?
    let runFailure: Value?
  }
  var session: Chat
  var items: [Message]
  var runs: [Run]
  var live: Live
  var before: String?
  /// Chat workstream: the session and live state as sent, for fields the typed models leave out (fork source, taint,
  /// compaction, retries). Filled by `StreamState`.
  var sessionInfo: Value = .null
  var liveInfo: Value = .null
  private enum CodingKeys: String, CodingKey { case session, items, runs, live, before }
  var busy: Bool {
    live.runId != nil || runs.contains { ["running", "queued"].contains($0.status) }
      || (runs.isEmpty && session.status == "running")
  }
}

struct Frame: Decodable {
  let epoch: String?
  let rev: Int?
  let view: Conversation?
  let upsert: [Message]?
  let remove, order: [String]?
  let session: Chat?
  let runs: [Conversation.Run]?
  let live: Conversation.Live?
  let before: String?
}

struct StreamState {
  private var epoch: String?
  private var revision: Int?
  private var current: Conversation?

  mutating func apply(_ data: Data, event: String) throws -> Conversation {
    if event == "session.removed" { throw ClientError.removed }
    let frame = try JSONDecoder().decode(Frame.self, from: data)
    let raw = (try? JSONDecoder().decode(Value.self, from: data)) ?? .null
    guard let epoch = frame.epoch, let rev = frame.rev, rev >= 0 else { throw ClientError.resync }
    var next: Conversation
    if event == "snapshot", let view = frame.view {
      next = view
      next.sessionInfo = raw["view"]["session"]
      next.liveInfo = raw["view"]["live"]
    } else {
      guard event == "patch", self.epoch == epoch, revision == rev - 1,
        let previous = current
      else { throw ClientError.resync }
      next = previous
      if let session = frame.session {
        next.session = session
        next.sessionInfo = raw["session"]
      }
      if let live = frame.live {
        next.live = live
        next.liveInfo = raw["live"]
      }
      if let runs = frame.runs { next.runs = runs }
      // A missing cursor preserves the old value. An explicit null ends history.
      if let fields = try JSONSerialization.jsonObject(with: data) as? [String: Any],
        fields["before"] != nil
      {
        next.before = frame.before
      }
      let removed = Set(frame.remove ?? [])
      var ids = previous.items.map(\.id).filter { !removed.contains($0) }
      var byID = Dictionary(uniqueKeysWithValues: previous.items.map { ($0.id, $0) })
      for id in removed { byID[id] = nil }
      for item in frame.upsert ?? [] {
        if byID[item.id] == nil { ids.append(item.id) }
        byID[item.id] = item
      }
      let order = frame.order ?? ids
      guard Set(order) == Set(byID.keys) else { throw ClientError.resync }
      next.items = order.compactMap { byID[$0] }
    }
    guard Set(next.items.map(\.id)).count == next.items.count else { throw ClientError.resync }
    self.epoch = epoch
    revision = rev
    current = next
    return next
  }
}

struct SignInReturn {
  static func payload(start: URL, address: String, connector: Bool) throws -> Value {
    let trimmed = address.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let back = URLComponents(string: trimmed), let host = back.host,
      back.scheme == "https" || (back.scheme == "http" && ["127.0.0.1", "localhost", "[::1]"].contains(host)),
      back.user == nil, back.password == nil, let items = back.queryItems,
      let initial = URLComponents(url: start, resolvingAgainstBaseURL: false)?.queryItems,
      let state = initial.first(where: { $0.name == "state" })?.value, !state.isEmpty,
      items.filter({ $0.name == "state" }).map(\.value) == [state],
      items.filter({ $0.name == "code" }).count == 1,
      let code = items.first(where: { $0.name == "code" })?.value, !code.isEmpty
    else { throw ClientError.server("Paste the full return address from this sign-in attempt.") }
    if !connector { return ["url": .string(trimmed)] }
    var payload: Value = ["state": .string(state), "code": .string(code)]
    if let issuer = items.first(where: { $0.name == "iss" })?.value { payload["iss"] = .string(issuer) }
    return payload
  }
}
