import Foundation
import Network

@main
struct Checks {
  @MainActor
  static func main() async {
    do { try await run() } catch {
      print("FAIL", error)
      exit(1)
    }
  }

  @MainActor static func run() async throws {
    for invalid in [
      "http://example.com", "https://me@host", "https://host/api", "https://host?q=a", "https://host#x", "file:///tmp",
    ] {
      precondition((try? API(invalid)) == nil, invalid)
    }
    _ = try API("https://host:8443/")
    let start = URL(string: "https://auth.example/authorize?state=abc")!
    let back = "https://rei.example/settings/connectors?state=abc&code=a%2Bb&iss=issuer"
    let finish = try SignInReturn.payload(start: start, address: back, connector: true)
    precondition(finish == ["state":"abc", "code":"a+b", "iss":"issuer"])
    let provider = try SignInReturn.payload(start: start, address: back, connector: false)
    precondition(provider["url"].text == back)
    for invalid in [back + "&state=abc", back + "&code=x", back.replacingOccurrences(of: "abc", with: "xyz")] {
      precondition((try? SignInReturn.payload(start: start, address: invalid, connector: true)) == nil)
    }
    print("PASS connector and provider return addresses")
    var state = StreamState()
    let snapshot =
      #"{"epoch":"a","rev":1,"view":{"session":{"id":"s","agentId":"a","origin":"home","pinned":false,"title":"","status":"idle","preview":"","parentSessionId":null,"forkedFrom":null,"depth":0,"profile":"standard","taint":[],"pendingApprovals":0,"unread":0,"browser":null,"createdAt":1,"updatedAt":1},"items":[{"id":"1","sessionId":"s","role":"user","runId":null,"status":"complete","text":"hello","createdAt":1}],"before":"cursor","runs":[],"live":{}}}"#
    let patch =
      #"{"epoch":"a","rev":2,"upsert":[{"id":"2","sessionId":"s","role":"assistant","runId":"r","status":"streaming","text":"hi","createdAt":2}],"order":["2","1"],"live":{"runId":"r"}}"#
    _ = try state.apply(Data(snapshot.utf8), event: "snapshot")
    let next = try state.apply(Data(patch.utf8), event: "patch")
    precondition(next.busy && next.before == "cursor" && next.items.map(\.id) == ["2", "1"])
    let final = try state.apply(
      Data(#"{"epoch":"a","rev":3,"remove":["1"],"before":null,"live":{}}"#.utf8), event: "patch")
    precondition(!final.busy && final.before == nil && final.items.count == 1)
    for invalid in [#"{"epoch":"b","rev":4}"#, #"{"epoch":"a","rev":5}"#, #"{"epoch":"a","rev":4,"order":["3"]}"#] {
      do {
        _ = try state.apply(Data(invalid.utf8), event: "patch")
        fatalError("Accepted invalid frame")
      } catch ClientError.resync {}
    }
    print("PASS address validation, snapshot, updates, order, removal, cursor and resync")
    try approvalPlacementChecks()
    try replyReferenceChecks()
    try steerQueuedChecks()
    // Tests/check.sh runs from apps/macos, two folders below the repository root.
    let fixture = "../../packages/protocol/fixtures/rendering.json"
    let fixtures = try JSONDecoder().decode(Value.self, from: Data(contentsOf: URL(fileURLWithPath: fixture)))
    for example in fixtures["markdown"].list {
      let actual = MarkdownBlock.parse(example["input"].text).map(\.kind)
      let expected = example["expected"].list.map { $0["t"].text }
      if actual != expected {
        throw ClientError.server("Block mismatch \(example["name"].text) \(actual) expected \(expected)")
      }
    }
    print("PASS Markdown block kinds in \(fixtures["markdown"].list.count) protocol fixtures")
    try responseFixtureChecks()
    try versionChecks()
    try presenceChecks()
    markdownEmbedChecks()
    markdownTextChecks()
    try linkChecks()
    browserPairingChecks()
    statusMenuHoldChecks()
    try await browserDownloadChecks()
    try await mcpServerChecks()
    try folderAndSandboxChecks()
    try await linkConnectionChecks()
    try await linkProgramChecks()
    try await movedFolderChecks()
    try await workspacePaginationChecks()
    try await apiAndSSEChecks()
    try knowledgeSourceChecks()
    try knowledgeEditChecks()
    try changeChecks()
    pinScheduleChecks()
    surfaceInputChecks()
    try workspaceAgentOrderChecks()
    try buddyChecks()
    try buddyRuleChecks()
    try voiceChecks()
    try settingsChecks()
    let catalog = try JSONDecoder().decode(
      [Operation].self, from: Data(contentsOf: URL(fileURLWithPath: "Rei/Operations.json")))
    precondition(catalog.count > 220 && Set(catalog.map(\.id)).count == catalog.count)
    for op in catalog { _ = op.body?.initial }
    let decisions = catalog.first { $0.path == "approvals/{id}/decide" }
    precondition(decisions?.body?.initial["decision"] == "deny")
    let batch = catalog.first { $0.path == "approval-groups/{id}/decide" }
    precondition(batch?.body?["properties"]["decisions"]["items"].initial["decision"] == "deny")
    var data: Value = ["rows": .array([["name": "old"]])]
    data.write("name", value: "Rei", scope: "/rows/0")
    precondition(data.resolve(["@path": "/rows/0/name"]) == "Rei")
    precondition(data.resolve(["@call": "formatString", "args": ["value": "Hi ${/rows/0/name}"]]) == "Hi Rei")
    precondition(data.resolve(["@call": "numeric", "args": ["value": "3", "max": .number(4)]]).flag)
    print("PASS operation catalog and surface expressions")
    guard let port = ProcessInfo.processInfo.environment["REI_FAUX_PORT"], let port = UInt16(port) else { return }
    let address = "http://127.0.0.1:\(port)"
    let client = try API(address)
    try await client.verify()
    let password = "Temporary-test-account-\(port)"
    if let code = ProcessInfo.processInfo.environment["REI_FAUX_SETUP"] {
      try await client.post("auth/setup", ["setupCode": code, "password": password])
    }
    let token = try await client.login(password: password, code: "")
    let api = try API(address, token: token)
    let workspace = try await Workspace(api: api, directory: api.directory(), chats: api.chats())
    guard let home = workspace.selection else { fatalError("No home") }
    guard workspace.companionAgent?.homeSessionId == home else {
      throw ClientError.server("Companion agent homeSessionId mismatch")
    }
    let companionReply = try await api.call(
      "settings/companion", method: "PUT", body: ["agentId": .string(workspace.companionAgentID)])
    guard companionReply["companion"]["agentId"].text == workspace.companionAgentID else {
      throw ClientError.server("Companion setting round-trip mismatch")
    }
    let events = Task { await workspace.listen { _, _ in } }
    defer { events.cancel() }
    for path in [
      "knowledge/tree", "spaces", "files", "agents", "triggers", "memory", "background", "approvals", "grants",
      "history/search", "devices", "notifications", "settings/behavior", "models", "providers", "connectors", "skills",
      "plugins", "usage", "usage/sessions", "embedding/setup", "auth/passkeys",
    ] {
      do { try await api.call(path, query: path == "history/search" ? ["q": "test"] : [:]) } catch ClientError.server(
        let message) where message.lowercased().contains("gateway")
      { print("SKIP", path, message) } catch {
        print("Failed \(path) \(error)")
        throw error
      }
    }
    print("PASS workspace reads")
    let created = try await api.call(
      "knowledge/pages", method: "POST", body: ["title": "Native test", "body": "First"])
    let page = created["page"]
    let saved = try await api.call(
      "knowledge/pages/" + page["id"].text, method: "PUT", body: ["baseRevision": page["revision"], "body": "Second"])
    precondition(saved["body"].text.contains("Second"))
    print("PASS Knowledge create and revision save")
    let line = try await api.call(
      "memory/lines", method: "POST", body: ["doc": "profile", "text": .string("Test " + UUID().uuidString)])
    let edited = try await api.call(
      "memory/lines/" + line["line"]["id"].text, method: "PATCH",
      body: ["text": .string("Updated " + UUID().uuidString)])
    try await api.call("memory/changes/" + edited["change"]["id"].text + "/undo", method: "POST", body: [:])
    let space = try await api.call("spaces", method: "POST", body: ["title": "Mac workspace"])
    let spaceID = space["space"]["space"]["id"].text
    guard !spaceID.isEmpty else { throw ClientError.server("Missing Space") }
    try await api.call("spaces/" + spaceID + "/trash", method: "POST", body: [:])
    try await api.call("spaces/" + spaceID + "/restore", method: "POST", body: [:])
    print("PASS memory edit and undo, Space trash and restore")
    let canvas = try await api.call("spaces", method: "POST", body: [
      "title": "Native data", "viewKind": "canvas", "canvasHtml": "<main>Test</main>",
      "fallback": "Test", "dataModel": ["items": .array([["columnId": "todo"]])]
    ])["space"]
    let base = "spaces/" + canvas["space"]["id"].text
    let moved = try await api.call(base + "/mutate", method: "POST", body: [
      "requestId": .string(UUID().uuidString), "baseRevision": canvas["space"]["revision"],
      "op": "set", "path": "/items/0/columnId", "value": "done"
    ])
    precondition(moved["space"]["dataModel"].read("/items/0/columnId") == "done")
    try await api.call(base + "/viewed", method: "POST", body: [:])
    print("PASS Canvas data, board move and viewed marker")
    let trigger: Value = [
      "name": "Mac test", "agentId": .string(workspace.agentID),
      "start": ["kind": "schedule", "schedule": ["kind": "once", "at": "2099-01-01T09:00", "timeZone": "UTC"]],
      "action": ["kind": "notify", "message": "Local fixture"],
    ]
    let savedTrigger = try await api.call("triggers", method: "POST", body: trigger)
    let triggerID = savedTrigger["trigger"]["id"].text
    try await api.call("triggers/" + triggerID, method: "PATCH", body: ["paused": .bool(true)])
    try await api.call("triggers/" + triggerID, method: "DELETE")
    print("PASS scheduled trigger creation, pause and removal")
    workspace.drafts[home] = "keep"
    await workspace.create()
    guard let id = workspace.selection, home != id else { fatalError(workspace.error ?? "No new chat") }
    let stream = Task { await workspace.watch() }
    defer { stream.cancel() }
    try await wait(workspace) { workspace.connected }
    workspace.drafts[id] = "Hello Mac"
    await workspace.send()
    try await wait(workspace) {
      workspace.messages.contains { $0.role == "assistant" && $0.status == "complete" && !$0.text.isEmpty }
        && !workspace.conversation!.busy
    }
    try await wait(workspace) { workspace.lastCompletion?.sessionId == id }
    let happyAfterTurn = BuddyState.resolve(
      BuddyStateInput(recentCompletionSucceeded: true, secondsSinceCompletion: 0.5))
    guard happyAfterTurn.mood == .happy else {
      throw ClientError.server("Expected happy mood right after completion, got \(happyAfterTurn)")
    }
    precondition(workspace.drafts[home] == "keep" && workspace.drafts[id] == nil)
    print("PASS sign-in, Home, create, send, streamed reply, draft isolation")
    let last = workspace.messages.last!
    try await api.call(
      "sessions/" + id + "/read-marker", method: "PUT",
      body: ["itemId": .string(last.id), "at": .number(last.createdAt!)])
    try await api.call("sessions/" + id, method: "PATCH", body: ["pinned": .bool(true), "title": "Mac integration"])
    try await wait(workspace) { workspace.chats.first { $0.id == id }?.pinned == true }
    let trace = try await api.call("sessions/" + id + "/trace")
    precondition(!trace["runs"].list.isEmpty)
    let fork = try await api.call("sessions/" + id + "/fork", method: "POST", body: ["messageId": .string(last.id)])
    precondition(!fork["session"]["id"].text.isEmpty)
    print("PASS read marker, pin, rename, trace and fork")
    let scratch = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString + ".txt")
    let target = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString + ".txt")
    defer {
      try? FileManager.default.removeItem(at: scratch)
      try? FileManager.default.removeItem(at: target)
    }
    try Data("Hello attachment".utf8).write(to: scratch)
    await workspace.upload([scratch], to: id)
    guard let attachment = workspace.files[id]?.first else {
      throw ClientError.server(workspace.error ?? "File missing")
    }
    try await api.download("files/" + attachment["fileId"].text + "/content", to: target)
    let bytes = try Data(contentsOf: target)
    precondition(bytes == Data("Hello attachment".utf8))
    workspace.drafts[id] = "Read the file"
    await workspace.send()
    try await wait(workspace) {
      workspace.messages.contains { $0.attachments?.first?.name == scratch.lastPathComponent }
        && workspace.conversation?.busy == false
    }
    print("PASS attachment upload, download and send")
    workspace.drafts[id] = "/demo form"
    await workspace.send()
    try await wait(workspace) {
      workspace.messages.contains { $0.parts?.contains { $0.surface != nil } == true }
        && workspace.conversation?.busy == false
    }
    print("PASS interactive form delivery")
    workspace.drafts[id] = "[len=20000]"
    await workspace.send()
    try await wait(workspace) { workspace.conversation?.busy == true }
    await workspace.action("sessions/\(id)/cancel")
    try await wait(workspace) { workspace.conversation?.busy == false }
    print("PASS cancellation")
    try await api.call("sessions/" + id, method: "PATCH", body: ["profile": "strict"])
    workspace.drafts[id] = "/demo trigger"
    await workspace.send()
    try await wait(workspace) { workspace.messages.contains { $0.approval?.status == "pending" } }
    try await wait(workspace) { !workspace.pendingApprovals.isEmpty }
    let wakeState = BuddyState.resolve(
      BuddyStateInput(pendingApprovals: workspace.pendingApprovals.count, isSnoozed: true))
    guard wakeState.mood == .needsYou && wakeState.badgeCount >= 1 else {
      throw ClientError.server("Expected needsYou wake from snooze, got \(wakeState)")
    }
    let pending = workspace.messages.compactMap(\.approval).first { $0.status == "pending" }!
    precondition(pending.lengths.contains("once"))
    await workspace.action("approvals/\(pending.id)/decide", ["decision": "deny"])
    try await wait(workspace) { workspace.messages.contains { $0.approval?.status == "denied" } }
    try await wait(workspace) { workspace.pendingApprovals.isEmpty }
    let settledState = BuddyState.resolve(
      BuddyStateInput(pendingApprovals: workspace.pendingApprovals.count))
    guard settledState.mood != .needsYou else {
      throw ClientError.server("Expected Buddy to leave needsYou after denial")
    }
    print("PASS strict approval receipt and denial")
    print("PASS live buddy companion, completion, and cross-session approval SSE triage")
    stream.cancel()
    await stream.value
    try await api.post("auth/logout")
    do {
      _ = try await api.chats()
      fatalError("Logout did not invalidate device")
    } catch ClientError.expired {}
    print("PASS cancel, stream shutdown, logout and token invalidation")
  }

