import SwiftUI

extension ChatRoom {
  /// One room per open chat, shared by the transcript, composer and Inspector. Only the open chat's room is kept.
  @MainActor static func open(_ id: String) -> ChatRoom {
    if let current = ChatRoomCache.current, current.id == id { return current }
    let room = ChatRoom(id: id)
    ChatRoomCache.current = room
    return room
  }
}

@MainActor private enum ChatRoomCache {
  static var current: ChatRoom?
}

struct ConversationView: View {
  @Bindable var model: Workspace
  let id: String
  @State private var room: ChatRoom
  @AppStorage("showDetails") private var inspecting = false

  init(model: Workspace, id: String) {
    self.model = model
    self.id = id
    _room = State(initialValue: ChatRoom.open(id))
  }

  var body: some View {
    VStack(spacing: 0) {
      if let error = model.streamError {
        Label("Reconnecting… \(error)", systemImage: "wifi.exclamationmark")
          .font(.callout).foregroundStyle(Ink.support).padding(.vertical, 6)
          .frame(maxWidth: .infinity).background(Ink.inset)
      }
      if let view = model.conversation {
        Transcript(model: model, room: room)
        Composer(model: model, id: id, view: view, room: room)
      } else {
        ProgressView("Opening chat…").frame(maxWidth: .infinity, maxHeight: .infinity)
      }
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .task { await room.loadSettings(model.api, agentID: model.agentID) }
    .task(id: traceKey) {
      // Coalesce bursts of stream patches into one trace read.
      try? await Task.sleep(for: .milliseconds(room.traceLoaded ? 350 : 0))
      guard !Task.isCancelled else { return }
      await room.loadTrace(model.api)
    }
    .onChange(of: room.inspect) { if room.inspect != nil { inspecting = true } }
  }

  /// Changes whenever the trace could have: new items, run status, or the live run's tools.
  private var traceKey: String {
    guard let view = model.conversation else { return "" }
    let tools = (view.live.tools ?? []).map { $0["callId"].text + $0["status"].text }.joined()
    return "\(view.items.count)|" + view.runs.map(\.status).joined(separator: ",") + "|" + (view.live.runId ?? "")
      + "|" + tools
  }
}

/// One row of the transcript: a message, an approval group, or a run of memory chips.
private enum ChatRow: Identifiable {
  case message(Message)
  case group(String, [Approval], Message)
  case memory([Message])

  var id: String {
    switch self {
    case .message(let m): m.id
    case .group(let id, _, _): "group-" + id
    case .memory(let ms): "memory-" + (ms.first?.id ?? "")
    }
  }
}

private struct Transcript: View {
  let model: Workspace
  let room: ChatRoom
  @State private var following = true
  @State private var scrollAnchor = TopScrollAnchor()
  @State private var highlighted: String?
  @Environment(\.scenePhase) private var phase

