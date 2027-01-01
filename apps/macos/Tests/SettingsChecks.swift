import Foundation

/// Checks for Buddy's rules (sending, its bubble, its card and where it rests) and for the Settings panes' rules.
extension Checks {
  @MainActor static func buddyRuleChecks() throws {
    // A message that failed waits apart from what was typed since.
    func file(_ id: String) -> BuddyAttachment { .init(id: id, name: id, fileId: .string(id), versionId: "v1") }
    let quote = MessageReference(messageId: "m1", role: "assistant", preview: "Hi")
    var outbox = BuddyOutbox()
    let first = outbox.compose("One", files: [file("a")], replyTo: quote, in: "s1")
    precondition(first.body["replyTo"] == "m1" && first.body["files"].list.count == 1)
    outbox.failed(first, error: "Not sent.")
    precondition(outbox.unsent(in: "s1").map(\.text) == ["One"] && outbox.unsent(in: "s2").isEmpty)
    // Tried again as it is, it keeps its id, so the server runs it once.
    precondition(outbox.take(first.id)?.requestID == first.requestID && outbox.unsent.isEmpty)
    // Put back in the box with nothing else there and sent unchanged: the same. Changed: a new message.
    for (added, same) in [("", true), ("Two", false)] {
      outbox.failed(first, error: "Not sent.")
      var (draft, files, ref) = (added, [BuddyAttachment](), Optional<MessageReference>.none)
      outbox.edit(first.id, draft: &draft, files: &files, replyTo: &ref)
      precondition(draft == (same ? "One" : "One\nTwo") && files == [file("a")] && ref == quote && outbox.unsent.isEmpty)
      let again = outbox.compose(draft, files: files, replyTo: ref, in: "s1")
      precondition((again.requestID == first.requestID) == same)
      precondition(outbox.compose(draft, files: files, replyTo: ref, in: "s1").requestID != first.requestID)
    }

    // The bubble: nothing for what was there already, then each reply once it has words.
    var peek = BuddyPeek()
    precondition(!peek.shows("r1", hasText: true, visible: false) && !peek.shows("r1", hasText: true, visible: false))
    precondition(!peek.shows("r2", hasText: false, visible: false) && peek.shows("r2", hasText: true, visible: false))
    precondition(!peek.shows("r2", hasText: true, visible: false) && !peek.shows("r3", hasText: true, visible: true))
    precondition(!peek.shows("r3", hasText: true, visible: false))
    var empty = BuddyPeek()
    precondition(!empty.shows(nil, hasText: false, visible: false) && empty.shows("r1", hasText: true, visible: false))

    // Takeovers keep their own id and chat.
    let asked: Value = ["takeover": ["id": "t1", "status": "pending", "requestedBy": "agent"]]
    let takeover = BuddyTakeover(sessionID: "s1", title: "Trip", browser: asked)
    precondition(takeover?.id == "t1" && takeover?.sessionID == "s1" && takeover?.request["sessionId"] == "s1")
    precondition(BuddyTakeover(sessionID: "s1", title: "", browser: nil) == nil)
    precondition(
      BuddyTakeover(sessionID: "s1", title: "", browser: ["takeover": ["id": "t1", "status": "done", "requestedBy": "agent"]])
        == nil)

    // The card fits on the screen with requests waiting, expanded or not.
    for height in [CGFloat(600), 784, 1055] {
      for expanded in [false, true] {
        let limits = BuddyCardSize.limits(screenHeight: height, expanded: expanded, waiting: true)
        precondition(limits.requests >= 100 && limits.conversation >= 60)
        precondition(limits.requests + limits.conversation + BuddyCardSize.fixedRows <= height - 15.5)
      }
    }
    precondition(BuddyCardSize.limits(screenHeight: 1055, expanded: true, waiting: false).conversation == 340)

    // The shortcut can be off, and stays off after a restart.
    let off = try JSONDecoder().decode(BuddyShortcut.self, from: JSONEncoder().encode(BuddyShortcut.off))
    precondition(off.isOff && off.label == "Off" && !BuddyShortcut.summon.isOff && BuddyShortcut.presets.contains(.off))

    // Buddy's pictures go once they are uploaded; the user's own files stay.
    let root = FileManager.default.temporaryDirectory.appending(path: "rei-check-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: root) }
    let folder = root.appending(path: "rei-buddy", directoryHint: .isDirectory)
    let picture = try BuddyFiles.url(prefix: "rei-drop", fileExtension: "jpg", in: folder)
    let (old, own) = (root.appending(path: "rei-window-1-ABC.png"), root.appending(path: "mine.png"))
    for url in [picture, old, own] { try Data("x".utf8).write(to: url) }
    let exists = { (url: URL) in FileManager.default.fileExists(atPath: url.path) }
    BuddyFiles.discard(own, in: folder)
    BuddyFiles.discard(picture, in: folder)
    precondition(picture.pathExtension == "jpg" && exists(own) && !exists(picture))
    try Data("x".utf8).write(to: picture)
    BuddyFiles.clear(folder)
    precondition(!exists(picture) && !exists(old) && exists(own))
    print("PASS Buddy: failed messages, reply bubbles, takeovers, card size, shortcut off and its pictures")
    buddyPlaceChecks()
  }

  private static func buddyPlaceChecks() {
    let size = CGSize(width: 78, height: 78)
    let panel = CGSize(width: 256, height: 152)
    let screen = ScreenBox(
      frame: CGRect(x: 0, y: 0, width: 1440, height: 900), visibleFrame: CGRect(x: 0, y: 50, width: 1440, height: 825))
    // The bubble stays on the screen wherever Buddy rests, and Buddy itself does not move for it.
    for x in [CGFloat(4), 200, 700, 1358] {
      for y in [CGFloat(54), 300, 720, 793] {
        let layout = BuddyPerchEngine.spriteLayout(
          origin: CGPoint(x: x, y: y), spriteSize: size, panelSize: panel, screens: [screen])
        let visible = screen.visibleFrame.insetBy(dx: -8, dy: -8)
        precondition(visible.contains(layout.frame), "\(x) \(y) \(layout)")
        let left = layout.atLeading ? layout.frame.minX + 4 : layout.frame.maxX - 4 - size.width
        let bottom = layout.atTop ? layout.frame.maxY - 4 - size.height : layout.frame.minY
        precondition(left == x - 4 && bottom == y - 4, "\(x) \(y) \(layout)")
      }
    }

    // Every resting place gives way to a fullscreen app, on the screen it fills only.
    let second = ScreenBox(
      frame: CGRect(x: 1440, y: 0, width: 1920, height: 1080), visibleFrame: CGRect(x: 1440, y: 0, width: 1920, height: 1055))
    func covered(_ frame: CGRect, _ screens: [ScreenBox], front: Int32 = 5) -> [ScreenBox] {
      BuddyPerchEngine.fullscreenScreens(
        windows: [WindowCandidate(ownerPID: 5, layer: 0, alpha: 1, frame: frame)], frontmostPID: front, selfPID: 9,
        screens: screens)
    }
    let filled = covered(screen.frame, [screen, second])
    precondition(filled == [screen] && covered(screen.frame, [screen], front: 6).isEmpty)
    precondition(covered(screen.visibleFrame, [screen]).isEmpty)
    let (here, there) = (CGPoint(x: 600, y: 70), CGPoint(x: 1800, y: 70))
    precondition(
      BuddyPerchEngine.rest(at: here, spriteSize: size, screens: [screen, second], covered: filled) == .hiddenForFullscreen)
    precondition(
      BuddyPerchEngine.rest(at: there, spriteSize: size, screens: [screen, second], covered: filled) == .point(there))
    precondition(BuddyPerchEngine.rest(at: here, spriteSize: size, screens: [screen], covered: []) == .point(here))

    // With a notch, fullscreen starts below it; a window that is only as large as it can be stops at the menu bar.
    let notched = ScreenBox(
      frame: CGRect(x: 0, y: 0, width: 1512, height: 982), visibleFrame: CGRect(x: 0, y: 0, width: 1512, height: 944),
      topInset: 32)
    precondition(covered(CGRect(x: 0, y: 0, width: 1512, height: 950), [notched]) == [notched])
    precondition(covered(notched.visibleFrame, [notched]).isEmpty)
    print("PASS Buddy's bubble on the screen, and out of the way of fullscreen apps")
  }

  static func settingsChecks() throws {
    // A skill edit keeps the files of the version it began on.
    let files: [Value] = [
      ["path": "SKILL.md", "encoding": "text", "content": "Old"],
      ["path": "scripts/run.sh", "encoding": "text", "content": "v2"],
    ]
    var edit = SkillEdit(files: files)
    precondition(edit.text == "Old" && !edit.changed)
    edit.text = "New"
    precondition(edit.changed && edit.result[0]["content"] == "New" && edit.result[1] == files[1])

    // A plugin's connection still names a skill that was renamed, also through another skill's name.
    let package: Value = [
      "name": "p", "description": "d",
      "skills": .array([["name": "foo", "files": .array([])], ["name": "foob", "files": .array([])]]),
      "mcp": .array([["name": "c", "url": "https://example.com", "auth": "none", "skills": .array(["foo", "gone"])]]),
    ]
    var draft = PluginPackageDraft(package)
    for name in ["foob", "fooba", "foobar"] { draft.skills[0].name = name }
    precondition(draft.value["mcp"].list[0]["skills"] == .array(["foobar"]))
    draft.skills.remove(at: 0)
    precondition(draft.value["mcp"].list[0]["skills"] == .array([]))

    // A picked clock time is what is saved, whatever zone this Mac is in.
    for zone in ["Asia/Taipei", "America/Los_Angeles", "UTC"].map({ TimeZone(identifier: $0)! }) {
      let date = ClockTime.date("2027-01-05T09:00", shownIn: zone)!
      precondition(ClockTime.text(date, shownIn: zone) == "2027-01-05T09:00")
      precondition(ClockTime.day(date, shownIn: zone) == "2027-01-05")
    }
    // 07:00 on the 5th in Taipei is still the 4th in UTC.
    let early = try Date("2027-01-04T23:00:00Z", strategy: .iso8601)
    precondition(ClockTime.day(early, shownIn: TimeZone(identifier: "Asia/Taipei")!) == "2027-01-05")
    precondition(ClockTime.date("2027-03-14T02:30", shownIn: TimeZone(identifier: "America/Los_Angeles")!) != nil)

    // Reading the newest page again keeps the older ones that are loaded.
    let id = { (row: String) in row }
    precondition(PagedRows.refreshed(["3", "2", "1"], with: ["4", "3"], id: id) == ["4", "3", "2", "1"])
    precondition(PagedRows.refreshed(["3", "2"], with: ["4", "3"], id: id) == nil)
    precondition(PagedRows.refreshed(["3", "2", "1"], with: ["9", "8"], id: id) == nil)
    precondition(PagedRows.appended(["2", "1"], to: ["3", "2"], id: id) == ["3", "2", "1"])

    // Arguments with line breaks, or with nothing in them, stay as they are around an edit.
    let saved = ["-c", "echo a\n  echo b", "", "--last "]
    let text = ArgumentLines.text(saved)
    precondition(ArgumentLines.arguments(text, saved: saved) == saved)
    precondition(ArgumentLines.arguments(text + "\n --more \n", saved: saved) == saved + ["--more"])
    precondition(
      ArgumentLines.arguments(text.replacingOccurrences(of: "-c", with: "-lc"), saved: saved) == ["-lc"] + Array(saved.dropFirst()))
    precondition(ArgumentLines.arguments("a\n\n b \n", saved: []) == ["a", "b"])
    precondition(ArgumentLines.arguments("", saved: ["a"]).isEmpty)
    precondition(ArgumentLines.arguments("a", saved: ["a", "a"]) == ["a"])

    // A token's pages that Knowledge no longer lists can still be taken away.
    let token: Value = [
      "allowedPages": .array([
        ["pageId": "p1", "title": "Live", "status": "live"], ["pageId": "p2", "title": "Old", "status": "trashed"],
        ["pageId": "p3", "title": .null, "status": "missing"],
      ])
    ]
    let gone = MCPTokenPage.gone(of: token, listed: ["p1"])
    precondition(gone.map(\.id) == ["p2", "p3"] && gone.map(\.gone) == ["In Trash", "Missing"])
    precondition(gone[1].title == "Unknown page" && MCPTokenPage.gone(of: nil, listed: []).isEmpty)

    // The waits Settings names as defaults are the server's own.
    let contract = try String(contentsOf: URL(fileURLWithPath: "../../packages/protocol/src/api.ts"), encoding: .utf8)
    let line = contract.split(separator: "\n").first { $0.contains("DEFAULT_MODEL_DEADLINES =") } ?? ""
    for (name, value) in ModelDeadlineDefaults.milliseconds {
      precondition(line.replacingOccurrences(of: "_", with: "").contains("\(name): \(Int(value))"), "\(name) \(line)")
    }

    // A name in a path is escaped once.
    let api = try API("https://rei.example.com/")
    for (path, url) in [
      ("connectors/c1/tools/github%2Fcreate_issue", "connectors/c1/tools/github%2Fcreate_issue"),
      ("connectors/c1/tools/my%20tool", "connectors/c1/tools/my%20tool"), ("files/a b", "files/a%20b"),
      ("files/100%", "files/100%25"), ("files/a?b", "files/a%3Fb"), ("sessions/s1/stream", "sessions/s1/stream"),
    ] {
      precondition(api.url(path).absoluteString == "https://rei.example.com/api/" + url, api.url(path).absoluteString)
    }
    print("PASS Settings: skill and plugin edits, clock times, older runs, arguments, token pages and paths")
  }
}