  @MainActor
  static func wait(_ model: Workspace, until done: () -> Bool) async throws {
    for _ in 0..<200 {
      if let failure = model.error ?? model.streamError { throw ClientError.server(failure) }
      if done() { return }
      try await Task.sleep(for: .milliseconds(100))
    }
    throw ClientError.server("Timeout: \(model.messages.map { $0.status })")
  }

  static func replyReferenceChecks() throws {
    let decoder = JSONDecoder()
    let userJSON =
      #"{"id":"u2","sessionId":"s","role":"user","runId":"r2","status":"complete","text":"Follow-up","createdAt":2,"replyTo":{"messageId":"a1","role":"assistant","preview":"Original reply"}}"#
    let userMsg = try decoder.decode(Message.self, from: Data(userJSON.utf8))
    precondition(userMsg.replyTo == MessageReference(messageId: "a1", role: "assistant", preview: "Original reply"))
    precondition(userMsg.canReference)
    precondition(userMsg.makeReference() == MessageReference(messageId: "u2", role: "user", preview: "Follow-up"))
    precondition(userMsg.replyTo?.authorLabel(agentName: "Dot") == "Dot")
    precondition(MessageReference(messageId: "u1", role: "user", preview: "Hi").authorLabel(agentName: "Dot") == "You")

    let assistantJSON =
      #"{"id":"a1~2","sessionId":"s","role":"assistant","runId":"r1","status":"complete","text":"**Bold** _italic_ message_id run_01 [link](https://example.com)","createdAt":1}"#
    var assistantMsg = try decoder.decode(Message.self, from: Data(assistantJSON.utf8))
    assistantMsg.replyID = "a1"
    precondition(assistantMsg.canReference)
    precondition(
      assistantMsg.makeReference()
        == MessageReference(messageId: "a1", role: "assistant", preview: "Bold italic message_id run_01 link"))

    let streaming = try decoder.decode(
      Message.self,
      from: Data(#"{"id":"a2","sessionId":"s","role":"assistant","runId":"r2","status":"streaming","text":"Hi","createdAt":3}"#.utf8))
    precondition(!streaming.canReference)
    let brief = try decoder.decode(
      Message.self,
      from: Data(#"{"id":"u3","sessionId":"s","role":"user","runId":"r3","status":"complete","text":"Brief","createdAt":4,"from":{"sessionId":"p","title":"Parent"}}"#.utf8))
    precondition(!brief.canReference)
    let aborted = try decoder.decode(
      Message.self,
      from: Data(#"{"id":"u4","sessionId":"s","role":"user","runId":"r4","status":"aborted","text":"Stopped","createdAt":5}"#.utf8))
    precondition(!aborted.canReference)
    print("PASS message reply references")
  }

  static func steerQueuedChecks() throws {
    let decoder = JSONDecoder()
    func decode(_ json: String) throws -> Message {
      try decoder.decode(Message.self, from: Data(json.utf8))
    }
    let queued = try decode(
      #"{"id":"u:1","sessionId":"s","role":"user","runId":"r1","status":"pending","text":"wait","createdAt":1}"#)
    for origin in ["user", "home", "fork", "import", nil] {
      precondition(queued.canSteer(sessionOrigin: origin), "expected steerable for \(String(describing: origin))")
    }
    for origin in ["spawned", "trigger"] {
      precondition(!queued.canSteer(sessionOrigin: origin), "expected non-steerable for \(origin)")
    }
    let explicitFalse = try decode(
      #"{"id":"u:2","sessionId":"s","role":"user","runId":"r2","status":"pending","steer":false,"text":"wait","createdAt":1}"#)
    precondition(explicitFalse.canSteer(sessionOrigin: "user"))
    let alreadySteer = try decode(
      #"{"id":"u:3","sessionId":"s","role":"user","runId":"r3","status":"pending","steer":true,"text":"go","createdAt":1}"#)
    precondition(!alreadySteer.canSteer(sessionOrigin: "user"))
    let completed = try decode(
      #"{"id":"u:4","sessionId":"s","role":"user","runId":"r4","status":"complete","text":"done","createdAt":1}"#)
    precondition(!completed.canSteer(sessionOrigin: "user"))
    let aborted = try decode(
      #"{"id":"u:5","sessionId":"s","role":"user","runId":"r5","status":"aborted","text":"stop","createdAt":1}"#)
    precondition(!aborted.canSteer(sessionOrigin: "user"))
    let brief = try decode(
      #"{"id":"u:6","sessionId":"s","role":"user","runId":"r6","status":"pending","text":"brief","createdAt":1,"from":{"sessionId":"p","title":"Parent"}}"#)
    precondition(!brief.canSteer(sessionOrigin: "user"))
    let assistant = try decode(
      #"{"id":"a:1","sessionId":"s","role":"assistant","runId":"r1","status":"pending","text":"hi","createdAt":1}"#)
    precondition(!assistant.canSteer(sessionOrigin: "user"))
    print("PASS queued message steering eligibility")
  }

  /// Rei Link's frames against packages/protocol/fixtures/device-link.json, which the server checks against its schemas.
  /// A run's approval card is drawn between the updates written before and after it.
  static func approvalPlacementChecks() throws {
    func card(_ id: String, _ at: Int, _ status: String = "approved") -> String {
      #"{"id":"\#(id)","sessionId":"s","role":"approval","status":"complete","text":"","runId":"r","createdAt":\#(at),"approval":{"id":"\#(id)","number":1,"sessionId":"s","sessionTitle":"","agentId":"a","tool":"","connector":"","operation":"","actionClass":"send","destination":null,"summary":"","argsPreview":"","taint":[],"lengths":[],"status":"\#(status)","createdAt":\#(at),"expiresAt":\#(at),"decidedAt":null}}"#
    }
    func place(_ status: String, _ parts: String, _ cards: [String]) throws -> [Message] {
      let reply =
        #"{"id":"a","sessionId":"s","role":"assistant","status":"\#(status)","text":"all","runId":"r","createdAt":1,"forkable":true,"parts":[\#(parts)]}"#
      let items = "[" + ([reply] + cards).joined(separator: ",") + "]"
      return Message.placingApprovalCards(try JSONDecoder().decode([Message].self, from: Data(items.utf8)))
    }
    let one = #"{"type":"text","text":"One","at":1}"#
    let two = #"{"type":"text","text":"Two","at":3}"#
    let asking = try place("streaming", one, [card("p", 2)])
    precondition(asking.map(\.id) == ["a", "p", "a~1"])
    precondition(asking[2].text.isEmpty && asking[2].parts == nil && asking[2].status == "streaming")
    let done = try place("complete", one + "," + two, [card("p", 2)])
    precondition(done.map(\.id) == ["a", "p", "a~1"])
    precondition(done[0].parts?.map(\.text) == ["One"] && done[0].forkable == nil && done[0].runId == nil)
    precondition(done[2].parts?.map(\.text) == ["Two"] && done[2].forkable == true)
    precondition(done[2].replyID == "a" && done[2].text == "all")
    let answer = try place("complete", "", [card("p", 2)])
    precondition(answer.map(\.id) == ["p", "a"])
    // One still waiting for an answer is last, whatever was written since.
    let waiting = try place("complete", one + "," + two, [card("p", 2, "pending"), card("q", 2)])
    precondition(waiting.map(\.id) == ["a", "q", "a~1", "p"])
    print("PASS approval cards between a reply's updates")
  }

  static func linkChecks() throws {
    let link = try JSONDecoder().decode(
      Value.self, from: Data(contentsOf: URL(fileURLWithPath: "../../packages/protocol/fixtures/device-link.json")))
    let sent = link["deviceToServer"].list
    func same(_ built: Value, _ fixture: Value, _ name: String) throws {
      let roundTrip = try JSONDecoder().decode(Value.self, from: Data(LinkWire.text(built).utf8))
      if roundTrip != fixture { throw ClientError.server("Link frame \(name) differs: \(LinkWire.text(built))") }
    }
    let offers = sent[1]["offers"]
    try same(LinkWire.hello(version: "0.2.0", offers: LinkWire.Offers()), sent[0], "hello")
    try same(
      LinkWire.offers(LinkWire.Offers(browser: offers["browser"], workspace: offers["workspace"], mcp: offers["mcp"].list)),
      sent[1], "offers")
    try same(LinkWire.result("c1", ["ok": .bool(true)]), sent[2], "result")
    try same(LinkWire.error("c2", code: "refused", message: "Outside the added folders."), sent[3], "error")
    try same(LinkWire.event("browser", ["type": "tab.closed", "tab": "t1"]), sent[4], "event")
    let transfer = sent[5]["transfer"]
    try same(
      LinkWire.event(
        "browser", ["type": "download", "name": "report.pdf"],
        transfer: (transfer["stream"].text, Int(transfer["size"].numeric), transfer["sha256"].text)),
      sent[5], "event with a file")
    let received = link["serverToDevice"].list.compactMap { LinkWire.decode(LinkWire.text($0)) }
    precondition(
      received == [
        .welcome(deviceId: "dev_abc", label: "Rei for Mac", transferBytes: 104_857_600),
        .call(
          id: "c1", channel: "env", method: "open", params: ["stream": "00112233445566778899aabbccddeeff"],
          deadlineMs: 30000),
        .call(id: "c2", channel: "mcp:files", method: "open", params: [:], deadlineMs: 30000),
        .cancel(id: "c1"),
      ], "\(received)")
    precondition(LinkWire.decode(#"{"type":"call","id":"x"}"#) == nil && LinkWire.decode("not json") == nil)
    for example in link["streamFrames"].list {
      let data = Data(base64Encoded: example["data"].text)!
      let frame = LinkWire.streamFrame(example["stream"].text, data)!
      precondition(frame.base64EncodedString() == example["frame"].text, example["frame"].text)
      let decoded = LinkWire.decodeStreamFrame(frame)!
      precondition(decoded.stream == example["stream"].text && decoded.data == data)
    }
    precondition(LinkWire.streamFrame("ABC", Data()) == nil && LinkWire.newStreamId().count == 32)
    precondition(LinkWire.Closed(code: 0, reason: "revoked") == .revoked && LinkWire.Closed(code: 4401, reason: "") == .denied)
    precondition(LinkWire.Closed(code: 1006, reason: "").final == false)
    let settings = try JSONDecoder().decode(LinkSettings.self, from: Data(#"{"lend":true,"later":1}"#.utf8))
    precondition(settings.lend && !settings.browser && settings.shortcut.label == "⌃⌥⌘.")
    print("PASS device link frames in \(sent.count + received.count + link["streamFrames"].list.count) protocol fixtures")
  }

  static func browserPairingChecks() {
    let fixture = try! JSONDecoder().decode(
      Value.self,
      from: Data(contentsOf: URL(fileURLWithPath: "../../packages/protocol/fixtures/browser-pairing.json")))
    let codes = fixture["codes"]
    precondition(codes["alphabet"].text == String(BrowserPairing.codeAlphabet))
    for generated in codes["generated"].list {
      let value = UInt64(generated["value"].numeric)
      let code = BrowserPairing.code(from: value)
      precondition(code == generated["code"].text, code)
      precondition(BrowserPairing.format(code) == generated["formatted"].text)
    }
    for example in codes["valid"].list {
      let normalized = BrowserPairing.normalizeCode(example["input"].text)
      precondition(normalized == example["normalized"].text, example["input"].text)
      precondition(BrowserPairing.format(example["input"].text) == example["formatted"].text)
    }
    for invalid in codes["invalid"].list {
      precondition(BrowserPairing.normalizeCode(invalid.text) == nil, invalid.text)
    }

    let start = Date(timeIntervalSince1970: 1_000_000)
    var pairing = BrowserPairing(paired: nil)
    let page = "https://evil.example"
    let ext = "chrome-extension://abcdefghijklmnop"
    precondition(!pairing.allows(origin: page, now: start) && !pairing.allows(origin: ext, now: start) && !pairing.allows(origin: nil, now: start))
    precondition(BrowserPairing.codeLifetime == 600)
    let code = pairing.begin(now: start, random: { 42 })
    precondition(code == "0000001A" && pairing.shown(now: start)?.value == code)
    precondition(pairing.shown(now: start.addingTimeInterval(BrowserPairing.codeLifetime - 1)) != nil)
    precondition(pairing.shown(now: start.addingTimeInterval(BrowserPairing.codeLifetime + 1)) == nil)
    precondition(pairing.allows(origin: ext, now: start) && !pairing.allows(origin: page, now: start))
    precondition(!pairing.allows(origin: "chrome-extension://ABC", now: start))

    // Five wrong attempts end pairing; fewer leave the code open. Active challenges count against the budget too.
    var lockout = BrowserPairing(paired: nil)
    _ = lockout.begin(now: start, random: { 42 })
    precondition(lockout.canStartPair(active: 0, now: start) && lockout.canStartPair(active: 4, now: start))
    precondition(!lockout.canStartPair(active: 5, now: start))
    for _ in 1..<BrowserPairing.maxWrongCodes {
      precondition(lockout.failAttempt(now: start) == false && lockout.shown(now: start) != nil)
    }
    precondition(lockout.canStartPair(active: 0, now: start) && !lockout.canStartPair(active: 1, now: start))
    precondition(lockout.failAttempt(now: start) == true && lockout.shown(now: start) == nil)
    precondition(!lockout.canStartPair(active: 0, now: start))
    precondition(lockout.complete(code: "0000001A", extensionId: "abcdefghijklmnop", secret: "s", now: start) == nil)
    precondition(BrowserPairing.validExtensionId("abcdefghijklmnop"))
    precondition(!BrowserPairing.validExtensionId("") && !BrowserPairing.validExtensionId("ABCDEFGHIJKLMNOP"))
    precondition(!BrowserPairing.validExtensionId(String(repeating: "a", count: 65)))
    precondition(BrowserPairing.extensionId(origin: ext) == "abcdefghijklmnop")
    precondition(BrowserPairing.isNonce("GVmb4qMX1cTjjlbXeOOCT1hFLQA0mWM4s5EHR8CFF44"))
    precondition(!BrowserPairing.isNonce("") && !BrowserPairing.isNonce("short"))
    precondition(!BrowserPairing.isNonce("GVmb4qMX1cTjjlbXeOOCT1hFLQA0mWM4s5EHR8CFF44\n"))
    precondition(!BrowserPairing.isNonce(String(repeating: "A", count: 42) + "!"))
    precondition(!BrowserPairing.isNonce(String(repeating: "A", count: 42)))

    // A code runs out after ten minutes and is consumed once.
    var once = BrowserPairing(paired: nil)
    _ = once.begin(now: start, random: { 42 })
    precondition(
      once.complete(
        code: "0000001A", extensionId: "abcdefghijklmnop", secret: "s",
        now: start.addingTimeInterval(BrowserPairing.codeLifetime + 1)) == nil)
    let ready = once.complete(
      code: "0000001A", extensionId: "abcdefghijklmnop", secret: "secret", now: start)
    precondition(ready?.secret == "secret" && ready?.extensionId == "abcdefghijklmnop")
    precondition(once.shown(now: start) == nil && once.allows(origin: ext, now: start))
    precondition(once.paired(for: "abcdefghijklmnop")?.secret == "secret" && once.paired(for: "zzzz") == nil)
    precondition(!once.allows(origin: "chrome-extension://zzzz", now: start))
    once.forget()
    precondition(once.paired == nil && once.paired(for: "abcdefghijklmnop") == nil)

    // Shared pairing vectors: ECDH, PBKDF2/HKDF, mutual proofs, AES-GCM and auth proofs.
    let vector = fixture["pairing"]
    let clientPrivate = BrowserPairing.data(base64URL: vector["clientPrivateKey"].text)!
    let serverPrivate = BrowserPairing.data(base64URL: vector["serverPrivateKey"].text)!
    let clientPublic = BrowserPairing.data(base64URL: vector["clientPublicKey"].text)!
    let serverPublic = BrowserPairing.data(base64URL: vector["serverPublicKey"].text)!
    let salt = BrowserPairing.data(base64URL: vector["salt"].text)!
    let shared = BrowserPairing.sharedSecret(privateKey: clientPrivate, peerPublicKey: serverPublic)!
    let reverseShared = BrowserPairing.sharedSecret(privateKey: serverPrivate, peerPublicKey: clientPublic)!
    precondition(shared == reverseShared && shared == BrowserPairing.data(base64URL: vector["sharedSecret"].text))
    let keys = BrowserPairing.derivePairingKeys(code: vector["code"].text, salt: salt, sharedSecret: shared)!
    precondition(keys.codeKey == BrowserPairing.data(base64URL: vector["codeKey"].text))
    precondition(keys.channelKey == BrowserPairing.data(base64URL: vector["channelKey"].text))
    precondition(keys.confirmKey == BrowserPairing.data(base64URL: vector["confirmKey"].text))
    let port = UInt16(vector["port"].numeric)
    let route = vector["route"].text
    let clientNonce = vector["clientNonce"].text
    let serverNonce = vector["serverNonce"].text
    precondition(
      BrowserPairing.pairingHmac(
        key: keys.confirmKey, role: "server", port: port, route: route, clientNonce: clientNonce,
        serverNonce: serverNonce) == vector["serverHmac"].text)
    precondition(
      BrowserPairing.pairingHmac(
        key: keys.confirmKey, role: "client", port: port, route: route, clientNonce: clientNonce,
        serverNonce: serverNonce) == vector["clientHmac"].text)
    let aad = BrowserPairing.pairingAAD(port: port, route: route, clientNonce: clientNonce, serverNonce: serverNonce)
    precondition(aad == BrowserPairing.data(base64URL: vector["aad"].text))
    let sealed = BrowserPairing.SealedSecret(
      iv: vector["iv"].text, ciphertext: vector["ciphertext"].text, tag: vector["tag"].text)
    precondition(
      BrowserPairing.open(sealed, channelKey: keys.channelKey, aad: aad) == vector["secret"].text)
    let resealed = BrowserPairing.seal(
      secret: vector["secret"].text, channelKey: keys.channelKey, aad: aad,
      iv: BrowserPairing.data(base64URL: vector["iv"].text)!)
    precondition(resealed == sealed)
    precondition(
      BrowserPairing.pairingHmac(
        key: keys.confirmKey, role: "server", port: port + 1, route: route, clientNonce: clientNonce,
        serverNonce: serverNonce) != vector["serverHmac"].text)

    // The generated pairing challenge checks out against the client's private key.
    let challenge = BrowserPairing.pairChallenge(
      code: vector["code"].text, salt: salt, port: port, route: route, clientPublicKey: clientPublic,
      clientNonce: clientNonce)!
    let challengePublic = BrowserPairing.data(base64URL: challenge.serverPublicKey)!
    let challengeShared = BrowserPairing.sharedSecret(privateKey: clientPrivate, peerPublicKey: challengePublic)!
    let challengeKeys = BrowserPairing.derivePairingKeys(
      code: vector["code"].text, salt: salt, sharedSecret: challengeShared)!
    precondition(challenge.channelKey == challengeKeys.channelKey)
    precondition(
      challenge.serverHmac
        == BrowserPairing.pairingHmac(
          key: challengeKeys.confirmKey, role: "server", port: port, route: route,
          clientNonce: clientNonce, serverNonce: challenge.serverNonce))
    precondition(
      challenge.clientHmac
        == BrowserPairing.pairingHmac(
          key: challengeKeys.confirmKey, role: "client", port: port, route: route,
          clientNonce: clientNonce, serverNonce: challenge.serverNonce))

    precondition(BrowserPairing.isNonce(vector["clientNonce"].text))
    precondition(BrowserPairing.isNonce(vector["serverNonce"].text))
    precondition(BrowserPairing.isNonce(vector["serverHmac"].text))
    let auth = fixture["auth"]
    let authPort = UInt16(auth["port"].numeric)
    precondition(
      BrowserPairing.authHmac(
        secret: auth["secret"].text, role: "server", port: authPort, route: route,
        clientNonce: auth["clientNonce"].text, serverNonce: auth["serverNonce"].text) == auth["serverHmac"].text)
    precondition(
      BrowserPairing.authHmac(
        secret: auth["secret"].text, role: "client", port: authPort, route: route,
        clientNonce: auth["clientNonce"].text, serverNonce: auth["serverNonce"].text) == auth["clientHmac"].text)
    precondition(
      BrowserPairing.authHmac(
        secret: auth["secret"].text, role: "client", port: authPort, route: "/other",
        clientNonce: auth["clientNonce"].text, serverNonce: auth["serverNonce"].text) != auth["clientHmac"].text)

    precondition(BrowserPairing.newSecret().count == 64 && BrowserPairing.equal("ab", "ab") && !BrowserPairing.equal("ab", "abc"))
    precondition(BrowserPairing.equal(Data([1, 2]), Data([1, 2])) && !BrowserPairing.equal(Data([1, 2]), Data([1, 3])))
    precondition(
      BrowserPairing.data(base64URL: BrowserPairing.base64URL(Data([0, 255, 16, 32]))) == Data([0, 255, 16, 32]))
    precondition(BrowserPairing.data(base64URL: "not base64!") == nil)
    precondition(
      ExtensionFrame.decode(#"{"type":"pair","id":"abc","publicKey":"pk","salt":"sa","clientNonce":"n","browser":{"name":"Chrome","version":"158","extension":"0.2.0","x":1}}"#)
        == .pair(browser: ["name": "Chrome", "version": "158", "extension": "0.2.0"], extensionId: "abc", publicKey: "pk", salt: "sa", clientNonce: "n"))
    precondition(ExtensionFrame.decode(#"{"type":"pair_auth","hmac":"h"}"#) == .pairAuth(hmac: "h"))
    precondition(
      ExtensionFrame.decode(#"{"type":"hello","extensionId":"abc","clientNonce":"n","browser":{"name":"Chrome","version":"158","extension":"0.2.0"}}"#)
        == .hello(extensionId: "abc", browser: ["name": "Chrome", "version": "158", "extension": "0.2.0"], clientNonce: "n"))
    precondition(ExtensionFrame.decode(#"{"type":"auth","hmac":"h"}"#) == .auth(hmac: "h"))
    precondition(
      ExtensionFrame.decode(#"{"type":"pair","id":"abc","publicKey":"pk","salt":"sa","clientNonce":""}"#) == nil
        && ExtensionFrame.decode(#"{"type":"hello","extensionId":"","clientNonce":"n"}"#) == nil
        && ExtensionFrame.decode(#"{"type":"auth","hmac":""}"#) == nil)
    precondition(ExtensionFrame.decode(#"{"type":"result","id":"b1","result":{"tabId":"7"}}"#) == .result(id: "b1", result: ["tabId": "7"]))
    precondition(ExtensionFrame.decode(#"{"type":"error","id":"b1"}"#) == .error(id: "b1", message: "The browser failed."))
    precondition(ExtensionFrame.decode(#"{"type":"event","event":{"type":"tab.closed"}}"#) == .event(["type": "tab.closed"]))
    precondition(ExtensionFrame.decode(#"{"type":"event","event":{}}"#) == nil && ExtensionFrame.decode(#"{"type":"result"}"#) == nil)
    precondition(ExtensionFrame.decode(#"{"type":"ping"}"#) == .ping && ExtensionFrame.decode("nope") == nil)
    let status = try! JSONDecoder().decode(LinkStatus.self, from: Data(#"{"state":"lending","settings":{},"busy":0,"needsApproval":false,"browser":{"paired":true}}"#.utf8))
    precondition(status.browser == BrowserStatus(paired: true))
    print("PASS browser pairing: Crockford codes, ECDH/PBKDF2, mutual HMAC and sealed secret vectors")
  }

  /// The menu bar icon stays filled across closely spaced device-link calls instead of flickering.
  static func statusMenuHoldChecks() {
    precondition(isBackgroundLinkCall(channel: "browser", method: "tab.send", params: ["background": .bool(true)]))
    precondition(!isBackgroundLinkCall(channel: "browser", method: "tab.send", params: ["background": .bool(false)]))
    precondition(!isBackgroundLinkCall(channel: "browser", method: "tab.takeover", params: ["background": .bool(true)]))
    precondition(!isBackgroundLinkCall(channel: "env", method: "open", params: ["background": .bool(true)]))
    var hold = ActiveHold(duration: 1.5)
    let start = Date(timeIntervalSince1970: 1_000)
    precondition(hold.active(live: true, now: start))
    precondition(hold.active(live: false, now: start.addingTimeInterval(0.2)))
    precondition(hold.active(live: false, now: start.addingTimeInterval(1.0)))
    precondition(!hold.active(live: false, now: start.addingTimeInterval(1.71)))
    precondition(hold.active(live: true, now: start.addingTimeInterval(3)))
    precondition(hold.active(live: false, now: start.addingTimeInterval(3.4)))
    precondition(hold.active(live: true, now: start.addingTimeInterval(3.5)))
    precondition(hold.active(live: false, now: start.addingTimeInterval(7)))
    precondition(!hold.active(live: false, now: start.addingTimeInterval(8.51)))
    hold.reset()
    precondition(!hold.active(live: false, now: start))
    print("PASS menu bar activity hold: no flicker across short calls")
  }

  /// Browser downloads (ticket 03): 0700 staging, rename retry, structured missing/TCC errors, cleanup and optional copy.
  static func browserDownloadChecks() async throws {
    let fm = FileManager.default
    let temp = fm.temporaryDirectory.appending(path: "rei-downloads-check-\(UUID().uuidString)")
    defer { try? fm.removeItem(at: temp) }
    try fm.createDirectory(at: temp, withIntermediateDirectories: true)
    let staging = temp.appending(path: "Staging")
    let ensured = BrowserDownloadFiles.ensureStagingDirectory(staging)
    guard case .success(let dir) = ensured else { fatalError("staging failed") }
    let permissions = (try fm.attributesOfItem(atPath: dir.path)[.posixPermissions] as? NSNumber)?.intValue
    precondition(permissions == 0o700, "\(String(describing: permissions))")

    // Retry missing files while Chrome renames .crdownload, with the configured backoff.
    var attempts = 0
    var delays: [TimeInterval] = []
    let expected = BrowserDownloadFile(path: "/tmp/f", size: 3, sha256: "abc")
    let prepared = try await BrowserDownloadFiles.prepare(
      path: "/tmp/f", limit: 100, staging: dir, delays: [0.1, 0.2],
      sleep: { delays.append($0) },
      probe: { _, _ in
        attempts += 1
        if attempts < 3 { throw CocoaError(.fileReadNoSuchFile) }
        return expected
      })
    precondition(prepared == expected && attempts == 3 && delays == [0.1, 0.2])

    let tooLarge = BrowserDownloadFiles.errorMessage(
      BrowserDownloadError.tooLarge(2 * 1024 * 1024), path: "/tmp/big.iso", staging: dir)
    precondition(tooLarge.contains("2 MiB") && tooLarge.contains("/tmp/big.iso"), tooLarge)
    let missing = BrowserDownloadFiles.errorMessage(
      BrowserDownloadError.missing("/tmp/gone.pdf"), path: "/tmp/gone.pdf", staging: dir)
    precondition(missing.contains("not found") && missing.contains("/tmp/gone.pdf"), missing)
    let denied = NSError(domain: NSPOSIXErrorDomain, code: Int(EACCES))
    let tcc = BrowserDownloadFiles.errorMessage(
      denied, path: "/Users/me/Downloads/a.pdf", staging: dir)
    precondition(
      tcc.contains("System Settings → Privacy & Security → Files and Folders") && tcc.contains("Downloads"), tcc)

    // Streaming hash inspection (1 MiB FileHandle reads).
    let hashFile = temp.appending(path: "hash.txt")
    try Data("hello".utf8).write(to: hashFile)
    let info = try BrowserDownloadFiles.inspect(path: hashFile.path, limit: 100)
    precondition(
      info.size == 5 && info.sha256 == "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
      info.sha256)

    // Staging cleanup only after an acknowledged save, and only strictly inside the staging folder.
    precondition(!BrowserDownloadFiles.isInside(dir.path, dir))
    let staged = dir.appending(path: "a.txt")
    try Data("a".utf8).write(to: staged)
    precondition(BrowserDownloadFiles.isInside(staged.path, dir))
    precondition(!BrowserDownloadFiles.cleanupStaged(path: staged.path, saved: false, staging: dir))
    precondition(fm.fileExists(atPath: staged.path))
    precondition(BrowserDownloadFiles.cleanupStaged(path: staged.path, saved: true, staging: dir))
    precondition(!fm.fileExists(atPath: staged.path))
    let outside = temp.appending(path: "outside.txt")
    try Data("o".utf8).write(to: outside)
    precondition(!BrowserDownloadFiles.isInside(outside.path, dir))
    precondition(!BrowserDownloadFiles.cleanupStaged(path: outside.path, saved: true, staging: dir))
    precondition(fm.fileExists(atPath: outside.path))
    let linked = dir.appending(path: "link.txt")
    try fm.createSymbolicLink(at: linked, withDestinationURL: outside)
    precondition(!BrowserDownloadFiles.isInside(linked.path, dir))
    precondition(!BrowserDownloadFiles.cleanupStaged(path: linked.path, saved: true, staging: dir))
    precondition(fm.fileExists(atPath: outside.path))
    let downloadsFolder = BrowserDownloadFiles.downloadsDirectory()
    precondition(!BrowserDownloadFiles.isInside(downloadsFolder.path, downloadsFolder))

    // Optional ~/Downloads copy collides safely with -1, -2 suffixes.
    let downloads = temp.appending(path: "Downloads")
    try fm.createDirectory(at: downloads, withIntermediateDirectories: true)
    let first = try BrowserDownloadFiles.copyToDownloads(path: outside.path, destination: downloads)
    let second = try BrowserDownloadFiles.copyToDownloads(path: outside.path, destination: downloads)
    precondition(first.lastPathComponent == "outside.txt" && second.lastPathComponent == "outside-1.txt")

    var settings = LinkSettings()
    settings.browserSaveToDownloads = true
    settings.browserHumanInput = true
    settings.browserTabPlacement = .window
    let decoded = try JSONDecoder().decode(LinkSettings.self, from: JSONEncoder().encode(settings))
    precondition(decoded.browserSaveToDownloads && decoded.browserHumanInput)
    precondition(decoded.browserTabPlacement == .window)
    precondition(!LinkSettings().browserHumanInput)
    precondition(LinkSettings().browserTabPlacement == .group)
    let oldPlacement = try JSONDecoder().decode(LinkSettings.self, from: Data(#"{"lend":true}"#.utf8))
    precondition(oldPlacement.browserTabPlacement == .group)
    let status = try JSONDecoder().decode(
      BrowserStatus.self,
      from: Data(#"{"paired":true,"downloadDir":"/tmp/d","downloadsReady":true}"#.utf8))
    precondition(status.downloadDir == "/tmp/d" && status.downloadsReady && status.downloadsError == nil)
    print("PASS browser downloads: 0700 staging, rename retry, TCC errors, cleanup and optional copy")
  }

  /// Local MCP servers (ticket 07): the fingerprint, the `mcpServers` import, environment values kept out of
  /// link.json and offers, and the runner relaying a real program's stdio.
  @MainActor static func mcpServerChecks() async throws {
    let server = McpServerConfig(
      key: "files-0a1b2c", name: "Files", command: "npx",
      arguments: ["-y", "@modelcontextprotocol/server-filesystem", "~/Scratch"], environment: ["DEBUG", "API_KEY"])
    // Pinned against Node: sha256(JSON.stringify) of the sorted-key object.
    precondition(server.fingerprint == "5ff80c3b0c94b05936a622bd2decf6834446ccdfd149dd5c0d2f34501cf5472f", server.fingerprint)
    var renamed = server
    renamed.name = "My files"
    renamed.enabled = false
    renamed.environment = ["API_KEY", "DEBUG"]
    precondition(renamed.fingerprint == server.fingerprint)
    for change in [{ (s: inout McpServerConfig) in s.arguments.append("--x") }, { $0.command = "node" },
                   { $0.workingDirectory = "/tmp" }, { $0.environment.append("TOKEN") }] {
      var changed = server
      change(&changed)
      precondition(changed.fingerprint != server.fingerprint)
    }
    precondition(McpServerConfig.validKey(server.key) && !McpServerConfig.validKey("Files") && !McpServerConfig.validKey(""))
    let key = McpServerConfig.newKey("GitHub (work) ✓", taken: [])
    precondition(McpServerConfig.validKey(key) && key.hasPrefix("github-work-"), key)

    let file = Data(#"""
      {"mcpServers": {
        "files": {"command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"]},
        "github": {"command": "docker", "args": ["run", "-i"], "env": {"GITHUB_TOKEN": "ghp_secret_value"}, "cwd": "~/src"},
        "remote": {"url": "https://mcp.example/sse"}
      }}
      """#.utf8)
    let imported = try McpImport.parse(file)
    precondition(imported.skipped == ["remote"] && imported.servers.map(\.server.name) == ["files", "github"])
    let github = imported.servers[1]
    precondition(github.server.environment == ["GITHUB_TOKEN"] && github.values == ["GITHUB_TOKEN": "ghp_secret_value"])
    precondition(github.server.workingDirectory == "~/src" && github.server.arguments == ["run", "-i"])
    precondition(Set(imported.servers.map(\.server.key)).count == 2 && imported.servers.allSatisfy { $0.server.valid })
    precondition((try? McpImport.parse(Data("[]".utf8))) == nil && (try? McpImport.parse(Data("{}".utf8))) == nil)
    let bare = try McpImport.parse(Data(#"{"x": {"command": "uvx", "args": ["mcp-server-time"]}}"#.utf8))
    precondition(bare.servers.first?.server.command == "uvx")

    var settings = LinkSettings()
    settings.mcpServers = imported.servers.map(\.server)
    let saved = String(decoding: try JSONEncoder().encode(settings), as: UTF8.self)
    let offered = LinkWire.text(LinkWire.offers(LinkWire.Offers(mcp: settings.mcpServers.map(\.offer))))
    for text in [saved, offered] { precondition(!text.contains("ghp_secret_value"), text) }
    precondition(!offered.contains("docker") && offered.contains(github.server.fingerprint))
    // An unreadable entry is dropped; the rest stay.
    let mixed = try JSONDecoder().decode(
      LinkSettings.self, from: Data(#"{"mcpServers":[{"key":"a","name":"A","command":"x"},{"name":"broken"}]}"#.utf8))
    precondition(mixed.mcpServers.map(\.key) == ["a"])
    let older = LinkStatus.decode(Data(#"{"state":"off","settings":{}}"#.utf8))
    precondition(older?.mcp == [] && older?.busy == 0)

    // The runner: a real program, its stdio relayed, stopped as a process group.
    precondition(McpLaunch.loginPath().contains("/usr/bin"))
    let cat = McpServerConfig(key: "cat", name: "Cat", command: "cat", environment: ["SECRET", "UNSET"])
    let launch = try McpLaunch.resolve(cat, path: "/usr/bin:/bin", values: ["SECRET": "s", "OTHER": "o"])
    precondition(launch.executable == "/bin/cat" && launch.directory == NSHomeDirectory())
    precondition(launch.environment["SECRET"] == "s" && launch.environment["OTHER"] == nil && launch.environment["UNSET"] == nil)
    precondition(launch.environment.keys.allSatisfy { !$0.hasPrefix("REI_") })
    for bad in [McpServerConfig(key: "x", name: "X", command: "no-such-program-rei"),
                McpServerConfig(key: "x", name: "X", command: "cat", workingDirectory: "/no/such/folder")] {
      precondition((try? McpLaunch.resolve(bad, path: "/usr/bin:/bin", values: [:])) == nil)
    }
    let folder = FileManager.default.temporaryDirectory.appending(path: "rei-mcp-check-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: folder) }
    let echoed = Echo()
    let process = try McpProcess.start(
      launch, log: McpLog(url: folder.appending(path: "mcp-cat.log")), output: { echoed.add($0) },
      exited: { code, _ in echoed.exit(code) })
    process.write(Data("{\"jsonrpc\":\"2.0\"}\n".utf8))
    try await until("echo") { echoed.text == "{\"jsonrpc\":\"2.0\"}\n" }
    process.stop()
    try await until("cat exit") { echoed.code != nil }
    precondition(kill(process.pid, 0) != 0, "the process group is gone")
    let failing = try McpLaunch.resolve(
      McpServerConfig(key: "sh", name: "Sh", command: "sh", arguments: ["-c", "echo starting >&2; echo 'bad config' >&2; exit 3"]),
      path: "/bin", values: [:])
    let log = McpLog(url: folder.appending(path: "mcp-sh.log"))
    let failed = Echo()
    _ = try McpProcess.start(failing, log: log, output: { failed.add($0) }, exited: { code, line in failed.exit(code, line) })
    try await until("sh exit") { failed.code != nil }
    precondition(failed.code == 3 && failed.line == "bad config", "\(String(describing: failed.code)) \(String(describing: failed.line))")
    try await until("log") { (try? String(contentsOf: folder.appending(path: "mcp-sh.log"), encoding: .utf8))?.contains("bad config") == true }
    // Rotation keeps the log and two older ones.
    let rotating = folder.appending(path: "mcp-r.log")
    for n in 1...4 {
      try Data(repeating: UInt8(48 + n), count: 10).write(to: rotating)
      McpLog.rotate(rotating)
    }
    let names = try FileManager.default.contentsOfDirectory(atPath: folder.path).filter { $0.hasPrefix("mcp-r") }.sorted()
    precondition(names == ["mcp-r.1.log", "mcp-r.2.log"], "\(names)")
    let newest = try String(contentsOf: folder.appending(path: "mcp-r.1.log"), encoding: .utf8)
    precondition(newest == String(repeating: "4", count: 10))
    print("PASS local MCP servers: fingerprint, import, secrets kept out, stdio relay, process groups and logs")
  }

  /// Folders and macOS Seatbelt sandbox (ticket 09): FolderConfig, LinkSettings round-trip, SandboxProfile escaping/rules/denials, and PiEnvFrameSniffer.
  @MainActor static func folderAndSandboxChecks() throws {
    precondition(FolderConfig.validKey("my-proj_1") && !FolderConfig.validKey("My Proj") && !FolderConfig.validKey(""))
    let genKey = FolderConfig.newKey("App (Work)!", taken: [])
    precondition(FolderConfig.validKey(genKey) && genKey.hasPrefix("app-work-"), genKey)

    let rw = FolderConfig(key: "proj-1", name: "Project", path: "/tmp/proj", readOnly: false)
    let ro = FolderConfig(key: "ref-1", name: "Reference", path: "/tmp/ref", readOnly: true)
    precondition(rw.valid && ro.valid)
    precondition(ro.offer == .object(["key": .string("ref-1"), "name": .string("Reference"), "path": .string("/tmp/ref"), "readOnly": .bool(true)]))

    var settings = LinkSettings()
    settings.lend = true
    settings.quitWithApp = true
    settings.foldersEnabled = true
    settings.folders = [rw, ro]
    settings.sandboxNetwork = true
    settings.extraReadable = ["/opt/custom"]
    let encoded = try JSONEncoder().encode(settings)
    let decoded = try JSONDecoder().decode(LinkSettings.self, from: encoded)
    precondition(decoded == settings && decoded.quitWithApp)
    precondition(!LinkSettings().quitWithApp)
    settings.stop()
    precondition(!settings.lend && !settings.browser && !settings.foldersEnabled && settings.quitWithApp)

    // Tolerant decoding: malformed folder drops, legacy settings get default buildCaches.
    let legacy = try JSONDecoder().decode(
      LinkSettings.self,
      from: Data(#"{"folders":[{"key":"ok","name":"OK","path":"/tmp/ok"},{"name":"broken"}]}"#.utf8)
    )
    precondition(
      legacy.folders.map(\.key) == ["ok"] && legacy.buildCaches == FolderDefaults.buildCaches && !legacy.quitWithApp)
    // Settings saved before cache defaults version 2 drop the old shared defaults; ~/.rustup stays readable.
    let beforeV2 = try JSONDecoder().decode(
      LinkSettings.self,
      from: Data(#"{"buildCaches":["~/.npm","~/.cache","~/Library/Caches","~/.cargo/registry","~/.rustup","~/.local/share/uv","~/go/pkg","~/custom"]}"#.utf8)
    )
    precondition(beforeV2.buildCaches == ["~/custom"] && beforeV2.extraReadable == ["~/.rustup"], "\(beforeV2)")
    let savedV2 = try JSONDecoder().decode(LinkSettings.self, from: JSONEncoder().encode(beforeV2))
    precondition(savedV2 == beforeV2)
    let chosenV2 = try JSONDecoder().decode(
      LinkSettings.self, from: Data(#"{"cacheDefaults":2,"buildCaches":["~/.npm"]}"#.utf8))
    precondition(chosenV2.buildCaches == ["~/.npm"] && chosenV2.extraReadable.isEmpty)
    let oldStatus = LinkStatus.decode(Data(#"{"state":"off","settings":{}}"#.utf8))
    precondition(oldStatus?.folderStatuses == [] && oldStatus?.workspaceActivity == [])

    // SandboxProfile generation: escaping, realpath, read-only deny, network toggle, denied paths absent.
    let tempRoot = FileManager.default.temporaryDirectory.appending(path: "rei-sb-unit-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: tempRoot) }
    let realTarget = tempRoot.appending(path: "real-proj")
    let symTarget = tempRoot.appending(path: "sym-proj")
    let weirdTarget = tempRoot.appending(path: #"weird"quote\slash"#)
    try FileManager.default.createDirectory(at: realTarget, withIntermediateDirectories: true)
    try FileManager.default.createDirectory(at: weirdTarget, withIntermediateDirectories: true)
    try FileManager.default.createSymbolicLink(at: symTarget, withDestinationURL: realTarget)

    let home = "/Users/example"
    let profileOff = SandboxProfile.generate(
      folders: [
        FolderConfig(key: "rw", name: "RW", path: symTarget.path, readOnly: false),
        FolderConfig(key: "ro", name: "RO", path: weirdTarget.path, readOnly: true),
      ],
      extraReadable: [
        "~/.ssh", "~/.gnupg", "~/.aws", "~/Library/Keychains", "~/Library/Mail",
        "~/Library/Messages", "~/Library/Cookies", "~/Library/Containers",
        "~/Library/Group Containers", "~/Library/Application Support/Rei",
        "~/Library/Application Support/Google/Chrome", "~", "~/Library", "/",
        "/opt/toolchain\n(allow file-read* (subpath \"/\"))",
      ],
      buildCaches: FolderDefaults.buildCaches + ["~/.ssh"],
      sandboxNetwork: false,
      piEnvBinary: "/Applications/Rei.app/Contents/Library/LoginItems/Rei Link.app/Contents/Helpers/pi-env",
      cacheRoot: home + "/Library/Caches/org.rei.link/sandbox",
      home: home,
      tempDir: tempRoot.path,
      user: "example"
    )
    let resolvedReal = SandboxProfile.resolve(symTarget.path)
    let resolvedWeird = SandboxProfile.resolve(weirdTarget.path)
    precondition(profileOff.contains("(allow file-read* file-write* file-map-executable (subpath \"\(resolvedReal)\"))"))
    precondition(profileOff.contains("(deny file-write* (subpath \"\(SandboxProfile.escape(resolvedWeird))\"))"))
    precondition(!profileOff.contains("(allow file-read* file-write* file-map-executable (subpath \"\(SandboxProfile.escape(resolvedWeird))\"))"))
    precondition(profileOff.contains(#"weird\"quote\\slash"#))
    precondition(!profileOff.contains("\n(allow file-read* (subpath \"/\"))"))
    precondition(!profileOff.contains("(allow network-outbound)"))
    precondition(!profileOff.contains("(allow network* (local unix-socket))"))

    // M01-2: resolvedPath round-trip and symlink swap exclusion.
    let pinnedFolder = FolderConfig(
      key: "pin-1", name: "Pinned", path: symTarget.path, readOnly: false, resolvedPath: SandboxProfile.resolve(realTarget.path))
    let pinnedRoundTrip = try JSONDecoder().decode(FolderConfig.self, from: JSONEncoder().encode(pinnedFolder))
    precondition(pinnedRoundTrip == pinnedFolder && !pinnedRoundTrip.pathChanged())
    let swappedFolder = FolderConfig(
      key: "swap-1", name: "Swapped", path: symTarget.path, readOnly: false, resolvedPath: "/nonexistent/other")
    precondition(swappedFolder.pathChanged())
    let swappedProfile = SandboxProfile.generate(
      folders: [swappedFolder], extraReadable: [], buildCaches: [], sandboxNetwork: false,
      piEnvBinary: "/bin/sh", cacheRoot: home + "/Library/Caches/org.rei.link/sandbox", home: home,
      tempDir: tempRoot.path, user: "example")
    precondition(!swappedProfile.contains("(subpath \"\(SandboxProfile.resolve(symTarget.path))\")"))

    // M01-9: sensitive locations, home, Library, drive root and parents of denied prefixes are refused.
    for bad in ["/", home, home + "/Library", home + "/.ssh", "/Users", home + "/Library/Application Support"] {
      precondition(FolderConfig.refusal(for: bad, home: home) != nil, "expected refusal for \(bad)")
    }
    precondition(FolderConfig.refusal(for: home + "/Projects/app", home: home) == nil)
    let refusedProfile = SandboxProfile.generate(
      folders: [FolderConfig(key: "home-1", name: "Home", path: home, readOnly: false)],
      extraReadable: [], buildCaches: [], sandboxNetwork: false, piEnvBinary: "/bin/sh",
      cacheRoot: home + "/Library/Caches/org.rei.link/sandbox", home: home, tempDir: tempRoot.path, user: "example")
    precondition(!refusedProfile.contains("(allow file-read* file-write* file-map-executable (subpath \"\(home)\"))"))

    // M01-1: git rules cover temp, private/tmp, cacheRoot and buildCaches, and writable folder roots forbid unlink.
    let resolvedTmp = SandboxProfile.resolve(tempRoot.path)
    precondition(profileOff.contains(SandboxProfile.gitRule(writableFolder: resolvedTmp)))
    precondition(profileOff.contains(SandboxProfile.gitRule(writableFolder: "/private/tmp")))
    precondition(profileOff.contains(SandboxProfile.gitRule(writableFolder: home + "/Library/Caches/org.rei.link/sandbox")))
    precondition(profileOff.contains("(deny file-write-unlink (literal \"\(SandboxProfile.escape(resolvedReal))\"))"))

    // M01-3: profile directory sits outside NSTemporaryDirectory(), and normal profiles pass inline via -p.
    let profileDir = SandboxProfile.profileDirectory(home: home)
    precondition(profileDir.path.hasPrefix(home + "/Library/Application Support/Rei/"))
    precondition(!profileDir.path.hasPrefix(FileManager.default.temporaryDirectory.path))
    let inlineArgs = try EnvStreams.sandboxArguments(profile: "(version 1)(allow default)", binary: "/bin/sh", token: "ab")
    precondition(inlineArgs.arguments.first == "-p" && inlineArgs.profileURL == nil)

    // Shared caches hold code that runs later with no sandbox: none is writable by default, the private root is.
    precondition(FolderDefaults.buildCaches.isEmpty)
    precondition(
      profileOff.contains(
        "(allow file-read* file-write* file-map-executable (subpath \"/Users/example/Library/Caches/org.rei.link/sandbox\"))"))
    for shared in ["/.npm", "/.cache\"", "/Library/Caches\"", "/.cargo", "/.rustup", "/.local/share/uv", "/go/pkg"] {
      precondition(!profileOff.contains(home + shared), "shared cache writable in profile: \(shared)")
    }
    let cacheEnv = SandboxProfile.cacheEnvironment(root: "/c")
    precondition(cacheEnv.values.allSatisfy { $0.hasPrefix("/c/") })
    for name in ["npm_config_cache", "XDG_CACHE_HOME", "UV_TOOL_DIR", "CARGO_HOME", "GOMODCACHE", "GOCACHE"] {
      precondition(cacheEnv[name] != nil, "missing cache variable \(name)")
    }

    // Git hooks, config and the .git entry stay read-only in writable folders (they run outside the sandbox later).
    precondition(profileOff.contains(SandboxProfile.gitRule(writableFolder: resolvedReal)))
    precondition(!profileOff.contains(SandboxProfile.gitRule(writableFolder: resolvedWeird)))
    let gitRules = profileOff.components(separatedBy: "\n").firstIndex { $0.hasPrefix("(deny file-write* (regex") }
    let lastAllow = profileOff.components(separatedBy: "\n").lastIndex {
      $0.hasPrefix("(allow file-") && $0.contains("(subpath \"\(resolvedReal)\")")
    }
    precondition(gitRules != nil && lastAllow != nil && gitRules! > lastAllow!, "git denials must follow the folder allows")
    precondition(SandboxProfile.regexEscape("/a.b (c)+[d]") == #"/a\.b \(c\)\+\[d\]"#)
    let gitPatterns = try SandboxProfile.gitPatterns(writableFolder: "/w/my.repo").map { try NSRegularExpression(pattern: $0) }
    func gitDenied(_ path: String) -> Bool {
      gitPatterns.contains { $0.firstMatch(in: path, range: NSRange(path.startIndex..., in: path)) != nil }
    }
    for path in [
      ".git", ".GIT", "sub/dir/.git", ".git/hooks", ".git/hooks/pre-push", ".Git/Hooks/post-checkout", ".git/config",
      ".git/config.lock", ".git/CONFIG", ".git/config.worktree", ".git/commondir", ".git/modules/lib/hooks/pre-commit",
      ".git/modules/a/b/config", ".git/worktrees/w/config.worktree", ".git/worktrees/w/commondir",
    ] {
      precondition(gitDenied("/w/my.repo/" + path), "git path left writable: \(path)")
    }
    for path in [
      ".git/HEAD", ".git/index", ".git/index.lock", ".git/objects/ab/cdef", ".git/refs/heads/main", ".git/FETCH_HEAD",
      ".git/logs/HEAD", "src/config", "hooks/pre-push", ".gitignore", ".github/workflows/ci.yml", "a.git/x",
    ] {
      precondition(!gitDenied("/w/my.repo/" + path), "git path wrongly denied: \(path)")
    }
    precondition(!gitDenied("/w/myXrepo/.git") && !gitDenied("/other/.git/config"))
    try sandboxRuntimeChecks(tempRoot: tempRoot)
    for forbidden in [
      ".ssh", ".gnupg", ".aws", "Keychains", "Library/Mail", "Library/Messages",
      "Library/Cookies", "Library/Containers", "Group Containers", "Application Support/Rei",
      "Google/Chrome",
    ] {
      precondition(!profileOff.contains(forbidden), "forbidden path leaked into profile: \(forbidden)")
    }

    let profileOn = SandboxProfile.generate(
      folders: [FolderConfig(key: "rw", name: "RW", path: resolvedReal, readOnly: false)],
      extraReadable: [],
      buildCaches: FolderDefaults.buildCaches,
      sandboxNetwork: true,
      piEnvBinary: "/usr/local/bin/pi-env",
      home: home,
      tempDir: tempRoot.path,
      user: "example"
    )
    precondition(profileOn.contains("(allow network-outbound (remote ip \"*:*\"))"))
    precondition(
      profileOn.contains("(allow network-outbound (remote unix-socket (literal \"/private/var/run/mDNSResponder\")))"))
    precondition(!profileOn.contains("(allow network-outbound)\n"))
    precondition(!profileOn.contains("(allow network* (local unix-socket))"))

    // PiEnvFrameSniffer: tracks active exec command and clears on result.
    let sniffer = PiEnvFrameSniffer(token: "abc123")
    func frame(type: UInt8, id: UInt32, json: String) -> Data {
      let body = Data(json.utf8)
      let len = UInt32(9 + body.count)
      var out = Data()
      for v in [len, UInt32(0), UInt32(0)] { _ = v }
      withUnsafeBytes(of: len.bigEndian) { out.append(contentsOf: $0) }
      out.append(type)
      withUnsafeBytes(of: id.bigEndian) { out.append(contentsOf: $0) }
      withUnsafeBytes(of: UInt32(body.count).bigEndian) { out.append(contentsOf: $0) }
      out.append(body)
      return out
    }
    let testFolder = FolderConfig(key: "app", name: "MyApp", path: resolvedReal)
    sniffer.feedStdin(frame(type: 1, id: 42, json: #"{"op":"exec","cwd":"\#(resolvedReal)/sub","command":"npm test"}"#))
    let active = sniffer.activeCommand(folders: [testFolder])
    precondition(active?.folder == "MyApp" && active?.command == "npm test")
    sniffer.feedStdout(Data("noise\nPI-ENV abc123\n".utf8))
    sniffer.feedStdout(frame(type: 2, id: 42, json: #"{"exitCode":0}"#))
    precondition(sniffer.activeCommand(folders: [testFolder]) == nil)
    print("PASS folders and Seatbelt sandbox: config, profile escaping/denials/network, and frame sniffer")
  }

  /// Runs `/bin/sh` under a generated profile: it loads, and Seatbelt enforces the git and shared-cache rules.
  static func sandboxRuntimeChecks(tempRoot: URL) throws {
    let files = FileManager.default
    func run(_ arguments: [String], in directory: URL) throws -> Int32 {
      let process = Process()
      process.executableURL = URL(fileURLWithPath: "/usr/bin/sandbox-exec")
      process.arguments = arguments
      process.currentDirectoryURL = directory
      process.standardInput = FileHandle.nullDevice
      process.standardOutput = FileHandle.nullDevice
      process.standardError = FileHandle.nullDevice
      try process.run()
      process.waitUntilExit()
      return process.terminationStatus
    }
    guard files.isExecutableFile(atPath: "/usr/bin/sandbox-exec"),
      try run(["-p", "(version 1)(allow default)", "/usr/bin/true"], in: tempRoot) == 0
    else {
      print("SKIP Seatbelt runtime check: sandbox-exec cannot start a sandbox here (already inside one?)")
      return
    }
    let lent = tempRoot.appending(path: "lent")
    try files.createDirectory(at: lent.appending(path: ".git/hooks"), withIntermediateDirectories: true)
    try Data("[core]\n".utf8).write(to: lent.appending(path: ".git/config"))
    let subRepo = lent.appending(path: "sub")
    try files.createDirectory(at: subRepo.appending(path: ".git/hooks"), withIntermediateDirectories: true)
    let cache = tempRoot.appending(path: "cache")
    let shared = files.homeDirectoryForCurrentUser.appending(path: "Library/Caches/rei-sandbox-check-\(UUID().uuidString)")
    let movedTarget = tempRoot.appending(path: "moved-sub-\(UUID().uuidString)")
    let tmpEvil = URL(fileURLWithPath: "/private/tmp/rei-sb-tmp-\(UUID().uuidString)")
    defer {
      try? files.removeItem(at: shared)
      try? files.removeItem(at: movedTarget)
      try? files.removeItem(at: tmpEvil)
    }
    let profileText = SandboxProfile.generate(
      folders: [FolderConfig(key: "lent", name: "Lent", path: lent.path)],
      extraReadable: [],
      buildCaches: [],
      sandboxNetwork: false,
      piEnvBinary: "/bin/sh",
      cacheRoot: cache.path
    )
    let profile = try SandboxProfile.writeTempFile(profileText)
    defer { try? files.removeItem(at: profile) }
    precondition(profile.path.hasPrefix(SandboxProfile.profileDirectory().path))
    precondition(!profile.path.hasPrefix(files.temporaryDirectory.path))
    func sandboxed(_ script: String, profilePath: String = profile.path) throws -> Bool {
      try run(["-f", profilePath, "/bin/sh", "-c", script], in: lent) == 0
    }
    let loads = try sandboxed("true")
    precondition(loads, "the generated Seatbelt profile does not load")
    for script in [
      "echo x > notes.txt",
      "echo x > sub/notes.txt",
      "echo ref > .git/HEAD",
      "mkdir -p .git/objects/ab && echo x > .git/objects/ab/cd",
      "mkdir -p '\(cache.path)/npm' && echo x > '\(cache.path)/npm/x'",
    ] {
      let wrote = try sandboxed(script)
      precondition(wrote, "the sandbox refused an allowed write: \(script)")
    }
    for script in [
      "echo x > .git/hooks/pre-push",
      "echo x >> .git/config",
      "echo x > .git/c2 && mv .git/c2 .git/config",
      "mkdir .git/h2 && echo x > .git/h2/pre-push && mv .git/h2 .git/hooks",
      "echo x > .git/commondir",
      "mkdir -p sub && mkdir sub/.GIT",
      "mkdir -p sub && echo 'gitdir: /tmp' > sub/.git",
      "mv sub '\(movedTarget.path)'",
      "mkdir -p '\(tmpEvil.path)/.git/hooks'",
      "cat '\(profile.path)' >/dev/null",
      "echo '(version 1)(allow default)' > '\(profile.path)'",
      "echo x > '\(shared.path)'",
    ] {
      let wrote = try sandboxed(script)
      precondition(!wrote, "the sandbox allowed a write it must refuse: \(script)")
    }
    precondition(!files.fileExists(atPath: lent.appending(path: ".git/hooks/pre-push").path))
    precondition(!files.fileExists(atPath: movedTarget.path))
    precondition(files.fileExists(atPath: subRepo.path))
    let config = try String(contentsOf: lent.appending(path: ".git/config"), encoding: .utf8)
    precondition(config == "[core]\n", "the sandbox changed .git/config")

    // M01-8 runtime: with sandboxNetwork on, a sandboxed process still cannot connect to an arbitrary Unix socket.
    let netProfile = try SandboxProfile.writeTempFile(
      SandboxProfile.generate(
        folders: [FolderConfig(key: "lent", name: "Lent", path: lent.path)],
        extraReadable: [],
        buildCaches: [],
        sandboxNetwork: true,
        piEnvBinary: "/bin/sh",
        cacheRoot: cache.path
      ))
    defer { try? files.removeItem(at: netProfile) }
    let sockPath = "/tmp/rei-sb-\(UUID().uuidString.prefix(8)).sock"
    defer { try? files.removeItem(atPath: sockPath) }
    let sockFD = socket(AF_UNIX, SOCK_STREAM, 0)
    precondition(sockFD >= 0)
    defer { close(sockFD) }
    var addr = sockaddr_un()
    addr.sun_family = sa_family_t(AF_UNIX)
    let sockBytes = Array(sockPath.utf8CString)
    precondition(sockBytes.count <= MemoryLayout.size(ofValue: addr.sun_path))
    withUnsafeMutableBytes(of: &addr.sun_path) { raw in
      raw.copyBytes(from: sockBytes.map { UInt8(bitPattern: $0) })
    }
    let bindOK = withUnsafePointer(to: &addr) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
        bind(sockFD, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
      }
    }
    precondition(bindOK == 0 && listen(sockFD, 1) == 0)
    let connectedOff = try sandboxed(
      "python3 -c 'import socket,sys; s=socket.socket(socket.AF_UNIX); s.connect(sys.argv[1])' '\(sockPath)'"
    )
    precondition(!connectedOff, "sandbox with network off allowed connecting to an arbitrary Unix socket")
    let connectedOn = try sandboxed(
      "python3 -c 'import socket,sys; s=socket.socket(socket.AF_UNIX); s.connect(sys.argv[1])' '\(sockPath)'",
      profilePath: netProfile.path
    )
    precondition(!connectedOn, "sandboxNetwork allowed connecting to an arbitrary Unix socket")
    let ownSock = lent.appending(path: "o.sock").path
    if ownSock.utf8.count < 100 {
      defer { try? files.removeItem(atPath: ownSock) }
      let ownOK = try sandboxed(
        "python3 -c 'import socket,sys; p=sys.argv[1]; s=socket.socket(socket.AF_UNIX); s.bind(p); s.listen(1); c=socket.socket(socket.AF_UNIX); c.connect(p)' '\(ownSock)'"
      )
      precondition(ownOK, "sandbox refused a Unix socket inside the lent folder")
    } else {
      let pairOK = try sandboxed(
        "python3 -c 'import socket; a,b=socket.socketpair(socket.AF_UNIX); a.send(b\"x\"); assert b.recv(1)==b\"x\"'"
      )
      precondition(pairOK, "sandbox refused socketpair(AF_UNIX)")
    }
    print("PASS Seatbelt runtime: profile loads, git/move/profile/unix-socket rules hold, shared caches stay closed")
  }

  @MainActor static func workspacePaginationChecks() async throws {
    let queue = DispatchQueue(label: "rei.checks.pagination")
    let listener = try NWListener(using: .tcp, on: .any)
    listener.newConnectionHandler = { connection in
      connection.start(queue: queue)
      connection.receive(minimumIncompleteLength: 1, maximumLength: 8192) { data, _, _, _ in
        let request = data.map { String(decoding: $0, as: UTF8.self) } ?? ""
        let firstLine = request.split(separator: "\r\n").first.map(String.init) ?? ""
        let (status, body): (String, String) =
          if firstLine.contains("before=c2") {
            ("200 OK", #"{"items":[{"id":"m1","sessionId":"s","role":"user","runId":null,"status":"complete","text":"Earlier","createdAt":1}],"before":"c1"}"#)
          } else if firstLine.contains("before=c1") {
            ("200 OK", #"{"items":[{"id":"m0","sessionId":"s","role":"user","runId":null,"status":"complete","text":"Stuck","createdAt":1}],"before":"c1"}"#)
          } else {
            ("500 Internal Server Error", #"{"error":{"message":"Transcript failed"}}"#)
          }
        let header =
          "HTTP/1.1 \(status)\r\nContent-Type: application/json\r\nContent-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n"
        connection.send(
          content: Data((header + body).utf8),
          completion: .contentProcessed { _ in connection.cancel() }
        )
      }
    }
    let port: UInt16 = try await withCheckedThrowingContinuation { continuation in
      final class Once: @unchecked Sendable {
        var resumed = false
      }
      let once = Once()
      listener.stateUpdateHandler = { state in
        guard !once.resumed else { return }
        switch state {
        case .ready:
          once.resumed = true
          continuation.resume(returning: listener.port?.rawValue ?? 0)
        case .failed(let error):
          once.resumed = true
          continuation.resume(throwing: error)
        default: break
        }
      }
      listener.start(queue: queue)
    }
    defer { listener.cancel() }

    let api = try API("http://127.0.0.1:\(port)")
    let directory = try JSONDecoder().decode(
      Directory.self,
      from: Data(#"{"agents":[{"id":"a1","name":"Dot","homeSessionId":"s1"}],"companion":{"agentId":"a1"}}"#.utf8)
    )
    let chat = try JSONDecoder().decode(
      Chat.self,
      from: Data(#"{"id":"s1","agentId":"a1","origin":"user","pinned":false,"title":"Chat","status":"idle","preview":"","parentSessionId":null,"forkedFrom":null,"depth":0,"profile":"standard","taint":[],"pendingApprovals":0,"unread":0,"browser":null,"createdAt":1,"updatedAt":1}"#.utf8)
    )
    let workspace = Workspace(api: api, directory: directory, chats: [chat])
    workspace.selection = "s1"
    workspace.cursor = "c2"

    var sawOldCountInsideCallback = false
    await workspace.older {
      sawOldCountInsideCallback = workspace.history.isEmpty
    }
    precondition(sawOldCountInsideCallback, "beforeInsert should run before history mutation")
    precondition(workspace.history.map(\.id) == ["m1"] && workspace.cursor == "c1" && workspace.historyError == nil)

    // Stuck cursor (page.before == before) clears cursor instead of looping.
    await workspace.older()
    precondition(workspace.history.map(\.id) == ["m0", "m1"] && workspace.cursor == nil)

    // Failure records historyError, and retrying clears it on success; switching chats resets historyError.
    workspace.cursor = "err"
    await workspace.older()
    precondition(workspace.historyError == "Transcript failed" && !workspace.loadingHistory)

    workspace.cursor = "c2"
    await workspace.older()
    precondition(workspace.historyError == nil && workspace.cursor == "c1")

    workspace.cursor = "err"
    await workspace.older()
    precondition(workspace.historyError != nil)
    workspace.selection = "s2"
    precondition(workspace.historyError == nil && workspace.history.isEmpty && workspace.cursor == nil)
    print("PASS workspace pagination: beforeInsert ordering, stuck-cursor guard, and error recovery")
  }

  @MainActor static func workspaceAgentOrderChecks() throws {
    let api = try API("http://127.0.0.1:8787")
    let directory = try JSONDecoder().decode(
      Directory.self,
      from: Data(
        #"{"agents":[{"id":"a1","name":"One","homeSessionId":"s1"},{"id":"a2","name":"Two","homeSessionId":"s2"},{"id":"a3","name":"Three","homeSessionId":"s3"}],"companion":{"agentId":"a1"}}"#
          .utf8)
    )
    let workspace = Workspace(api: api, directory: directory, chats: [])

    workspace.update([
      "type": "agent.upserted",
      "agent": ["id": "a1", "name": "One Renamed", "homeSessionId": "s1", "model": "gpt-test"],
    ])
    precondition(workspace.agents.map(\.id) == ["a1", "a2", "a3"])
    precondition(workspace.agents[0].name == "One Renamed" && workspace.agents[0].model == "gpt-test")

    workspace.update([
      "type": "agent.upserted",
      "agent": ["id": "a2", "name": "Two Updated", "homeSessionId": "s2"],
    ])
    precondition(workspace.agents.map(\.id) == ["a1", "a2", "a3"])
    precondition(workspace.agents[1].name == "Two Updated")

    workspace.update([
      "type": "agent.upserted",
      "agent": ["id": "a4", "name": "Four", "homeSessionId": "s4"],
    ])
    precondition(workspace.agents.map(\.id) == ["a1", "a2", "a3", "a4"])
    print("PASS workspace agent upsert: updates keep order and new agents append")
  }

  static func markdownEmbedChecks() {
    // Valid Library file references (unpinned and pinned).
    let plain = MarkdownBlock.segments("![計算された朝 - lyrics.txt](file:fl_123)")
    precondition(
      plain == [.embed(MarkdownEmbed(alt: "計算された朝 - lyrics.txt", url: "file:fl_123", fileID: "fl_123", versionID: nil))],
      "Expected single Library file embed, got \(plain)")
    let pinned = MarkdownBlock.segments("![Cut](file:fl_123@fv_456)")
    precondition(
      pinned == [.embed(MarkdownEmbed(alt: "Cut", url: "file:fl_123@fv_456", fileID: "fl_123", versionID: "fv_456"))],
      "Expected pinned Library file embed, got \(pinned)")

    // Preserves order across text, file embeds and web images.
    let ordered = MarkdownBlock.segments("Intro\n![Video](file:fl_1)\nMiddle\n![Web](https://example.com/a.png)\nOutro")
    precondition(
      ordered == [
        .text("Intro"),
        .embed(MarkdownEmbed(alt: "Video", url: "file:fl_1", fileID: "fl_1", versionID: nil)),
        .text("Middle"),
        .embed(MarkdownEmbed(alt: "Web", url: "https://example.com/a.png", fileID: nil, versionID: nil)),
        .text("Outro"),
      ], "Expected ordered segments, got \(ordered)")

    // Skips inline code spans (including multi-backtick fences) and backslash escapes.
    let inCode = MarkdownBlock.segments("Use `![Video](file:fl_1)` or ``![Audio](file:fl_2)`` here.")
    precondition(inCode == [.text("Use `![Video](file:fl_1)` or ``![Audio](file:fl_2)`` here.")], "Code span leaked: \(inCode)")
    let escaped = MarkdownBlock.segments(#"Literal \![Video](file:fl_1) text"#)
    precondition(escaped == [.text(#"Literal \![Video](file:fl_1) text"#)], "Escaped embed leaked: \(escaped)")

    // Rejects invalid Library URIs (fragments, traversal, empty ids) so they never render broken media.
    for invalid in ["![Bad](file:fl_1#x)", "![Bad](file:../etc)", "![Bad](file:)", "![Bad](javascript:alert(1))"] {
      let parsed = MarkdownBlock.segments(invalid)
      precondition(parsed == [.text(invalid)], "Invalid embed parsed: \(invalid) -> \(parsed)")
    }
    print("PASS Markdown inline file and image embed parsing")
  }

  @MainActor static func until(_ what: String = "", _ done: () -> Bool) async throws {
    for _ in 0..<100 {
      if done() { return }
      try await Task.sleep(for: .milliseconds(50))
    }
    throw ClientError.server("Timed out: \(what)")
  }
}

/// What a test program sent back, from the runner's queues.
final class Echo: @unchecked Sendable {
  private let lock = NSLock()
  private var data = Data()
  private var exitCode: Int32?
  private var lastLine: String?

  func add(_ more: Data) { lock.withLock { data.append(more) } }
  func exit(_ code: Int32, _ line: String? = nil) { lock.withLock { (exitCode, lastLine) = (code, line) } }
  var text: String { lock.withLock { String(decoding: data, as: UTF8.self) } }
  var code: Int32? { lock.withLock { exitCode } }
  var line: String? { lock.withLock { lastLine } }
}

/// The sample answers in packages/protocol/fixtures/responses.json, which the server checks against the contract,
/// decoded with the generated models the settings pages and Space detail read. Each name has a full and a minimal answer.
/// Then the answers each supported older server sends (packages/protocol/fixtures/servers/<version>/responses.json),
/// which must decode with the same models (docs/contract.md#changing-the-contract).
extension Checks {
  static func responseFixtureChecks() throws {
    func model<T: Decodable>(_ name: String, _ type: T.Type) -> (String, (Value) throws -> Void) {
      (name, { _ = try $0.decoded(type) })
    }
    let models: [(String, (Value) throws -> Void)] = [
      model("MemoryOverview", APIModels.MemoryOverview.self),
      model("MemoryChange", APIModels.MemoryChange.self),
      model("MemoryExtractionSettings", APIModels.MemoryExtractionSettings.self),
      model("IndexStatus", APIModels.IndexStatus.self),
      model("MemorySetupSettings", APIModels.MemorySetupSettings.self),
      model("Grant", APIModels.Grant.self),
      model("SandboxNetworkSettings", APIModels.SandboxNetworkSettings.self),
      model("Trigger", APIModels.Trigger.self),
      model("TriggerRunSummary", APIModels.TriggerRunSummary.self),
      model("EventSource", APIModels.EventSource.self),
      model("UsageReport", APIModels.UsageReport.self),
      model("TopSessionsUsage", APIModels.TopSessionsUsage.self),
      model("GatewayUsage", APIModels.GatewayUsage.self),
      model("UsageCallerSummary", APIModels.UsageCallerSummary.self),
      model("ModelSettings", APIModels.ModelSettings.self),
      model("ModelCatalog", APIModels.ModelCatalog.self),
      model("ProviderConnection", APIModels.ProviderConnection.self),
      model("EmbeddingSetupSettings", APIModels.EmbeddingSetupSettings.self),
      model("OpenAiOAuthStatus", APIModels.OpenAiOAuthStatus.self),
      model("SpaceDetail", APIModels.SpaceDetail.self),
    ]
    let fixtures = try JSONDecoder().decode(
      Value.self, from: Data(contentsOf: URL(fileURLWithPath: "../../packages/protocol/fixtures/responses.json")))
    for (name, decode) in models {
      let examples = fixtures[name].list
      guard examples.count == 2 else { throw ClientError.server("Response fixture \(name) needs a full and a minimal answer") }
      for (index, example) in examples.enumerated() {
        do { try decode(example) } catch {
          throw ClientError.server("Response fixture \(name)[\(index)] does not decode: \(error)")
        }
      }
      // An answer without a field the contract requires must not decode. A required field that may be null decodes
      // as nil when missing, so the check drops a field the minimal answer gives a value.
      if case .object(var fields) = examples[1], let required = fields.keys.sorted().first(where: { fields[$0] != .null }) {
        fields[required] = nil
        if (try? decode(.object(fields))) != nil {
          throw ClientError.server("Response fixture \(name) decodes without \(required)")
        }
      }
    }
    let named = fixtures.fields.keys.filter { !$0.hasPrefix("_") }
    guard models.count == named.count else {
      throw ClientError.server("Response fixtures has \(named.count) answers but the Mac checks decode \(models.count)")
    }
    print("PASS \(models.count) response fixtures decode with the generated models")

    let decoders = Dictionary(uniqueKeysWithValues: models)
    let servers = "../../packages/protocol/fixtures/servers"
    let versions = try FileManager.default.contentsOfDirectory(atPath: servers).sorted().filter {
      FileManager.default.fileExists(atPath: "\(servers)/\($0)/responses.json")
    }
    // None while no released server speaks a supported protocol (fixtures/servers/README.md).
    guard !versions.isEmpty else {
      print("SKIP no supported older server answers in \(servers)")
      return
    }
    var older = 0
    for version in versions {
      let answers = try JSONDecoder().decode(
        Value.self, from: Data(contentsOf: URL(fileURLWithPath: "\(servers)/\(version)/responses.json")))
      for name in answers.fields.keys.sorted() where !name.hasPrefix("_") {
        guard let decode = decoders[name] else { throw ClientError.server("Server \(version) answer \(name) has no model") }
        for (index, example) in answers[name].list.enumerated() {
          do { try decode(example) } catch {
            throw ClientError.server("Server \(version) answer \(name)[\(index)] does not decode: \(error)")
          }
          older += 1
        }
      }
    }
    print("PASS \(older) answers from \(versions.count) older server(s) decode with the generated models")
  }
}

/// Offline checks for Rei Buddy: state resolution, perching geometry, bot rig metadata, shortcuts, and Workspace signals.
extension Checks {
  @MainActor
  static func buddyChecks() throws {
    // 1. BuddyState: all 8 moods and tool prop mappings.
    var input = BuddyStateInput()
    let idle = BuddyState.resolve(input)
    guard idle.mood == .idle && idle.prop == .none && idle.badgeCount == 0 else {
      throw ClientError.server("Expected idle state, got \(idle)")
    }

    input.isSnoozed = true
    let sleeping = BuddyState.resolve(input)
    guard sleeping.mood == .sleeping else {
      throw ClientError.server("Expected sleeping state when snoozed, got \(sleeping)")
    }

    // Idle nap threshold.
    input.isSnoozed = false
    input.sleepThresholdSeconds = 300
    input.secondsSinceActivity = 300
    guard BuddyState.resolve(input).mood == .sleeping else {
      throw ClientError.server("Expected sleeping state at sleep threshold")
    }

    // Needs-you wakes from sleep and sets badgeCount.
    input.pendingApprovals = 2
    input.pendingTakeovers = 1
    let needs = BuddyState.resolve(input)
    guard needs.mood == .needsYou && needs.badgeCount == 3 else {
      throw ClientError.server("Expected needsYou with badge 3, got \(needs)")
    }

    // Dragging over has highest priority even over needsYou.
    input.isDraggingOver = true
    let dragging = BuddyState.resolve(input)
    guard dragging.mood == .attentive && dragging.badgeCount == 3 else {
      throw ClientError.server("Expected attentive drag state, got \(dragging)")
    }

    // Working / thinking / props.
    input = BuddyStateInput(activeFeedBusy: true)
    let thinking = BuddyState.resolve(input)
    guard thinking.mood == .thinking && thinking.prop == .none else {
      throw ClientError.server("Expected thinking state, got \(thinking)")
    }

    let writing = BuddyState.resolve(BuddyStateInput(activeFeedBusy: true, activeFeedStreamingText: true))
    guard writing.mood == .working && writing.prop == .writing else {
      throw ClientError.server("Expected writing prop, got \(writing)")
    }

    let browsing = BuddyState.resolve(BuddyStateInput(activeFeedBusy: true, activeBrowserHost: "example.com"))
    guard browsing.mood == .working && browsing.prop == .browsing && browsing.statusLabel.contains("example.com") else {
      throw ClientError.server("Expected browsing prop, got \(browsing)")
    }

    let coding = BuddyState.resolve(BuddyStateInput(linkBusy: true, linkFoldersActive: true))
    guard coding.mood == .working && coding.prop == .coding else {
      throw ClientError.server("Expected coding prop, got \(coding)")
    }

    let reading = BuddyState.resolve(BuddyStateInput(runningSessions: 2))
    guard reading.mood == .working && reading.prop == .reading else {
      throw ClientError.server("Expected reading prop, got \(reading)")
    }

    let openCard = BuddyState.resolve(BuddyStateInput(isCardOpen: true))
    guard openCard.mood == .attentive else {
      throw ClientError.server("Expected attentive when card open, got \(openCard)")
    }

    let err = BuddyState.resolve(BuddyStateInput(recentCompletionFailed: true, secondsSinceCompletion: 1.0))
    guard err.mood == .error else {
      throw ClientError.server("Expected error state on recent failure, got \(err)")
    }

    let happy = BuddyState.resolve(BuddyStateInput(recentCompletionSucceeded: true, secondsSinceCompletion: 1.0))
    guard happy.mood == .happy else {
      throw ClientError.server("Expected happy state on recent success, got \(happy)")
    }

    // 2. BuddyPerchEngine: coordinate flip, titlebar placement, fullscreen, card flipping, display clamp.
    let flipped = BuddyPerchEngine.quartzToAppKit(CGRect(x: 100, y: 50, width: 800, height: 600), primaryHeight: 1080)
    guard flipped == CGRect(x: 100, y: 430, width: 800, height: 600) else {
      throw ClientError.server("Unexpected quartzToAppKit rect: \(flipped)")
    }

    let primary = ScreenBox(frame: CGRect(x: 0, y: 0, width: 1440, height: 900), visibleFrame: CGRect(x: 0, y: 50, width: 1440, height: 825))
    let secondary = ScreenBox(frame: CGRect(x: 1440, y: 0, width: 1920, height: 1080), visibleFrame: CGRect(x: 1440, y: 0, width: 1920, height: 1055))
    let spriteSize = CGSize(width: 78, height: 78)

    // Standard window perched on top-right clearing traffic lights.
    let normalWin = WindowCandidate(ownerPID: 42, layer: 0, alpha: 1, frame: CGRect(x: 200, y: 120, width: 900, height: 600))
    let selfWin = WindowCandidate(ownerPID: 99, layer: 0, alpha: 1, frame: CGRect(x: 0, y: 0, width: 1440, height: 900))
    let tinyWin = WindowCandidate(ownerPID: 42, layer: 0, alpha: 1, frame: CGRect(x: 100, y: 100, width: 80, height: 40))
    let perched = BuddyPerchEngine.activeWindowPerch(
      windows: [selfWin, tinyWin, normalWin],
      frontmostPID: 42,
      selfPID: 99,
      screens: [primary, secondary],
      spriteSize: spriteSize,
      hideInFullscreen: true
    )
    guard case .point(let pt) = perched,
      pt.x >= normalWin.frame.minX + BuddyPerchEngine.trafficLightClearance,
      pt.x + spriteSize.width <= normalWin.frame.maxX
    else {
      throw ClientError.server("Unexpected activeWindowPerch result: \(perched)")
    }

    // Fullscreen window hides when enabled, falls back to corner when disabled.
    let fullWin = WindowCandidate(ownerPID: 55, layer: 0, alpha: 1, frame: primary.frame)
    let hiddenResult = BuddyPerchEngine.activeWindowPerch(
      windows: [fullWin], frontmostPID: 55, selfPID: 99, screens: [primary], spriteSize: spriteSize, hideInFullscreen: true
    )
    guard hiddenResult == .hiddenForFullscreen else {
      throw ClientError.server("Expected hiddenForFullscreen, got \(hiddenResult)")
    }
    let fallbackResult = BuddyPerchEngine.activeWindowPerch(
      windows: [fullWin], frontmostPID: 55, selfPID: 99, screens: [primary], spriteSize: spriteSize, hideInFullscreen: false
    )
    guard case .point = fallbackResult else {
      throw ClientError.server("Expected corner fallback for fullscreen, got \(fallbackResult)")
    }

    // Card frame clamps and flips near all four screen edges.
    let cardSize = CGSize(width: 368, height: 320)
    for spriteOrigin in [
      CGPoint(x: 4, y: 54),
      CGPoint(x: 1350, y: 54),
      CGPoint(x: 4, y: 780),
      CGPoint(x: 1350, y: 780),
    ] {
      let frame = BuddyPerchEngine.cardFrame(
        anchoredTo: CGRect(origin: spriteOrigin, size: spriteSize),
        cardSize: cardSize,
        in: primary.visibleFrame
      )
      guard primary.visibleFrame.contains(frame) else {
        throw ClientError.server("Card frame \(frame) escaped visibleFrame \(primary.visibleFrame) for sprite \(spriteOrigin)")
      }
    }

    // Clamping recovers pinned point from unplugged display.
    let recovered = BuddyPerchEngine.clamp(CGPoint(x: 2400, y: 500), size: spriteSize, to: [primary])
    guard primary.visibleFrame.contains(CGRect(origin: recovered, size: spriteSize)) else {
      throw ClientError.server("Recovered point \(recovered) outside primary screen")
    }

    // 3. BuddyPose: every BotArt bot has matching rig metadata and eye indices.
    for (id, shapes) in BotArt.shapes {
      guard let rig = BuddyPose.rigs[id] else {
        throw ClientError.server("Missing BuddyPose rig for bot \(id)")
      }
      guard rig.parts.count == shapes.count else {
        throw ClientError.server("Bot \(id) rig parts count \(rig.parts.count) != shapes count \(shapes.count)")
      }
      for (index, shape) in shapes.enumerated() {
        let partIsEye = rig.parts[index] == .eyes
        guard partIsEye == shape.eye else {
          throw ClientError.server("Bot \(id) shape \(index) eye mismatch: rig=\(partIsEye) art=\(shape.eye)")
        }
      }
      let eyes = BuddyPose.eyes(for: id)
      guard !eyes.isEmpty, eyes.allSatisfy({ $0.rx > 0 && $0.ry > 0 }) else {
        throw ClientError.server("Bot \(id) has invalid extracted eyes: \(eyes)")
      }
    }

    // 4. BuddyShortcut formatting & Codable round-trip.
    guard BuddyShortcut.summon.label == "⌥Space", BuddyShortcut.toggleVisibility.label == "⌥⌘B" else {
      throw ClientError.server("Unexpected shortcut labels: \(BuddyShortcut.summon.label), \(BuddyShortcut.toggleVisibility.label)")
    }
    let encodedShortcut = try JSONEncoder().encode(BuddyShortcut.summon)
    let decodedShortcut = try JSONDecoder().decode(BuddyShortcut.self, from: encodedShortcut)
    guard decodedShortcut == BuddyShortcut.summon else {
      throw ClientError.server("BuddyShortcut Codable round-trip failed")
    }

    // 5. Workspace signals: approval.upserted & session.upserted lastCompletion.
    let api = try API("http://127.0.0.1:8787")
    let dirJSON = #"{"agents":[{"id":"a1","name":"Rei","homeSessionId":"h1","model":"m1"}],"companion":{"agentId":"a1"}}"#
    let directory = try JSONDecoder().decode(Directory.self, from: Data(dirJSON.utf8))
    let ws = Workspace(api: api, directory: directory, chats: [])
    guard ws.companionAgentID == "a1" && ws.companionAgent?.id == "a1" else {
      throw ClientError.server("Companion agent mismatch")
    }

    let pendingApproval: Value = [
      "type": "approval.upserted",
      "approval": [
        "id": "ap1", "number": .number(1), "sessionId": "h1", "sessionTitle": "Home", "agentId": "a1",
        "tool": "mail", "connector": "mail", "operation": "send", "actionClass": "send",
        "summary": "Send email", "argsPreview": "{}", "taint": .array([]), "lengths": .array(["once"]),
        "status": "pending", "createdAt": .number(1), "expiresAt": .number(9999),
      ],
    ]
    ws.update(pendingApproval)
    guard ws.pendingApprovals.count == 1 && ws.pendingApprovals[0].id == "ap1" else {
      throw ClientError.server("Expected pending approval ap1, got \(ws.pendingApprovals.map(\.id))")
    }
    var decidedApproval = pendingApproval
    decidedApproval["approval"]["status"] = "approved"
    ws.update(decidedApproval)
    guard ws.pendingApprovals.isEmpty else {
      throw ClientError.server("Expected decided approval removed")
    }

    let runningSession: Value = [
      "type": "session.upserted",
      "session": [
        "id": "s1", "agentId": "a1", "origin": "chat", "pinned": .bool(false), "title": "Work", "status": "running",
        "preview": "", "parentSessionId": .null, "forkedFrom": .null, "depth": .number(0), "profile": "standard",
        "taint": .array([]), "pendingApprovals": .number(0), "unread": .number(0), "browser": .null,
        "createdAt": .number(1), "updatedAt": .number(1),
      ],
    ]
    ws.update(runningSession)
    guard ws.runningSessionCount == 1 else {
      throw ClientError.server("Expected 1 running session")
    }
    var completedSession = runningSession
    completedSession["session"]["status"] = "idle"
    ws.update(completedSession)
    guard ws.runningSessionCount == 0, let completion = ws.lastCompletion,
      completion.sessionId == "s1" && !completion.failed
    else {
      throw ClientError.server("Expected lastCompletion for s1")
    }

    // 6. BuddyAgentSelection: agent fallback, main chat resolution, and menu badges.
    let agentDirJSON = #"{"agents":[{"id":"a1","name":"Rei","homeSessionId":"h1"},{"id":"a2","name":"Milo","homeSessionId":"h2"}],"companion":{"agentId":"a1"}}"#
    let agentDir = try JSONDecoder().decode(Directory.self, from: Data(agentDirJSON.utf8))
    let agentA1 = agentDir.agents[0]
    let agentA2 = agentDir.agents[1]

    guard BuddyAgentSelection.resolveAgent(selectedAgentID: nil, companionAgentID: "a1", agents: agentDir.agents)?.id == "a1"
      && BuddyAgentSelection.mainSessionID(for: agentA1) == "h1"
    else {
      throw ClientError.server("Expected nil selection to resolve to companion a1 / h1")
    }
    guard BuddyAgentSelection.resolveAgent(selectedAgentID: "a2", companionAgentID: "a1", agents: agentDir.agents)?.id == "a2"
      && BuddyAgentSelection.mainSessionID(for: agentA2) == "h2"
    else {
      throw ClientError.server("Expected selected a2 to resolve to a2 / h2")
    }
    guard BuddyAgentSelection.resolveAgent(selectedAgentID: "deleted", companionAgentID: "a1", agents: agentDir.agents)?.id == "a1" else {
      throw ClientError.server("Expected deleted selection to fall back to companion a1")
    }
    guard BuddyAgentSelection.resolveAgent(selectedAgentID: nil, companionAgentID: "missing", agents: agentDir.agents)?.id == "a1" else {
      throw ClientError.server("Expected missing companion to fall back to first agent a1")
    }
    let emptyHomeAgent = try JSONDecoder().decode(
      Agent.self, from: Data(#"{"id":"a3","name":"Empty","homeSessionId":""}"#.utf8))
    guard BuddyAgentSelection.mainSessionID(for: nil) == nil
      && BuddyAgentSelection.mainSessionID(for: emptyHomeAgent) == nil
    else {
      throw ClientError.server("Expected nil mainSessionID for nil agent or empty homeSessionId")
    }

    func decodeHomeChat(pendingApprovals: Int = 0, unread: Int = 0, browser: String = "null") throws -> Chat {
      let json =
        #"{"id":"h1","agentId":"a1","origin":"home","pinned":false,"title":"","status":"idle","preview":"","parentSessionId":null,"forkedFrom":null,"depth":0,"profile":"standard","taint":[],"pendingApprovals":\#(pendingApprovals),"unread":\#(unread),"browser":\#(browser),"createdAt":1,"updatedAt":1}"#
      return try JSONDecoder().decode(Chat.self, from: Data(json.utf8))
    }
    let idleHome = try decodeHomeChat()
    let unreadHome = try decodeHomeChat(unread: 2)
    let approvalHome = try decodeHomeChat(pendingApprovals: 1, unread: 2)
    let takeoverHome = try decodeHomeChat(
      browser: #"{"url":"https://example.com","title":"Example","takeover":{"id":"t1","sessionId":"h1","requestedBy":"agent","status":"pending","createdAt":1}}"#)

    guard BuddyAgentSelection.agentMenuTitle(agent: agentA1, homeChat: nil) == "Rei"
      && BuddyAgentSelection.agentMenuTitle(agent: agentA1, homeChat: idleHome) == "Rei"
      && BuddyAgentSelection.agentMenuTitle(agent: agentA1, homeChat: unreadHome) == "Rei •"
      && BuddyAgentSelection.agentMenuTitle(agent: agentA1, homeChat: approvalHome) == "Rei (Needs you)"
      && BuddyAgentSelection.agentMenuTitle(agent: agentA1, homeChat: takeoverHome) == "Rei (Needs you)"
    else {
      throw ClientError.server("Unexpected BuddyAgentSelection.agentMenuTitle results")
    }

    print("PASS buddy state, perch engine, bot poses, shortcuts and workspace signals")
  }
}

/// The health answer decides whether this app and a server can work together (docs/contract.md#versions).
extension Checks {
  @MainActor static func apiAndSSEChecks() async throws {
    // M01-4: SSELineSplitter splits only on CR/LF and preserves U+2028, U+2029, U+0085.
    var splitter = SSELineSplitter()
    let sample = "data: a\u{2028}b\u{2029}c\u{0085}d\r\ndata: second\rdata: third\ntail"
    var lines: [String] = []
    for byte in sample.utf8 {
      if let line = splitter.feed(byte) { lines.append(line) }
    }
    if let tail = splitter.finish() { lines.append(tail) }
    precondition(
      lines == ["data: a\u{2028}b\u{2029}c\u{0085}d", "data: second", "data: third", "tail"],
      "unexpected SSE lines: \(lines)")

    let queue = DispatchQueue(label: "rei.checks.sse")
    let listener = try NWListener(using: .tcp, on: .any)
    listener.newConnectionHandler = { connection in
      connection.start(queue: queue)
      connection.receive(minimumIncompleteLength: 1, maximumLength: 8192) { data, _, _, _ in
        let request = data.map { String(decoding: $0, as: UTF8.self) } ?? ""
        let firstLine = request.split(separator: "\r\n").first.map(String.init) ?? ""
        let contentType: String
        let status: String
        let body: String
        if firstLine.contains("/stream") {
          status = "200 OK"
          contentType = "text/event-stream"
          let payload =
            #"{"epoch":"e1","rev":1,"view":{"session":{"id":"s1","agentId":"a1","origin":"home","pinned":false,"title":"","status":"idle","preview":"","parentSessionId":null,"forkedFrom":null,"depth":0,"profile":"standard","taint":[],"pendingApprovals":0,"unread":0,"browser":null,"createdAt":1,"updatedAt":1},"items":[{"id":"m1","sessionId":"s1","role":"assistant","runId":null,"status":"complete","text":"line1"#
            + "\u{2028}line2\u{2029}line3\u{0085}line4"
            + #"","createdAt":1}],"before":null,"runs":[],"live":{}}}"#
          body = "event: snapshot\ndata: \(payload)\n\n"
        } else if firstLine.contains("bad-password") {
          status = "401 Unauthorized"
          contentType = "application/json"
          body = #"{"error":{"code":"bad_credentials","message":"The password or code is wrong."}}"#
        } else if firstLine.contains("unauth-code") {
          status = "401 Unauthorized"
          contentType = "application/json"
          body = #"{"error":{"code":"unauthenticated","message":"Your session expired."}}"#
        } else {
          status = "401 Unauthorized"
          contentType = "application/json"
          body = ""
        }
        let header =
          "HTTP/1.1 \(status)\r\nContent-Type: \(contentType)\r\nContent-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n"
        connection.send(
          content: Data((header + body).utf8),
          completion: .contentProcessed { _ in connection.cancel() }
        )
      }
    }
    let port: UInt16 = try await withCheckedThrowingContinuation { continuation in
      final class Once: @unchecked Sendable { var resumed = false }
      let once = Once()
      listener.stateUpdateHandler = { state in
        guard !once.resumed else { return }
        switch state {
        case .ready:
          once.resumed = true
          continuation.resume(returning: listener.port?.rawValue ?? 0)
        case .failed(let error):
          once.resumed = true
          continuation.resume(throwing: error)
        default: break
        }
      }
      listener.start(queue: queue)
    }
    defer { listener.cancel() }

    let api = try API("http://127.0.0.1:\(port)", token: "tok_test")
    actor Seen {
      var text: String?
      func set(_ value: String?) { text = value }
    }
    let seen = Seen()
    do {
      try await api.stream("s1") { view in
        await seen.set(view.items.first?.text)
      }
    } catch ClientError.resync {
      // Expected after EOF.
    }
    let seenText = await seen.text
    precondition(seenText == "line1\u{2028}line2\u{2029}line3\u{0085}line4", "got \(String(describing: seenText))")

    // M01-6: bad_credentials 401 surfaces .server error; unauthenticated or empty 401 throws .expired.
    do {
      _ = try await api.call("bad-password", method: "POST")
      fatalError("expected bad_credentials error")
    } catch ClientError.server(let message) {
      precondition(message == "The password or code is wrong.")
    }
    for path in ["unauth-code", "empty-401"] {
      do {
        _ = try await api.call(path)
        fatalError("expected expired error for \(path)")
      } catch ClientError.expired {}
    }
    print("PASS SSE Unicode line separator preservation and 401 error code classification")
  }

  static func knowledgeSourceChecks() throws {
    let base = try JSONDecoder().decode(
      KnowledgeDetail.self,
      from: Data(
        #"{"page":{"id":"p1","parentId":null,"title":"Initial","description":"Desc","metadata":{"tags":["one"]},"revision":1,"locked":false,"pinned":false,"inbox":false,"external":false,"createdBy":{"kind":"user","id":"u1","name":"Owner"},"createdAt":1,"updatedBy":{"kind":"user","id":"u1","name":"Owner"},"updatedAt":1,"trashedAt":null},"body":"Hello","ancestors":[],"children":[],"backlinks":[],"files":[],"revisions":[]}"#.utf8))
    var draft = KnowledgeDraft(base)
    precondition(!draft.differs(from: base))
    draft.source = draft.serialized
    precondition(!draft.differs(from: base))
    try draft.applySource(draft.serialized)
    precondition(draft.source == nil && draft.title == "Initial" && draft.description == "Desc" && draft.tags == ["one"] && draft.body == "Hello")

    // Flow tags, Unicode, quoted strings and body.
    try draft.applySource("---\ntitle: \"Q&A: 知識\"\ndescription: 'It''s fine'\ntags: [alpha, \"beta, two\", 'it''s']\n---\nUpdated body\nline 2")
    precondition(draft.title == "Q&A: 知識")
    precondition(draft.description == "It's fine")
    precondition(draft.tags == ["alpha", "beta, two", "it's"])
    precondition(draft.body == "Updated body\nline 2")

    // Block tags.
    try draft.applySource("---\ntitle: Block\ntags:\n  - first\n  - \"second\"\n---\nBody")
    precondition(draft.title == "Block" && draft.description == "" && draft.tags == ["first", "second"] && draft.body == "Body")

    // Invalid sources throw without mutating existing fields.
    for invalid in [
      "no header",
      "---\ntitle: X\nstatus: curated\n---\nBody",
      "---\ntitle: X\ntitle: Y\n---\nBody",
      "---\ntitle: &a X\n---\nBody",
      "---\ndescription: Only desc\n---\nBody",
    ] {
      let before = draft
      var threw = false
      do {
        try draft.applySource(invalid)
      } catch {
        threw = true
      }
      precondition(threw && draft == before, "invalid source was accepted or mutated draft: \(invalid)")
    }
    print("PASS Knowledge Markdown source parsing round-trip and validation")
  }

  static func presenceChecks() throws {
    let start = Date(timeIntervalSince1970: 1_000)
    var tracker = PresenceTracker(active: false, now: start)
    precondition(tracker.heartbeatPayload(at: start.addingTimeInterval(25)) == nil)
    precondition(tracker.recordInput(at: start.addingTimeInterval(120)) == nil)

    let active = tracker.setActive(true, at: start)
    precondition(active == ["visible": .bool(true), "idleMs": .number(0)])
    let activeJson = String(data: try JSONEncoder().encode(active), encoding: .utf8)!
    precondition(!activeJson.contains(".0"), "idleMs must encode as integer: \(activeJson)")

    let hb25 = tracker.heartbeatPayload(at: start.addingTimeInterval(25.4))
    precondition(hb25 == ["visible": .bool(true), "idleMs": .number(25_400)])
    let hb125 = tracker.heartbeatPayload(at: start.addingTimeInterval(125))
    precondition(hb125 == ["visible": .bool(true), "idleMs": .number(125_000)])
    let hbJson = String(data: try JSONEncoder().encode(hb125!), encoding: .utf8)!
    precondition(hbJson.contains("125000") && !hbJson.contains("."), "idleMs must encode as integer: \(hbJson)")

    // Short input resets idle time without posting immediately.
    precondition(tracker.recordInput(at: start.addingTimeInterval(30)) == nil)
    precondition(tracker.heartbeatPayload(at: start.addingTimeInterval(55)) == ["visible": .bool(true), "idleMs": .number(25_000)])

    // Returning after >= 60s idle emits an immediate report.
    let returned = tracker.recordInput(at: start.addingTimeInterval(95))
    precondition(returned == ["visible": .bool(true), "idleMs": .number(0)])

    // Resigning active reports hidden and suppresses heartbeats/input.
    let hidden = tracker.setActive(false, at: start.addingTimeInterval(100))
    precondition(hidden == ["visible": .bool(false)])
    precondition(tracker.heartbeatPayload(at: start.addingTimeInterval(125)) == nil)
    precondition(tracker.recordInput(at: start.addingTimeInterval(200)) == nil)
    print("PASS Mac presence tracks active state and integer idleMs")
  }

  static func versionChecks() throws {
    let current = APIModels.protocolVersion
    guard case .serverOutdated? = API.problem(protocolVersion: nil, minClientProtocol: nil),
      case .serverOutdated? = API.problem(protocolVersion: APIModels.minServerProtocol - 1, minClientProtocol: 1),
      case .incompatible? = API.problem(protocolVersion: current, minClientProtocol: current + 1),
      API.problem(protocolVersion: APIModels.minServerProtocol, minClientProtocol: current) == nil
    else { throw ClientError.server("The server version check is wrong") }
    print("PASS a server older than protocol \(APIModels.minServerProtocol) is asked to update")
  }
}