  var body: some View {
    let all = model.messages
    let outcomes = ChatRules.outcomes(all)
    let quiet = ChatRules.quietRuns(room.allRuns, outcomes: outcomes, messages: all)
    let shown = ChatRules.liftApprovalCards(all).filter {
      !ChatRules.isNoise($0, quiet: quiet) && !ChatRules.isApprovalEcho($0)
    }
    let rows = Self.rows(shown)
    let anchors = Self.anchors(room.allRuns, messages: all)
    let waiting = Set(
      all.compactMap { m -> String? in
        guard let run = m.runId, let a = m.approval, a.pending, a.resumesTool == true || a.groupId != nil else {
          return nil
        }
        return run
      })
    let parked = Set(
      (model.conversation?.live.tools ?? []).filter { ["sleeping", "waiting"].contains($0["status"].text) }
        .map { $0["callId"].text })
    let newestPending = shown.last { $0.approval?.pending == true }?.id
    let pendingKey = all.compactMap { $0.approval?.pending == true ? $0.approval?.id : nil }
      .joined(separator: ",")
    let stepsKey = room.allRuns.map { run in
      "\(run.id):\(run.status):"
        + run.steps.map { "\($0.id):\($0.status):\($0.decision)" }.joined(separator: ",")
    }.joined(separator: "|")
    let scrollKey =
      "\(model.conversation?.session.id ?? "")|\(rows.count)|\(room.traceLoaded)|\(pendingKey)|\(stepsKey)"
    let latestReply = all.last { $0.role == "assistant" }
    let latestShownReply = shown.last { $0.role == "assistant" }?.id
    let busy = model.conversation?.busy == true
    let thinking = busy && (all.last?.role == "user" || all.last == nil)
    let canLoadOlder =
      model.targetMessage == nil
      && ((model.cursor != nil && !model.loadingHistory && model.historyError == nil)
        || (room.traceNext != nil && room.traceLoaded && !room.loadingOlder && room.olderTraceError == nil))

    ScrollViewReader { proxy in
      Scroller {
        LazyVStack(alignment: .leading, spacing: 28) {
          if model.loadingHistory || room.loadingOlder {
            HStack(spacing: 8) {
              ProgressView().controlSize(.small)
              Text(model.loadingHistory ? "Loading earlier messages…" : "Loading earlier activity…")
                .font(.caption).foregroundStyle(Ink.support)
            }
            .frame(maxWidth: .infinity)
          }
          if let err = model.historyError {
            HStack(spacing: 8) {
              Text(err).font(.caption).foregroundStyle(Ink.error)
              Button("Retry") {
                Task { await model.older(beforeInsert: { scrollAnchor.preparePrepend() }) }
              }.buttonStyle(.link)
            }
            .frame(maxWidth: .infinity)
          }
          if room.olderTraceError != nil {
            Button("Retry Loading Activity") {
              Task { await room.loadOlderTrace(model.api, beforeInsert: { scrollAnchor.preparePrepend() }) }
            }
            .buttonStyle(.link)
            .frame(maxWidth: .infinity)
          }
          ForEach(rows) { row in
            switch row {
            case .group(let id, let approvals, _):
              ApprovalGroupCard(id: id, approvals: approvals, model: model, chatID: model.selection)
            case .memory(let messages):
              ChatMemoryChips(messages: messages, model: model)
            case .message(let message):
              VStack(alignment: .leading, spacing: 10) {
                ChatMessageRow(
                  message: message, model: model, room: room,
                  shortcuts: message.id == newestPending,
                  highlighted: highlighted == message.id,
                  latest: message.id == latestShownReply
                )
                .id(message.id)
                ForEach(anchors[message.id] ?? []) { run in
                  if !quiet.contains(run.id) {
                    ChatToolActivity(
                      run: run, outcomes: outcomes, waitingForApproval: waiting.contains(run.id), parked: parked,
                      room: room, toggled: { _ in following = false })
                  }
                }
              }
              .frame(maxWidth: .infinity, alignment: .leading)
              .padding(.top, message.role == "user" && row.id != rows.first?.id ? 8 : 0)
            }
          }
          if thinking {
            HStack(spacing: 10) {
              ChatAvatar(avatar: room.agent.avatar, size: 26)
              ChatThinking()
            }
          }
          if let failure = model.conversation?.live.runFailure, failure["canContinue"].flag {
            ChatRunFailure(failure: failure, model: model)
          }
          Color.clear.frame(height: 1).id("bottom")
        }
        .padding(.horizontal, 28).padding(.vertical, 24)
        .frame(maxWidth: 820).frame(maxWidth: .infinity)
        .clampsScrollToContent()
        .followsBottom($following)
        .loadsOlderAtTop(anchor: scrollAnchor, enabled: canLoadOlder, threshold: 320) {
          if model.cursor != nil && !model.loadingHistory && model.historyError == nil {
            Task { await model.older(beforeInsert: { scrollAnchor.preparePrepend() }) }
          }
          if room.traceNext != nil && room.traceLoaded && !room.loadingOlder && room.olderTraceError == nil {
            Task { await room.loadOlderTrace(model.api, beforeInsert: { scrollAnchor.preparePrepend() }) }
          }
        }
      }
      .defaultScrollAnchor(.bottom)
      .onChange(of: model.history.count) { old, new in
        if new > old && room.traceNext != nil && room.traceLoaded && !room.loadingOlder && room.olderTraceError == nil {
          Task { await room.loadOlderTrace(model.api, beforeInsert: { scrollAnchor.preparePrepend() }) }
        }
      }
      // Rows below the fold draw after the jump to the bottom and can change its height (tables, tool activity
      // from the trace). While following, land on the real bottom once they settle.
      .task(id: following ? scrollKey : nil) {
        guard following, model.targetMessage == nil else { return }
        for delay in [120, 450] {
          try? await Task.sleep(for: .milliseconds(delay))
          guard !Task.isCancelled, following else { return }
          proxy.scrollTo("bottom", anchor: .bottom)
        }
      }
      .task(id: [model.targetMessage, model.conversation?.session.id]) {
        guard let target = model.targetMessage, model.conversation != nil else { return }
        following = false
        while !model.messages.contains(where: { $0.id == target }), model.cursor != nil, !Task.isCancelled {
          let before = model.cursor
          await model.older()
          if before == model.cursor { break }
        }
        guard !Task.isCancelled else { return }
        if model.messages.contains(where: { $0.id == target }) {
          proxy.scrollTo(target, anchor: .center)
          highlighted = target
          Task {
            try? await Task.sleep(for: .seconds(2))
            highlighted = nil
          }
        }
        model.targetMessage = nil
      }
      .task(id: following && phase == .active ? all.last?.id : nil) {
        guard phase == .active, following, let last = all.last, let at = last.createdAt,
          let id = model.selection, model.targetMessage == nil
        else { return }
        do {
          try await Task.sleep(for: .milliseconds(400))
          try await model.api.call(
            "sessions/" + id + "/read-marker", method: "PUT", body: ["itemId": .string(last.id), "at": .number(at)])
        } catch ClientError.expired { model.expired = true } catch
        { /* A read receipt can be retried when the chat becomes visible again. */  }
      }
      .onChange(of: latestReply?.text) {
        if following && model.targetMessage == nil { proxy.scrollTo("bottom", anchor: .bottom) }
      }
      .onChange(of: pendingKey) { old, new in
        guard model.targetMessage == nil else { return }
        let known = Set(old.split(separator: ","))
        let added = new.split(separator: ",").contains { !known.contains($0) }
        guard added else { return }
        // A new approval needs the reader, even if they were looking further up the chat.
        following = true
        proxy.scrollTo("bottom", anchor: .bottom)
      }
      .onChange(of: all.last?.id) {
        guard model.targetMessage == nil else { return }
        if all.last?.role == "user" { following = true }
        if following || all.last?.role == "user" {
          proxy.scrollTo("bottom", anchor: .bottom)
        }
      }
      .overlay {
        if all.isEmpty && model.cursor == nil && !busy {
          VStack(spacing: 10) {
            ChatAvatar(avatar: room.agent.avatar, size: 56)
            Text(model.agent?.name ?? "Rei").font(.title2.bold())
            Text("Send a message to start.").foregroundStyle(Ink.support)
          }
        }
      }
      .overlay(alignment: .bottom) {
        if !following && !all.isEmpty {
          Button("Jump to Latest", systemImage: "arrow.down") {
            following = true
            proxy.scrollTo("bottom", anchor: .bottom)
          }
          .buttonStyle(.bordered).controlSize(.small).clipShape(Capsule()).padding(.bottom, 10)
        }
      }
    }
  }

