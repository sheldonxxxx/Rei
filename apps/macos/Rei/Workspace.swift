import Foundation
import Observation

/// Counts the changes the server announces, by item, so an open view can tell when its own item changed.
struct ChangeLog: Equatable {
  /// Every change, of any item.
  private(set) var total = 0
  private var all = 0
  private var each: [String: Int] = [:]

  /// A change of one item, or of any of them when none is named.
  mutating func note(_ id: String = "") {
    total += 1
    if id.isEmpty { all += 1 } else { each[id, default: 0] += 1 }
  }

  /// Rises whenever the item may have changed.
  func version(of id: String) -> Int { all + each[id, default: 0] }
}

@MainActor @Observable
final class Workspace: Identifiable {
  let id = UUID()
  let api: API
  var agents: [Agent]
  var agentID: String
  var companionAgentID: String
  var chats: [Chat]
  var pendingApprovals: [Approval] = []
  var pendingTakeoverSessions: Set<String> = []
  var lastCompletion: (sessionId: String, agentId: String, failed: Bool, at: Date)?
  var selection: String? {
    didSet {
      if oldValue != selection {
        conversation = nil
        history = []
        cursor = nil
        historyError = nil
        connected = false
        streamError = nil
        generation = UUID()
      }
    }
  }
  var categories: Value = [:]
  var channel: String?
  var delivery: String?
  var pinnedSpaces: [Value] = []
  var targetMessage: String?
  var panel: String?
  var files: [String: [Value]] = [:]
  var skills: [String: [Value]] = [:]
  var mentions: [String: [Value]] = [:]
  var replyTo: [String: MessageReference] = [:]
  var attachedLocation: [String: LocationPointData] = [:]
  var locationRequests: [LocationRequestItem] = []
  var generation = UUID()
  var conversation: Conversation?
  var history: [Message] = []
  var cursor: String?
  var drafts: [String: String] = [:]
  var connected = false
  var streamError: String?
  var error: String?
  var expired = false
  var working = false
  var loadingHistory = false
  var historyError: String?
  private var retry: [String: (payload: Value, id: String)] = [:]
  private var refreshID = UUID()
  private var catalogVersion = 0
  private var runningSessions = Set<String>()
  private var heardEvent = false
  private(set) var spaceChanges = ChangeLog()
  private(set) var knowledgeChanges = ChangeLog()

  init(api: API, directory: Directory, chats: [Chat]) {
    self.api = api
    self.agents = directory.agents
    self.chats = chats
    let agent = directory.agents.first { $0.id == directory.companion.agentId } ?? directory.agents.first
    agentID = agent?.id ?? ""
    companionAgentID = directory.companion.agentId.isEmpty ? (agent?.id ?? "") : directory.companion.agentId
    selection = agent?.homeSessionId
  }

  var agent: Agent? { agents.first { $0.id == agentID } }
  var companionAgent: Agent? { agents.first { $0.id == companionAgentID } ?? agent ?? agents.first }
  var runningSessionCount: Int { runningSessions.count }
  var messages: [Message] {
    let recent = conversation?.items ?? []
    let ids = Set(recent.map(\.id))
    return history.filter { $0.visible && !ids.contains($0.id) } + recent.filter(\.visible)
  }

  func report(_ failure: Error) {
    if case ClientError.expired = failure {
      expired = true
    } else if !Task.isCancelled {
      error = failure.localizedDescription
    }
  }

  func refresh() async {
    let version = catalogVersion
    let key = UUID()
    refreshID = key
    do {
      let sessions = try await api.chats()
      guard refreshID == key, version == catalogVersion else { return }
      chats = sessions
    } catch { report(error) }
  }

  func openChat(_ id: String, message: String? = nil) {
    targetMessage = message
    if let chat = chats.first(where: { $0.id == id }) { agentID = chat.agentId }
    panel = nil
    selection = id
  }

  /// Copies a chat up to one of its replies into a new chat and opens it. The original stays as it is.
  func fork(_ id: String, at message: String) async throws {
    let result = try await api.call("sessions/\(id)/fork", method: "POST", body: ["messageId": .string(message)])
    await refresh()
    openChat(result["session"]["id"].text)
  }

