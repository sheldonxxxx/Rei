import Foundation

struct Agent: Decodable, Identifiable {
  let id, name, homeSessionId: String
  // Optional so older servers and partial events still decode.
  /// `bot:<id>`, a `data:image/...;base64,` picture, or an emoji or short text badge.
  let avatar: String?
  let description: String?
  /// The agent's model; always set by the server (optional only so partial events still decode).
  let model: String?
  /// The model of the agent's home chat; null means the same as `model`.
  let homeModel: String?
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

  private enum RawKeys: String, CodingKey { case browser, workspace, forkedFrom }

  /// Read with the generated contract model (`APIModels.Session`), so a field the contract requires must be there; the
  /// browser, workspace and fork point stay as raw values for the views that read them.
  init(from decoder: Decoder) throws {
    let session = try APIModels.Session(from: decoder)
    let raw = try decoder.container(keyedBy: RawKeys.self)
    id = session.id
    agentId = session.agentId
    title = session.title
    preview = session.preview
    origin = session.origin
    status = session.status
    updatedAt = session.updatedAt
    pinned = session.pinned
    hideInList = session.hideInList
    pendingApprovals = session.pendingApprovals
    unread = session.unread
    profile = session.profile
    browser = try raw.decodeIfPresent(Value.self, forKey: .browser)
    workspace = try raw.decodeIfPresent(Value.self, forKey: .workspace)
    parentSessionId = session.parentSessionId
    triggerId = session.triggerId
    forkedFrom = try raw.decodeIfPresent(Value.self, forKey: .forkedFrom)
    createdAt = session.createdAt
  }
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

  /// Read with the generated contract model (`APIModels.Approval`), so a field the contract requires must be there.
  init(from decoder: Decoder) throws {
    let approval = try APIModels.Approval(from: decoder)
    id = approval.id
    status = approval.status
    summary = approval.summary
    tool = approval.tool
    argsPreview = approval.argsPreview
    destination = approval.destination
    operation = approval.operation
    sessionId = approval.sessionId
    agentId = approval.agentId
    groupId = approval.groupId
    preview = approval.preview
    taint = approval.taint
    lengths = approval.lengths
    number = Double(approval.number)
    sessionTitle = approval.sessionTitle
    connector = approval.connector
    actionClass = approval.actionClass
    parentCallId = approval.parentCallId
    cancelReason = approval.cancelReason
    execution = approval.execution
    grantLength = approval.grantLength
    resumesTool = approval.resumesTool
    grantExpiresAt = approval.grantExpiresAt
    createdAt = approval.createdAt
    expiresAt = approval.expiresAt
    decidedAt = approval.decidedAt
  }
}

struct LocationPointData: Codable, Equatable {
  let latitude: Double
  let longitude: Double
  let accuracyMeters: Double
  let capturedAt: Int64
  let precision: String  // "coarse" or "fine"

  func roundCoarse() -> LocationPointData {
    let lat = (latitude * 100).rounded() / 100
    let lon = (longitude * 100).rounded() / 100
    return LocationPointData(
      latitude: lat,
      longitude: lon,
      accuracyMeters: max(1000, accuracyMeters),
      capturedAt: capturedAt,
      precision: "coarse"
    )
  }

  func formatSummary() -> String {
    let acc: String
    if accuracyMeters >= 1000 {
      let km = ((accuracyMeters / 100).rounded()) / 10
      acc = "~\(km) km"
    } else {
      acc = "~\(Int(accuracyMeters.rounded()))m"
    }
    return precision == "coarse" ? "Approx. location · \(acc)" : "Location · \(acc)"
  }

  func formatCoords() -> String {
    let format = precision == "coarse" ? "%.2f, %.2f (±%.0fm)" : "%.5f, %.5f (±%.0fm)"
    return String(format: format, latitude, longitude, accuracyMeters)
  }

  func toValue() -> Value {
    [
      "latitude": .number(latitude),
      "longitude": .number(longitude),
      "accuracyMeters": .number(accuracyMeters),
      "capturedAt": .number(Double(capturedAt)),
      "precision": .string(precision),
    ]
  }

  static func from(_ value: Value?) -> LocationPointData? {
    guard let value,
      case .number(let lat) = value["latitude"],
      case .number(let lon) = value["longitude"],
      case .number(let acc) = value["accuracyMeters"]
    else { return nil }
    let capturedAt: Int64
    if case .number(let ts) = value["capturedAt"] {
      capturedAt = Int64(ts)
    } else {
      capturedAt = 0
    }
    let precision = value["precision"].text.isEmpty ? "fine" : value["precision"].text
    return LocationPointData(
      latitude: lat,
      longitude: lon,
      accuracyMeters: max(0, acc),
      capturedAt: capturedAt,
      precision: precision
    )
  }
}