  /// Groups approval requests of one tool round into one card, and consecutive memory changes into one chip row.
  static func rows(_ messages: [Message]) -> [ChatRow] {
    var groups: [String: [Approval]] = [:]
    for m in messages { if let a = m.approval, let g = a.groupId { groups[g, default: []].append(a) } }
    var out: [ChatRow] = []
    var seenGroups = Set<String>()
    for m in messages {
      if let a = m.approval, let g = a.groupId, let members = groups[g], members.count > 1 {
        if seenGroups.insert(g).inserted { out.append(.group(g, members, m)) }
        continue
      }
      if m.role == "memory" {
        if case .memory(let previous) = out.last {
          out[out.count - 1] = .memory(previous + [m])
        } else {
          out.append(.memory([m]))
        }
        continue
      }
      out.append(.message(m))
    }
    return out
  }

  /// Each run's activity goes under the message that started it, or under its own reply.
  static func anchors(_ runs: [ChatRun], messages: [Message]) -> [String: [ChatRun]] {
    let ids = Set(messages.map(\.id))
    var out: [String: [ChatRun]] = [:]
    for run in runs.reversed() {
      let anchor =
        (!run.trigger.isEmpty && ids.contains(run.trigger))
        ? run.trigger : messages.first { $0.runId == run.id }?.id
      if let anchor { out[anchor, default: []].append(run) }
    }
    return out
  }
}

// MARK: - Messages

private struct ChatMessageRow: View {
  let message: Message
  let model: Workspace
  let room: ChatRoom
  let shortcuts: Bool
  let highlighted: Bool
  let latest: Bool
  @State private var hover = false
  @State private var editing = false
  @State private var editText = ""
  @State private var forking = false

