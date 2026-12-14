import Foundation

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
      #"{"epoch":"a","rev":1,"view":{"session":{"id":"s","agentId":"a","title":"","preview":"","origin":"home","status":"idle"},"items":[{"id":"1","role":"user","status":"complete","text":"hello"}],"before":"cursor","runs":[],"live":{}}}"#
    let patch =
      #"{"epoch":"a","rev":2,"upsert":[{"id":"2","role":"assistant","status":"streaming","text":"hi"}],"order":["2","1"],"live":{"runId":"r"}}"#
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
    let events = Task { await workspace.listen { _, _ in } }
    defer { events.cancel() }
    for path in [
      "knowledge/tree", "spaces", "files", "agents", "triggers", "memory", "background", "approvals", "grants",
      "history/search", "devices", "notifications", "settings/behavior", "models", "providers", "connectors", "skills",
      "plugins", "usage", "embedding/setup", "auth/passkeys",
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
    let pending = workspace.messages.compactMap(\.approval).first { $0.status == "pending" }!
    precondition(pending.lengths.contains("once"))
    await workspace.action("approvals/\(pending.id)/decide", ["decision": "deny"])
    try await wait(workspace) { workspace.messages.contains { $0.approval?.status == "denied" } }
    print("PASS strict approval receipt and denial")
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
}