struct LocationRequestItem: Decodable, Identifiable, Equatable {
  let id, sessionId, purpose, precision, status: String
  let autoFulfill: Bool
  let createdAt: Double?
}

struct MessageReference: Decodable, Equatable {
  let messageId, role, preview: String

  func authorLabel(agentName: String?) -> String {
    if role == "user" { return "You" }
    let trimmed = agentName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    return trimmed.isEmpty ? "Assistant" : trimmed
  }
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
    /// When the agent began writing it (text parts).
    let at: Double?
  }
  let createdAt: Double?
  let editable: Bool?
  var forkable: Bool?
  let versions, takeover: Value?
  struct Failure: Decodable {
    let message: String?
    let code: String?
  }
  let role: String
  var id, text, status: String
  let `internal`: Bool?
  var attachments: [Attachment]?
  let approval: Approval?
  var parts: [Part]?
  var error: Failure?
  // Chat workstream: optional fields for the transcript. Structured extras stay `Value` so decoding stays tolerant.
  let sessionId, requestId: String?
  var runId: String?
  var finishedAt: Double?
  let steer: Bool?
  var thinking: [String]?
  let mentions, selectedSkills: [Value]?
  let replyTo: MessageReference?
  let location: Value?
  let from, report, trigger, memory, surfaceAction: Value?
  /// On a piece of a reply cut at its approval cards: the reply's own id, which Branch and Fork act on.
  var replyID: String?
  var visible: Bool { self.internal != true }

  /// Whether this message can be selected as a single whole-message reply target.
  var canReference: Bool {
    guard visible else { return false }
    if role == "user" {
      return (from == nil || from == .null) && status != "pending" && status != "aborted"
    }
    if role == "assistant" {
      guard status == "complete" || status == "aborted" else { return false }
      return !referenceText.isEmpty || !(attachments?.isEmpty ?? true)
    }
    return false
  }

  /// Whether this queued user message can be promoted to steer the running reply.
  func canSteer(sessionOrigin: String?) -> Bool {
    role == "user"
      && status == "pending"
      && steer != true
      && (from == nil || from == .null)
      && sessionOrigin != "spawned"
      && sessionOrigin != "trigger"
  }

  private var referenceText: String {
    if let parts, !parts.isEmpty {
      return parts.compactMap { part in
        if part.type == "text" {
          let value = (part.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
          return value.isEmpty ? nil : value
        }
        let fallback = part.surface?["fallback"].text.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return fallback.isEmpty ? nil : fallback
      }.joined(separator: "\n\n")
    }
    return text.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  func makeReference() -> MessageReference {
    var preview = referenceText
      .replacingOccurrences(of: #"\[([^\]]+)\]\([^)]*\)"#, with: "$1", options: .regularExpression)
      .replacingOccurrences(of: #"(?m)^\s*#{1,6}\s+"#, with: "", options: .regularExpression)
      .replacingOccurrences(of: #"[*`]+"#, with: "", options: .regularExpression)
      .replacingOccurrences(of: #"(?<!\w)_+|_+(?!\w)"#, with: "", options: .regularExpression)
      .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
      .trimmingCharacters(in: .whitespacesAndNewlines)
    if preview.isEmpty, let files = attachments, !files.isEmpty {
      preview = files.count == 1 ? files[0].name : "\(files[0].name) (+\(files.count - 1))"
    }
    if preview.count > 200 {
      preview = String(preview.prefix(199)).trimmingCharacters(in: .whitespacesAndNewlines) + "…"
    }
    return MessageReference(messageId: replyID ?? id, role: role == "assistant" ? "assistant" : "user", preview: preview)
  }

  private enum RawKeys: String, CodingKey {
    case approval, parts, versions, takeover, mentions, selectedSkills, location, from, report, trigger, memory,
      surfaceAction
  }

  /// Read with the generated contract model (`APIModels.Message`), so a field the contract requires must be there and
  /// every nested shape is checked. The parts and the extras the views read as raw values stay `Value`s.
  init(from decoder: Decoder) throws {
    let message = try APIModels.Message(from: decoder)
    let raw = try decoder.container(keyedBy: RawKeys.self)
    id = message.id
    role = message.role
    text = message.text
    status = message.status
    createdAt = message.createdAt
    editable = message.editable
    forkable = message.forkable
    `internal` = message.internal
    attachments = message.attachments?.map {
      Attachment(
        id: $0.id, name: $0.name, versionId: $0.versionId, fileId: $0.fileId, unavailable: $0.unavailable,
        mediaType: $0.mediaType, size: Double($0.size))
    }
    approval = try message.approval.map { _ in try raw.decode(Approval.self, forKey: .approval) }
    error = message.error.map { Failure(message: $0.message, code: $0.code) }
    sessionId = message.sessionId
    requestId = message.requestId
    runId = message.runId
    finishedAt = message.finishedAt
    steer = message.steer
    thinking = message.thinking
    parts = try raw.decodeIfPresent([Part].self, forKey: .parts)
    versions = try raw.decodeIfPresent(Value.self, forKey: .versions)
    takeover = try raw.decodeIfPresent(Value.self, forKey: .takeover)
    mentions = try raw.decodeIfPresent([Value].self, forKey: .mentions)
    selectedSkills = try raw.decodeIfPresent([Value].self, forKey: .selectedSkills)
    replyTo = message.replyTo.map {
      MessageReference(messageId: $0.messageId, role: $0.role, preview: $0.preview)
    }
    location = try raw.decodeIfPresent(Value.self, forKey: .location)
    from = try raw.decodeIfPresent(Value.self, forKey: .from)
    report = try raw.decodeIfPresent(Value.self, forKey: .report)
    trigger = try raw.decodeIfPresent(Value.self, forKey: .trigger)
    memory = try raw.decodeIfPresent(Value.self, forKey: .memory)
    surfaceAction = try raw.decodeIfPresent(Value.self, forKey: .surfaceAction)
  }

  /// The first part written after the card was asked for. A part that does not say when it was written counts as after.
  private func partAfter(_ card: Message) -> Int {
    let asked = card.approval?.createdAt ?? card.createdAt ?? 0
    let parts = parts ?? []
    return parts.firstIndex { $0.surface == nil && ($0.at.map { $0 > asked } ?? true) } ?? parts.count
  }

  /// The cards still waiting for an answer. Requests decided together wait until every one is answered.
  private static func waitingCards(_ messages: [Message]) -> [Message] {
    let groups = Set(messages.compactMap { $0.approval?.status == "pending" ? $0.approval?.groupId : nil })
    return messages.filter { $0.approval?.status == "pending" || $0.approval?.groupId.map(groups.contains) == true }
  }

  /// The messages as they are, with the cards waiting for an answer last.
  static func waitingCardsLast(_ messages: [Message]) -> [Message] {
    let waiting = waitingCards(messages)
    let ids = Set(waiting.map(\.id))
    return messages.filter { !ids.contains($0.id) } + waiting
  }

  /// A card waiting for your answer is always the last thing in the chat, so you can't miss it. A decided card sits where it was asked for, as on web: under the updates written
  /// before it and above what followed. The server files the cards after the run's last item, so each run's reply is cut
  /// at its decided cards. The first piece keeps the reply's id; only the last one carries how the reply
  /// ended, its files and its actions. A decided card whose run has no reply in view stays where it is.
  static func placingApprovalCards(_ messages: [Message]) -> [Message] {
    var replyAt: [String: Int] = [:]
    for (i, m) in messages.enumerated() where m.role == "assistant" { if let run = m.runId { replyAt[run] = i } }
    let waiting = waitingCards(messages)
    var byRun: [String: [Message]] = [:]
    var placed = Set(waiting.map(\.id))
    for m in messages where m.role == "approval" && !placed.contains(m.id) {
      guard let run = m.runId, replyAt[run] != nil else { continue }
      placed.insert(m.id)
      byRun[run, default: []].append(m)
    }
    guard !placed.isEmpty else { return messages }
    var out: [Message] = []
    for (i, m) in messages.enumerated() where !placed.contains(m.id) {
      guard m.role == "assistant", let run = m.runId, replyAt[run] == i, let cards = byRun[run] else {
        out.append(m)
        continue
      }
      var start = 0
      func piece() -> Message {
        var piece = m
        piece.id = start == 0 ? m.id : "\(m.id)~\(start)"
        piece.replyID = m.id
        if start > 0 { piece.thinking = nil }
        return piece
      }
      for card in cards {
        let end = m.partAfter(card)
        if end > start {
          var head = piece()
          head.parts = Array((m.parts ?? [])[start..<end])
          head.text = ""
          head.status = "complete"
          head.runId = nil
          head.forkable = nil
          head.finishedAt = nil
          head.attachments = nil
          head.error = nil
          out.append(head)
          start = end
        }
        out.append(card)
      }
      var tail = piece()
      if start > 0 {
        let left = Array((m.parts ?? [])[start...])
        tail.parts = left.isEmpty ? nil : left
        if left.isEmpty { tail.text = "" }
      }
      out.append(tail)
    }
    return out + waiting
  }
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