  var body: some View {
    Group {
      switch message.role {
      case "user": user
      case "assistant": assistant
      case "approval":
        if let approval = message.approval {
          ApprovalCard(approval: approval, model: model, chatID: model.selection, shortcuts: shortcuts)
        }
      case "takeover":
        if let takeover = message.takeover {
          TakeoverCard(
            takeover: takeover, model: model, chatID: model.selection,
            takeOver: {
              room.takeoverSignal += 1
              room.browserOpen = true
            },
            openBrowser: { room.browserOpen = true })
        }
      case "report": report
      case "trigger": trigger
      default: notice
      }
    }
    .padding(highlighted ? 6 : 0)
    .background(highlighted ? Ink.attention.opacity(0.12) : .clear, in: RoundedRectangle(cornerRadius: 12))
    .animation(.easeOut(duration: 0.3), value: highlighted)
    .onHover { hover = $0 }
    .sheet(isPresented: $editing) { editSheet }
    .sheet(isPresented: $forking) {
      if let id = model.selection {
        ForkSheet(model: model, chatID: id, messageID: message.id)
      }
    }
  }

  // A message you sent: right-aligned on an inset surface.
  private var user: some View {
    VStack(alignment: .trailing, spacing: 6) {
      if message.steer == true {
        Label("Sent while the reply was running", systemImage: "arrow.turn.down.right")
          .font(.caption).foregroundStyle(Ink.support)
      }
      if !message.text.isEmpty {
        Reading(text: message.text, model: model)
          .padding(.horizontal, 14).padding(.vertical, 10)
          .background(Ink.inset, in: RoundedRectangle(cornerRadius: 16))
          .frame(maxWidth: 620, alignment: .trailing)
      }
      chips
      attachments
      userFooter
    }
    .frame(maxWidth: .infinity, alignment: .trailing)
  }

