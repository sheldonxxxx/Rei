import Foundation

/// Checks for the rules behind the app's views: reconnecting, changes the server announces, the sidebar's pins,
/// Spaces, Knowledge and Markdown.
extension Checks {
  @MainActor static func changeChecks() throws {
    var backoff = Backoff(most: 15)
    precondition((0..<6).map { _ in backoff.wait() } == [1, 2, 4, 8, 15, 15])
    backoff.worked()
    precondition(backoff.wait() == 1)

    let directory = try JSONDecoder().decode(
      Directory.self,
      from: Data(#"{"agents":[{"id":"a1","name":"One","homeSessionId":"s1"}],"companion":{"agentId":"a1"}}"#.utf8))
    let workspace = Workspace(api: try API("http://127.0.0.1:8787"), directory: directory, chats: [])
    let (mine, other) = (workspace.spaceChanges.version(of: "sp1"), workspace.spaceChanges.version(of: "sp2"))
    workspace.update(["type": "spaces.changed", "spaceId": "sp1"])
    precondition(workspace.spaceChanges.version(of: "sp1") != mine && workspace.spaceChanges.version(of: "sp2") == other)
    precondition(workspace.spaceChanges.total == 1 && workspace.knowledgeChanges.total == 0)
    workspace.update(["type": "knowledge.changed", "pageId": "p1"])
    precondition(workspace.knowledgeChanges.version(of: "p1") == 1 && workspace.knowledgeChanges.version(of: "p2") == 0)
    // Several at once (no id), and a new connection: any of them may have changed.
    workspace.update(["type": "spaces.changed", "spaceId": .null])
    precondition(workspace.spaceChanges.version(of: "sp2") == other + 1)
    workspace.update(["type": "snapshot"])
    precondition(workspace.spaceChanges.version(of: "sp2") == other + 2 && workspace.knowledgeChanges.version(of: "p2") == 1)
    print("PASS reconnect waits and the changes the server announces")
  }

  /// The same cases as apps/server/test/pin-schedule.test.ts. 2027-01-01 is a Friday.
  static func pinScheduleChecks() {
    func on(_ schedule: String, _ at: String) -> Bool {
      let json = #"{"timeZone":"UTC",\#(schedule)}"#
      return PinSchedule.isActive(json, now: try! Date(at + ":00Z", strategy: .iso8601))
    }
    let friday = #""days":[5],"startTime":"22:00","endTime":"06:00""#
    precondition(!on(friday, "2027-01-01T01:00") && !on(friday, "2027-01-01T21:59"))
    precondition(on(friday, "2027-01-01T23:00") && on(friday, "2027-01-02T02:00"))
    precondition(!on(friday, "2027-01-02T06:00") && !on(friday, "2027-01-02T23:00"))

    let nights = #""startDate":"2026-12-31","endDate":"2027-01-01","startTime":"22:00","endTime":"06:00""#
    precondition(!on(nights, "2026-12-31T02:00") && on(nights, "2027-01-01T02:00"))
    precondition(on(nights, "2027-01-02T02:00") && !on(nights, "2027-01-02T22:30"))

    let day = #""days":[5],"startTime":"09:00","endTime":"09:00""#
    precondition(!on(day, "2027-01-01T08:59") && on(day, "2027-01-01T09:00"))
    precondition(on(day, "2027-01-02T08:59") && !on(day, "2027-01-02T09:00"))

    let work = #""days":[5],"startTime":"09:00","endTime":"17:00""#
    precondition(!on(work, "2027-01-01T08:59") && on(work, "2027-01-01T09:00") && !on(work, "2027-01-01T17:00"))
    precondition(!on(#""days":[5],"startTime":"09:00""#, "2027-01-02T01:00") && on(#""endTime":"09:00""#, "2027-01-02T01:00"))

    precondition(PinSchedule.isActive(nil) && PinSchedule.isActive(" ") && !PinSchedule.isActive("nonsense"))
    precondition(!PinSchedule.isActive(#"{"timeZone":"No/Where"}"#))
    // With no zone of its own it follows the Mac's: 23:00 on Friday in Taipei is 15:00 UTC.
    let local = #"{"days":[5],"startTime":"22:00","endTime":"06:00"}"#
    let at = try! Date("2027-01-01T15:00:00Z", strategy: .iso8601)
    precondition(PinSchedule.isActive(local, now: at, zone: TimeZone(identifier: "Asia/Taipei")!))
    precondition(!PinSchedule.isActive(local, now: at, zone: TimeZone(identifier: "UTC")!))
    print("PASS scheduled pins, overnight windows included")
  }

  static func surfaceInputChecks() {
    let components: [String: Value] = ["name": ["id": "name", "component": "TextField", "value": ["@path": "name"]]]
    let typed = ["/rows/0/name": LocalInput(component: "name", binding: "name", key: "/rows/0#name")]
    let before: Value = ["rows": .array([["id": "r1", "name": "", "done": .bool(false)]]), "title": "A"]
    var shown = before
    shown.write("/rows/0/name", value: "Milk")

    // Something else changed: what was typed stays.
    var after: Value = ["rows": .array([["id": "r1", "name": "", "done": .bool(true)]]), "title": "B"]
    var kept = LocalInput.kept(typed, shown: shown, before: before, after: after, components: components)
    precondition(kept.data.read("/rows/0/name") == "Milk" && kept.data["title"] == "B" && kept.inputs == typed)
    precondition(kept.data.read("/rows/0/done").flag)
    // Someone else changed that value, the row is another one, or the input is gone: the new data stands.
    after.write("/rows/0/name", value: "Bread")
    kept = LocalInput.kept(typed, shown: shown, before: before, after: after, components: components)
    precondition(kept.data == after && kept.inputs.isEmpty)
    let moved: Value = ["rows": .array([["id": "r2", "name": "", "done": .bool(false)]]), "title": "A"]
    precondition(LocalInput.kept(typed, shown: shown, before: before, after: moved, components: components).data == moved)
    precondition(LocalInput.kept(typed, shown: shown, before: before, after: before, components: [:]).data == before)
    // What was sent is no longer kept.
    let context: Value = ["op": "append", "value": ["text": ["@path": "name"]]]
    precondition(LocalInput.sentPaths(context, scope: "/rows/0") == ["/rows/0/name"])
    precondition(LocalInput.without(typed, sent: ["/rows/0"]).isEmpty && LocalInput.without(typed, sent: ["/rows/0/na"]) == typed)

    // A board card lands only on its own board, on the item it was, wherever that is now.
    let items: [Value] = [["id": "c1", "columnId": "todo"], ["id": "c2", "columnId": "todo"]]
    let drag = BoardDrag(BoardDrag(surface: "sp1", path: "/cards", item: items[1]).text)
    precondition(drag?.index(in: items, surface: "sp1", path: "/cards") == 1)
    precondition(drag?.index(in: [["id": "c2", "columnId": "done"]], surface: "sp1", path: "/cards") == 0)
    precondition(drag?.index(in: [items[0]], surface: "sp1", path: "/cards") == nil)
    precondition(drag?.index(in: items, surface: "sp2", path: "/cards") == nil)
    precondition(drag?.index(in: items, surface: "sp1", path: "/other") == nil)
    precondition(BoardDrag("1") == nil && BoardDrag("hello") == nil)
    print("PASS unsent input across Space revisions, and board drags")
  }

  static func knowledgeEditChecks() throws {
    func page(_ revision: Int, _ body: String) throws -> KnowledgeDetail {
      try JSONDecoder().decode(
        KnowledgeDetail.self,
        from: Data(
          #"{"page":{"id":"p1","parentId":null,"title":"T","description":"","metadata":{"tags":[]},"revision":\#(revision),"locked":false,"pinned":false,"inbox":false,"external":false,"createdBy":{"kind":"user","id":"u1","name":"Owner"},"createdAt":1,"updatedBy":{"kind":"user","id":"u1","name":"Owner"},"updatedAt":1,"trashedAt":null},"body":"\#(body)","ancestors":[],"children":[],"backlinks":[],"files":[],"revisions":[]}"#.utf8))
    }
    var draft = KnowledgeDraft(try page(3, "One"))
    draft.body = "One two"
    let sent = draft
    let saved = try page(4, "One two")
    precondition(draft.remaining(after: sent, saved: saved) == nil)
    // Typed while the save was on its way: kept, on top of what was saved.
    draft.body = "One two three"
    let rest = draft.remaining(after: sent, saved: saved)
    precondition(rest?.body == "One two three" && rest?.base == 4 && rest?.differs(from: saved) == true)

    // Quick ticks go on top of each other; after someone else's change the page's own revision counts again.
    var ticks = KnowledgeTicks()
    precondition(ticks.base(shown: 3) == 3)
    ticks.saved(4)
    precondition(ticks.base(shown: 3) == 4)
    ticks.saved(5)
    precondition(ticks.base(shown: 4) == 5 && ticks.base(shown: 7) == 7)
    ticks.refused()
    precondition(ticks.base(shown: 8) == 8)
    print("PASS Knowledge: typing during a save, and ticks one after another")
  }

  static func markdownTextChecks() {
    let blocks = MarkdownBlock.parse("He wrote 〔1〕 and [^a].\n\n## Why? ##\n\n[^a]: https://example.com")
    precondition(blocks.map(\.kind) == ["p", "h", "footnotes"], "\(blocks.map(\.kind))")
    let (open, close) = (String(MarkdownBlock.noteOpen), String(MarkdownBlock.noteClose))
    precondition(blocks[0].text == "He wrote 〔1〕 and \(open)1\(close).", blocks[0].text)
    precondition(blocks[1].text == "Why?" && blocks[1].info == "2")
    precondition(blocks[2].text == "\(open)1\(close) https://example.com", blocks[2].text)
    for (line, level, text) in [("# One", 1, "One"), ("   ###### Six #  ", 6, "Six"), ("#\tTab", 1, "Tab"), ("# C#", 1, "C")] {
      let found = MarkdownBlock.heading(line)
      precondition(found?.level == level && found?.text == text, line)
    }
    for line in ["#One", "####### Seven", "#", "    # Code", "Text # not"] { precondition(MarkdownBlock.heading(line) == nil, line) }
    let started = Date()
    precondition(MarkdownBlock.heading("# a" + String(repeating: " ", count: 200_000) + "b")?.level == 1)
    precondition(Date().timeIntervalSince(started) < 2)
    print("PASS Markdown headings and footnote marks")
  }
}