  func create() async {
    guard !working, let agent else { return }
    working = true
    defer { working = false }
    do {
      let chat = try await api.create(agent: agent.id)
      refreshID = UUID()
      chats.removeAll { $0.id == chat.id }
      chats.insert(chat, at: 0)
      if agentID == agent.id { openChat(chat.id) }
    } catch { report(error) }
  }

  func watch() async {
    guard let id = selection else { return }
    let key = generation
    var delay = 1
    while !Task.isCancelled && generation == key {
      do {
        try await api.stream(id) { [weak self] view in
          await self?.receive(view, key: key)
        }
      } catch {
        guard !Task.isCancelled, generation == key else { return }
        if connected { delay = 1 }
        connected = false
        switch error {
        case ClientError.expired:
          expired = true
          return
        case ClientError.removed:
          selection = nil
          report(error)
          await refresh()
          return
        default: streamError = error.localizedDescription
        }
        try? await Task.sleep(for: .seconds(delay))
        delay = min(16, delay * 2)
      }
    }
  }

  private func receive(_ view: Conversation, key: UUID) {
    guard generation == key, selection == view.session.id else { return }
    let initial = conversation == nil
    if view.before == nil { history = [] }
    if history.isEmpty { cursor = view.before }
    conversation = view
    connected = true
    streamError = nil
    if let index = chats.firstIndex(where: { $0.id == view.session.id }) {
      chats[index] = view.session
    }
    if initial && messages.isEmpty && cursor != nil {
      Task { await older() }
    }
  }

  func older(beforeInsert: (() -> Void)? = nil) async {
    guard let id = selection, !loadingHistory else { return }
    let key = generation
    loadingHistory = true
    historyError = nil
    defer { loadingHistory = false }
    do {
      repeat {
        guard let before = cursor else { return }
        let page = try await api.older(id, before: before)
        guard generation == key, cursor == before else { return }
        beforeInsert?()
        let known = Set(history.map(\.id))
        history.insert(contentsOf: page.items.filter { !known.contains($0.id) }, at: 0)
        cursor = page.before == before ? nil : page.before
      } while messages.isEmpty
    } catch {
      if !Task.isCancelled && generation == key { historyError = error.localizedDescription }
      report(error)
    }
  }