  private var assistant: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 8) {
        ChatAvatar(avatar: room.agent.avatar, size: 24)
        Text(model.agent?.name ?? "Rei").font(.callout.weight(.semibold))
      }
      if let thoughts = message.thinking, !thoughts.joined().trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        DisclosureGroup {
          Text(thoughts.joined(separator: "\n\n")).font(.callout).foregroundStyle(Ink.support).textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
        } label: {
          Label("Thought", systemImage: "brain").font(.callout).foregroundStyle(Ink.support)
        }
      }
      if let parts = message.parts, parts.contains(where: { $0.surface != nil }) {
        ForEach(parts.indices, id: \.self) { index in
          if let surface = parts[index].surface {
            SurfaceCard(surface: surface, model: model).id(surface["surfaceId"].text)
          } else if let text = parts[index].text, !text.isEmpty {
            Reading(text: text, model: model)
          }
        }
      } else if !message.text.isEmpty {
        Reading(text: message.text, model: model)
      } else if message.status == "streaming" {
        ChatThinking()
      }
      attachments
      if message.status == "error" {
        Label(message.error?.message ?? "The reply failed.", systemImage: "exclamationmark.triangle")
          .foregroundStyle(Ink.error).textSelection(.enabled)
      } else if message.status == "aborted" {
        Label("Stopped", systemImage: "stop.circle").font(.callout).foregroundStyle(Ink.support)
      }
      assistantFooter
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  private var report: some View {
    VStack(alignment: .leading, spacing: 8) {
      Label(
        message.report?["title"].text.isEmpty == false ? message.report!["title"].text : "Report from a worker",
        systemImage: "doc.text.magnifyingglass"
      ).font(.headline)
      if !message.report!["sessionId"].text.isEmpty {
        ChatLink(model: model, id: message.report!["sessionId"].text, title: "Open the worker’s chat")
      }
      Reading(text: message.text, model: model)
    }
    .card(padding: 14)
  }

  private var trigger: some View {
    VStack(alignment: .leading, spacing: 6) {
      Label(
        "Started by " + (message.trigger?["name"].text.isEmpty == false ? "“\(message.trigger!["name"].text)”" : "a trigger"),
        systemImage: "clock.arrow.circlepath"
      ).font(.callout.weight(.medium)).foregroundStyle(Ink.support)
      if !message.text.isEmpty { Reading(text: message.text, model: model) }
    }
  }

  private var notice: some View {
    HStack(spacing: 10) {
      Rectangle().fill(Ink.divider).frame(height: 1)
      Text(message.role == "compaction" ? "Older messages were summarized" : message.text)
        .font(.caption).foregroundStyle(Ink.support).multilineTextAlignment(.center).layoutPriority(1)
      Rectangle().fill(Ink.divider).frame(height: 1)
    }
    .padding(.vertical, 2)
  }

  @ViewBuilder private var chips: some View {
    let skills = (message.selectedSkills ?? []).map { $0["name"].text.isEmpty ? $0["id"].text : $0["name"].text }
    if !skills.isEmpty {
      HStack(spacing: 6) {
        ForEach(skills, id: \.self) { Badge(text: $0, systemImage: "wand.and.stars") }
      }
    }
  }

  @ViewBuilder private var attachments: some View {
    if let files = message.attachments, !files.isEmpty, let id = model.selection {
      HStack(spacing: 8) {
        ForEach(files) { file in
          DocumentLink(model: model, item: PreviewItem(path: "sessions/\(id)/attachments/\(file.id)", name: file.name))
            .disabled(file.unavailable != nil)
            .padding(.horizontal, 10).padding(.vertical, 6)
            .background(Ink.card, in: RoundedRectangle(cornerRadius: 10))
            .overlay { RoundedRectangle(cornerRadius: 10).strokeBorder(Ink.divider) }
        }
      }
    }
  }

  private var isVersioned: Bool { (message.versions?["count"].numeric ?? 0) > 1 }

  /// Like web: actions stay visible on the newest reply and on versioned messages; otherwise they wait for hover.
  private var showsActions: Bool {
    hover || isVersioned || (message.role == "assistant" && latest)
  }

  private var canEdit: Bool { message.role == "user" && message.editable == true && model.selection != nil }

  private var canFork: Bool { message.role == "assistant" && message.forkable == true && model.selection != nil }

  private var inspectRun: String? {
    guard message.role == "assistant", let run = message.runId,
      room.allRuns.contains(where: { $0.id == run })
    else { return nil }
    return run
  }

  @ViewBuilder private var userFooter: some View {
    if isVersioned || canEdit || !message.text.isEmpty {
      HStack(spacing: 8) {
        versionControls
        if canEdit {
          footerButton("Edit", systemImage: "pencil") {
            editText = message.text
            editing = true
          }
        }
        if !message.text.isEmpty { ChatCopyButton(text: message.text, label: "Copy message") }
      }
      .opacity(showsActions ? 1 : 0.0001)
      .accessibilityElement(children: .contain)
    }
  }

  @ViewBuilder private var versionControls: some View {
    if let version = message.versions, version["count"].numeric > 1, let id = model.selection {
      let index = Int(version["index"].numeric)
      let count = Int(version["count"].numeric)
      footerButton("Previous version", systemImage: "chevron.left") {
        Task { await model.action("sessions/\(id)/version", ["messageId": message.id, "to": "prev"]) }
      }
      .disabled(index <= 1)
      Text("\(index)/\(count)")
        .font(.caption).monospacedDigit().foregroundStyle(Ink.support)
        .accessibilityLabel("Version \(index) of \(count)")
      footerButton("Next version", systemImage: "chevron.right") {
        Task { await model.action("sessions/\(id)/version", ["messageId": message.id, "to": "next"]) }
      }
      .disabled(index >= count)
    }
  }

  /// As on web, a reply's actions appear once it has finished; a failed one keeps only its finished line.
  private var done: Bool { message.status == "complete" || message.status == "aborted" }

  private var assistantFooter: some View {
    let run = message.runId.flatMap { id in room.allRuns.first { $0.id == id } }
    let finished = finishedLine(run: run)
    let hasActions = done && (!message.text.isEmpty || canFork || inspectRun != nil)
    return VStack(alignment: .leading, spacing: 6) {
      if let finished {
        Text(finished)
          .font(.caption).monospacedDigit().foregroundStyle(Ink.support)
          .fixedSize(horizontal: false, vertical: true)
      }
      if hasActions {
        HStack(spacing: 8) {
          if !message.text.isEmpty { ChatCopyButton(text: message.text, label: "Copy reply") }
          if canFork {
            footerButton("Fork from here", systemImage: "arrow.triangle.branch") { forking = true }
          }
          if let inspectRun {
            footerButton("Inspect", systemImage: "eye") { room.openInspector(run: inspectRun) }
          }
        }
        .opacity(showsActions ? 1 : 0.0001)
        .accessibilityElement(children: .contain)
      }
    }
  }

  /// "Finished Dec 15, 2026 at 5:47 PM · 111.6 tok/s", the same line web shows under a reply.
  private func finishedLine(run: ChatRun?) -> String? {
    guard (done || message.status == "error"), let finishedAt = message.finishedAt, finishedAt > 0 else { return nil }
    var line = "Finished " + Format.dateTime(finishedAt)
    if let throughput = run?.outputTokensPerSecond {
      line += " · " + ChatWords.throughput(throughput)
    }
    return line
  }

  private func footerButton(_ label: String, systemImage: String, action: @escaping () -> Void) -> some View {
    IconButton(label, systemImage: systemImage, action: action).foregroundStyle(Ink.support)
  }

  private var editSheet: some View {
    VStack(alignment: .leading, spacing: 12) {
      Text("Edit and resend").font(.headline)
      TextEditor(text: $editText).font(.system(size: 16))
      HStack {
        Spacer()
        Button("Cancel") { editing = false }.keyboardShortcut(.cancelAction)
        Button("Resend") {
          guard let id = model.selection else { return }
          let text = editText
          editing = false
          Task { await model.action("sessions/\(id)/edit", ["messageId": message.id, "text": text]) }
        }.disabled(editText.isEmpty).buttonStyle(.borderedProminent)
      }
    }.padding(20).frame(width: 500, height: 300)
  }
}

