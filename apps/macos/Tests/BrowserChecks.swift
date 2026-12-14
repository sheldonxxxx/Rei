import Foundation

@main struct BrowserChecks {
  @MainActor static func main() async throws {
    let api = try API("http://127.0.0.1:18766", token: "fixture-only")
    let session = BrowserSession(api: api, id: "test")
    let socket = Task { await session.connect() }
    defer { socket.cancel() }
    try await wait { session.control }
    precondition(session.viewport.width == 1024)
    await session.change("start", note: "")
    precondition(session.takeover["id"] == "one")
    session.send(["type": "text", "text": "東京"])
    try await wait { session.prompt?["message"] == "Received" }
    session.send(["type": "dialog", "accept": .bool(true)])
    try await wait { session.closed }
    await session.change("done", note: "")
    precondition(session.takeover == .null && session.error == nil)
    print("PASS authenticated socket, viewport, control, input, dialog, close and end")
  }
  @MainActor static func wait(_ done: () -> Bool) async throws {
    for _ in 0..<80 {
      if done() { return }
      try await Task.sleep(for: .milliseconds(50))
    }
    throw ClientError.server("Timed out waiting for browser fixture")
  }
}