  func canSend(_ id: String) -> Bool {
    !(drafts[id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !(files[id] ?? []).isEmpty
  }

  func send(mode: String? = nil) async {
    guard let id = selection, connected, !working, conversation?.busy == false || mode != nil,
      canSend(id)
    else { return }
    let text = drafts[id] ?? ""
    var payload: Value = ["text": .string(text)]
    if let mode { payload["whenBusy"] = .string(mode) }
    if let attached = files[id], !attached.isEmpty {
      payload["files"] = .array(attached.map { ["fileId": $0["fileId"], "versionId": $0["versionId"]] })
    }
    if let selected = skills[id], !selected.isEmpty {
      payload["selectedSkills"] = .array(selected.map { ["id": $0["id"], "version": $0["version"]] })
    }
    if let selected = mentions[id] {
      let valid = selected.filter { item in
        let start = Int(item["start"].numeric)
        let end = Int(item["end"].numeric)
        return end <= text.utf16.count
          && (text as NSString).substring(with: NSRange(location: start, length: end - start)) == "@"
            + item["label"].text
      }
      if !valid.isEmpty { payload["mentions"] = .array(valid) }
    }
    if let ref = replyTo[id] { payload["replyTo"] = .string(ref.messageId) }
    if let loc = attachedLocation[id] { payload["location"] = loc.toValue() }
    let requestID = retry[id].flatMap { $0.payload == payload ? $0.id : nil } ?? UUID().uuidString
    retry[id] = (payload, requestID)
    payload["requestId"] = .string(requestID)
    if await perform("sessions/\(id)/messages", body: payload) != nil {
      if drafts[id] == text { drafts[id] = nil }
      files[id] = nil
      skills[id] = nil
      mentions[id] = nil
      replyTo[id] = nil
      attachedLocation[id] = nil
      retry[id] = nil
      await refresh()
    }
  }

  func resolveLocationRequest(
    sessionId: String,
    requestId: String,
    decision: String,
    location: LocationPointData?
  ) async throws {
    var body: Value = ["decision": .string(decision)]
    if let location { body["location"] = location.toValue() }
    _ = try await api.call("sessions/\(sessionId)/location-requests/\(requestId)", method: "POST", body: body)
  }

  func upload(_ urls: [URL], to id: String) async {
    guard !working else { return }
    working = true
    defer { working = false }
    do {
      for file in urls {
        let result = try await api.call("sessions/\(id)/attachments", method: "POST", file: file)
        let attachment = result["attachment"]
        guard attachment["fileId"] != .null, attachment["versionId"] != .null else { throw ClientError.incompatible }
        files[id, default: []].append(attachment)
      }
    } catch { report(error) }
  }

  @discardableResult
  func perform(_ path: String, method: String = "POST", body: Value? = nil, query: [String: String] = [:]) async
    -> Value?
  {
    guard !working else { return nil }
    working = true
    defer { working = false }
    do {
      return try await api.call(path, method: method, body: body, query: query)
    } catch {
      report(error)
      return nil
    }
  }

  func refreshPendingApprovals() async {
    guard let result = try? await api.call("approvals") else { return }
    let pending = result["approvals"].list.filter { $0["status"] == .null || $0["status"] == "pending" }
    if let decoded = try? Value.array(pending).decoded([Approval].self) {
      pendingApprovals = decoded
    }
  }

  func loadPins() async {
    guard let result = try? await api.call("spaces") else { return }
    pinnedSpaces = result["spaces"].list.filter { $0["pinned"].flag }
  }

  func listen(notify: @escaping @MainActor @Sendable (String, String) -> Void) async {
    var backoff = Backoff(most: 15)
    if let response = try? await api.call("devices/current/notifications") { categories = response["categories"] }
    while !Task.isCancelled {
      do {
        try await api.updates { [weak self] event in
          await self?.update(event, notify: notify)
        }
      } catch ClientError.expired {
        expired = true
        return
      } catch {
        guard !Task.isCancelled else { return }
        // It worked for a while: the next try comes soon, however long the last outage was.
        if heardEvent { backoff.worked() }
        heardEvent = false
        try? await Task.sleep(for: .seconds(backoff.wait()))
      }
    }
  }

  private static func hasPendingAgentTakeover(_ takeover: Value?) -> Bool {
    guard let takeover, takeover != .null else { return false }
    return takeover["status"] == "pending" && takeover["requestedBy"] == "agent"
  }

  func update(_ event: Value, notify: @MainActor @Sendable (String, String) -> Void = { _, _ in }) {
    catalogVersion &+= 1
    heardEvent = true
    switch event["type"].text {
    case "snapshot":
      // A new connection: anything may have changed while there was none.
      spaceChanges.note()
      knowledgeChanges.note()
      if let all = try? event["sessions"].decoded([Chat].self) {
        chats = all
        runningSessions = Set(all.filter { $0.status == "running" }.map(\.id))
        pendingTakeoverSessions = Set(
          all.filter { Self.hasPendingAgentTakeover($0.browser?["takeover"]) }.map(\.id))
      }
      if let all = try? event["agents"].decoded([Agent].self) { agents = all }
      if let all = try? event["locationRequests"].decoded([LocationRequestItem].self) {
        locationRequests = all.filter { $0.status == "pending" }
      }
      Task { await self.refreshPendingApprovals() }
    case "session.upserted":
      guard let chat = try? event["session"].decoded(Chat.self) else { return }
      // The foreground stream may have already updated the sidebar row.
      if chat.status == "running" {
        runningSessions.insert(chat.id)
      } else if ["idle", "completed", "failed"].contains(chat.status),
        runningSessions.remove(chat.id) != nil
      {
        lastCompletion = (chat.id, chat.agentId, chat.status == "failed", Date())
        if categories["replies"] != .bool(false) {
          notify(chat.id, chat.status == "failed" ? "Reply failed" : "Reply ready")
        }
      }
      if Self.hasPendingAgentTakeover(chat.browser?["takeover"]) {
        pendingTakeoverSessions.insert(chat.id)
      } else {
        pendingTakeoverSessions.remove(chat.id)
      }
      if let index = chats.firstIndex(where: { $0.id == chat.id }) {
        chats[index] = chat
      } else {
        chats.insert(chat, at: 0)
      }
    case "session.removed":
      let id = event["sessionId"].text
      runningSessions.remove(id)
      pendingTakeoverSessions.remove(id)
      pendingApprovals.removeAll { $0.sessionId == id }
      chats.removeAll { $0.id == id }
      locationRequests.removeAll { $0.sessionId == id }
      if selection == id { selection = agent?.homeSessionId }
    case "approval.upserted":
      let raw = event["approval"]
      if let approval = try? raw.decoded(Approval.self) {
        if approval.status == "pending" {
          if let index = pendingApprovals.firstIndex(where: { $0.id == approval.id }) {
            pendingApprovals[index] = approval
          } else {
            pendingApprovals.insert(approval, at: 0)
          }
        } else {
          pendingApprovals.removeAll { $0.id == approval.id }
        }
      } else {
        let id = raw["id"].text
        if !id.isEmpty, raw["status"].text != "pending" {
          pendingApprovals.removeAll { $0.id == id }
        }
      }
      if categories["approvals"] != .bool(false) && raw["status"] == "pending" {
        notify(raw["sessionId"].text, "Approval needed")
      }
    case "takeover.upserted":
      let raw = event["takeover"]
      let sessionId = raw["sessionId"].text
      if !sessionId.isEmpty {
        if raw["status"] == "pending" && raw["requestedBy"] == "agent" {
          pendingTakeoverSessions.insert(sessionId)
        } else if raw["status"] != "pending" {
          pendingTakeoverSessions.remove(sessionId)
        }
      }
      if categories["takeovers"] != .bool(false) && raw["status"] == "pending" {
        notify(sessionId, "Browser takeover requested")
      }
    case "location_request.upserted":
      if let item = try? event["request"].decoded(LocationRequestItem.self) {
        locationRequests.removeAll { $0.id == item.id }
        if item.status == "pending" {
          locationRequests.append(item)
          if categories["approvals"] != .bool(false) && !item.autoFulfill {
            notify(item.sessionId, "Location requested")
          }
        }
      }
    case "spaces.changed":
      spaceChanges.note(event["spaceId"].text)
      Task { await loadPins() }
    case "knowledge.changed": knowledgeChanges.note(event["pageId"].text)
    case "agent.upserted":
      if let agent = try? event["agent"].decoded(Agent.self) {
        if let index = agents.firstIndex(where: { $0.id == agent.id }) {
          agents[index] = agent
        } else {
          agents.append(agent)
        }
      }
    case "agent.removed":
      agents.removeAll { $0.id == event["agentId"].text }
      if agent == nil {
        agentID = agents.first?.id ?? ""
        selection = agent?.homeSessionId
      }
    default: break
    }
  }

  @discardableResult
  func steer(_ sessionID: String, messageId: String) async -> Bool {
    guard connected else { return false }
    let encodedID =
      sessionID.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed.subtracting(CharacterSet(charactersIn: "/")))
      ?? sessionID
    do {
      _ = try await api.call(
        "sessions/\(encodedID)/steer",
        method: "POST",
        body: ["messageId": .string(messageId)]
      )
      return true
    } catch {
      report(error)
      return false
    }
  }

  @discardableResult
  func action(_ path: String, _ fields: [String: String] = [:]) async -> Bool {
    guard !working, connected else { return false }
    working = true
    defer { working = false }
    do {
      try await api.post(path, fields)
      return true
    } catch {
      report(error)
      return false
    }
  }
}