/// Memory changes the reply made, each with Undo while it can still be undone.
private struct ChatMemoryChips: View {
  let messages: [Message]
  let model: Workspace

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      ForEach(messages) { message in
        ChatMemoryChip(message: message, model: model)
      }
    }
  }
}

private struct ChatMemoryChip: View {
  let message: Message
  let model: Workspace
  @State private var local: Value?
  @State private var busy = false
  @State private var error: String?

  var body: some View {
    let memory = message.memory ?? .null
    if memory["review"] != .null {
      Label(
        "Memory updated · \(memory["review"]["changeIds"].list.count) changes"
          + (memory["review"]["undoneCount"].numeric > 0 ? " · \(Int(memory["review"]["undoneCount"].numeric)) undone" : ""),
        systemImage: "brain"
      ).font(.callout).foregroundStyle(Ink.support)
    } else {
      let change = local ?? memory["change"]
      let undone = change["undoneAt"] != .null
      let text = change["after"].text.isEmpty ? change["before"].text : change["after"].text
      HStack(alignment: .firstTextBaseline, spacing: 8) {
        Image(systemName: undone ? "arrow.uturn.backward" : "brain").foregroundStyle(Ink.support)
        VStack(alignment: .leading, spacing: 2) {
          Text(undone ? "Undone" : "Memory updated").font(.callout.weight(.semibold))
            .foregroundStyle(undone ? Ink.support : Ink.primary)
          Text(text).font(.callout).strikethrough(undone).foregroundStyle(Ink.support)
            .fixedSize(horizontal: false, vertical: true)
          InlineError(message: error)
        }
        if !undone && change["undoable"].flag {
          Button("Undo") { Task { await undo(change["id"].text) } }.buttonStyle(.borderless).disabled(busy)
        }
      }
      .padding(.horizontal, 12).padding(.vertical, 7)
      .background(undone ? Color.clear : Ink.inset, in: RoundedRectangle(cornerRadius: 14))
      .overlay { RoundedRectangle(cornerRadius: 14).strokeBorder(Ink.divider, style: StrokeStyle(lineWidth: 1, dash: undone ? [4] : [])) }
    }
  }

  private func undo(_ id: String) async {
    busy = true
    defer { busy = false }
    do {
      let result = try await model.api.call("memory/changes/\(id.segment)/undo", method: "POST")
      local = result["change"] == .null ? result : result["change"]
      error = nil
    } catch { self.error = error.localizedDescription }
  }
}

/// The run stopped with an error it can recover from.
private struct ChatRunFailure: View {
  let failure: Value
  let model: Workspace
  @State private var busy = false

  var body: some View {
    VStack(spacing: 8) {
      Label(
        failure["error"]["message"].text.isEmpty ? "The reply stopped with an error." : failure["error"]["message"].text,
        systemImage: "exclamationmark.triangle"
      ).foregroundStyle(Ink.error).multilineTextAlignment(.center).textSelection(.enabled)
      Button(busy ? "Continuing…" : "Continue") {
        guard let id = model.selection else { return }
        busy = true
        Task {
          await model.send("sessions/\(id.segment)/continue", body: [:])
          busy = false
        }
      }.disabled(busy)
    }
    .frame(maxWidth: .infinity)
  }
}
