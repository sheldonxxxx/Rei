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
        ChatOrigin(model: model, session: view.session)
        Transcript(model: model, room: room)
        ForEach(model.locationRequests.filter { $0.sessionId == id && $0.status == "pending" }) { req in
          LocationRequestCard(request: req) { decision, location in
            try await model.resolveLocationRequest(
              sessionId: req.sessionId,
              requestId: req.id,
              decision: decision,
              location: location
            )
          }
        }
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

/// Where this chat came from, when an agent started it or it was branched from another.
private struct ChatOrigin: View {
  let model: Workspace
  let session: Chat

  private var source: (verb: String, id: String, message: String?, note: String)? {
    if session.origin == "spawned" {
      guard let parent = session.parentSessionId else { return ("Started by", "", nil, "") }
      return ("Started by", parent, nil, "")
    }
    guard session.origin == "fork", let from = session.forkedFrom, from != .null else { return nil }
    let verb =
      from["edited"].flag
      ? (from["retried"].flag ? "Retried from" : "Edited from")
      : from["stepId"].text.isEmpty ? "Branched from" : "Forked from"
    let moved = from["onAnotherVersion"].flag
    let message = from["messageId"].text
    return (
      verb, from["sessionId"].text, moved || message.isEmpty ? nil : message,
      moved ? " (on another version of this chat)" : ""
    )
  }

  var body: some View {
    if let source {
      HStack(spacing: 6) {
        Image(systemName: session.origin == "fork" ? "arrow.triangle.branch" : "arrow.turn.down.right")
        Text(source.verb)
        if let chat = model.chats.first(where: { $0.id == source.id }) {
          Button { model.openChat(chat.id, message: source.message) } label: { Text(chat.name).underline().lineLimit(1) }
            .buttonStyle(.plain).foregroundStyle(Ink.primary).help("Open this chat")
          Text(source.note)
        } else {
          Text("a deleted chat")
        }
        Spacer(minLength: 0)
      }
      .font(.caption).foregroundStyle(Ink.support)
      .padding(.horizontal, 16).padding(.vertical, 7)
      .background(Ink.inset).overlay(alignment: .bottom) { Divider() }
    }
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
  @AppStorage("showDetails") private var details = false
  @Environment(\.scenePhase) private var phase

  var body: some View {
    let all = model.messages
    let outcomes = ChatRules.outcomes(all)
    let quiet = ChatRules.quietRuns(room.allRuns, outcomes: outcomes, messages: all)
    let anchors = Self.anchors(room.allRuns, messages: all)
    let shown = Message.placingApprovalCards(all).filter { m in
      if ChatRules.isNoise(m, quiet: quiet) || ChatRules.isApprovalEcho(m) { return false }
      // A trigger that started a reply is a Detail-mode line; its row stays only to hold the run's activity.
      return m.role != "trigger" || m.runId == nil || details
        || (anchors[m.id] ?? []).contains { !quiet.contains($0.id) && !$0.activitySteps.isEmpty }
    }
    let rows = Self.rows(shown)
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
    // A message waiting its turn sits under a reply that is still streaming; the dots are for nothing streamed yet.
    let thinking =
      busy && (all.last?.role == "user" || all.last == nil) && !all.contains { $0.status == "streaming" }
    let canLoadOlder =
      model.targetMessage == nil
      && ((model.cursor != nil && !model.loadingHistory && model.historyError == nil)
        || (room.traceNext != nil && room.traceLoaded && !room.loadingOlder && room.olderTraceError == nil))

    ScrollViewReader { proxy in
      Scroller {
        VStack(spacing: 0) {
          VStack(alignment: .leading, spacing: ChatMetrics.gap) {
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
                VStack(alignment: .leading, spacing: 14) {
                  ChatMessageRow(
                    message: message, model: model, room: room,
                    shortcuts: message.id == newestPending,
                    highlighted: highlighted == message.id,
                    latest: message.id == latestShownReply, details: details,
                    waiting: message.runId.map(waiting.contains) == true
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
                .padding(.top, message.role == "user" && row.id != rows.first?.id ? ChatMetrics.turnGap : 0)
              }
            }
            if thinking {
              ChatThinking().replyBubble(compact: true)
            }
            if let failure = model.conversation?.live.runFailure, failure["canContinue"].flag {
              ChatRunFailure(failure: failure, model: model)
            }
          }
          .padding(.horizontal, 24).padding(.top, 28).padding(.bottom, 27)
          Color.clear.frame(height: 1).id("bottom")
        }
        .frame(maxWidth: ChatMetrics.column + 48).frame(maxWidth: .infinity)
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
      .task(
        id: rows.isEmpty && model.targetMessage == nil && !model.loadingHistory && model.historyError == nil
          ? model.cursor : nil
      ) {
        guard rows.isEmpty, model.cursor != nil, model.targetMessage == nil, !model.loadingHistory,
          model.historyError == nil
        else { return }
        await model.older(beforeInsert: { scrollAnchor.preparePrepend() })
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
        if rows.isEmpty && model.cursor == nil && !busy && !model.loadingHistory {
          GeometryReader { space in
            VStack(spacing: 14) {
              ChatAvatar(avatar: room.agent.avatar, size: 48)
              Text(greeting).font(.system(size: 26, weight: .semibold)).multilineTextAlignment(.center)
            }
            .padding(.horizontal, 24).padding(.top, space.size.height * 0.16)
            .frame(maxWidth: .infinity).padding(.trailing, Scroller<EmptyView>.gutter)
          }
        }
      }
      .overlay(alignment: .bottom) {
        if !following && !rows.isEmpty {
          Button {
            following = true
            proxy.scrollTo("bottom", anchor: .bottom)
          } label: {
            Image(systemName: "arrow.down").font(.system(size: 14, weight: .medium)).foregroundStyle(Ink.primary)
              .frame(width: 36, height: 36).background(Ink.card, in: Circle())
              .overlay { Circle().strokeBorder(Ink.divider) }
              .shadow(color: .black.opacity(0.14), radius: 6, y: 2).contentShape(Circle())
          }
          .buttonStyle(.plain).help("Jump to latest").accessibilityLabel("Jump to latest")
          .padding(.bottom, 10).padding(.trailing, Scroller<EmptyView>.gutter)
        }
      }
    }
  }

  private var greeting: String {
    if model.conversation?.session.origin == "home", let name = model.agent?.name { return "Hi, I’m \(name)." }
    return "What’s on your mind?"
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
  let details: Bool
  let waiting: Bool
  @State private var hover = false
  @State private var forking = false
  @State private var branching = false
  @State private var steering = false
  @State private var resultShown = false

  var body: some View {
    Group {
      switch message.role {
      case "user":
        if let from = message.from, from != .null { brief(from) } else { user }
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
      case "report": report(message.report ?? .null)
      case "trigger": trigger(message.trigger ?? .null)
      default: notice
      }
    }
    .padding(highlighted ? 6 : 0)
    .background(highlighted ? Ink.attention.opacity(0.12) : .clear, in: RoundedRectangle(cornerRadius: 12))
    .animation(.easeOut(duration: 0.3), value: highlighted)
    .onHover { hover = $0 }
    .sheet(isPresented: $forking) {
      if let id = model.selection {
        ForkSheet(model: model, chatID: id, messageID: message.replyID ?? message.id)
      }
    }
  }

  // A message you sent: right-aligned, with its skills and files inside.
  @ViewBuilder private var user: some View {
    if room.edit?.id == message.id {
      ChatMessageEditor(model: model, room: room, message: message)
    } else {
      VStack(alignment: .trailing, spacing: 5) {
        if let via { Text("via " + via).font(.caption).foregroundStyle(Ink.support) }
        ChatTrailing {
          VStack(alignment: .leading, spacing: 8) {
            if let ref = message.replyTo {
              ReplyQuoteView(
                reference: ref,
                author: ref.authorLabel(agentName: agentName),
                onJump: { model.targetMessage = ref.messageId }
              )
            }
            skillChips
            if let loc = LocationPointData.from(message.location) {
              Label(loc.formatSummary(), systemImage: "location.fill")
                .font(.caption)
                .foregroundStyle(Ink.support)
                .help(loc.formatCoords())
            }
            if !message.text.isEmpty { ChatPlainText(text: message.text, mentions: message.mentions ?? [], model: model) }
            attachments
          }
          .mineBubble()
          .contextMenu {
            if canReply {
              Button("Reply", systemImage: "arrowshape.turn.up.left") { selectReply() }
            }
            if canSteer {
              Button("Steer", systemImage: "bolt") { steerMessage() }
            }
          }
        }
        if message.status == "pending" {
          HStack(spacing: 8) {
            Text(message.steer == true ? "Steering" : "Queued").foregroundStyle(Ink.support)
            if canSteer {
              Button(steering ? "Steering…" : "Steer") { steerMessage() }
                .buttonStyle(.link)
                .disabled(steering)
            }
          }.font(.caption)
        } else if message.status == "aborted" {
          HStack(spacing: 8) {
            Text("Cancelled before running").foregroundStyle(Ink.support)
            Button("Use as Draft") { room.restore = message }.buttonStyle(.link)
          }.font(.caption)
        }
        userFooter
      }
      .frame(maxWidth: .infinity, alignment: .trailing)
    }
  }

  /// The surface a button or form sent this message from.
  private var via: String? {
    guard let action = message.surfaceAction, action != .null else { return nil }
    let id = action["surfaceId"].text
    for item in model.messages.reversed() {
      for part in item.parts ?? [] where part.surface?["surfaceId"].text == id {
        if let title = part.surface?["title"].text, !title.isEmpty { return title }
      }
    }
    return "a surface"
  }

  /// A brief or follow-up another chat's agent wrote, so it is not shown as your own bubble.
  private func brief(_ from: Value) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 4) {
        Text("From").foregroundStyle(Ink.support)
        ChatLink(model: model, id: from["sessionId"].text, title: from["title"].text)
      }.font(.caption.weight(.medium))
      Reading(text: message.text, model: model, attachments: message.attachments ?? [])
    }
    .padding(14)
    .background(Ink.reply.opacity(0.5), in: RoundedRectangle(cornerRadius: ChatMetrics.corner))
    .overlay { RoundedRectangle(cornerRadius: ChatMetrics.corner).strokeBorder(Ink.divider).allowsHitTesting(false) }
  }

  private var assistant: some View {
    VStack(alignment: .leading, spacing: 12) {
      if details, let thoughts = message.thinking,
        !thoughts.joined().trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      {
        DisclosureGroup {
          Text(thoughts.joined(separator: "\n\n")).font(.callout).foregroundStyle(Ink.support).textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
        } label: {
          Label("Thinking", systemImage: "brain").font(.callout).foregroundStyle(Ink.support)
        }
      }
      // Each update the agent wrote between tool calls is a part, and so a bubble, of its own.
      if let parts = message.parts, !parts.isEmpty {
        ForEach(parts.indices, id: \.self) { index in
          if let surface = parts[index].surface {
            SurfaceCard(surface: surface, model: model).id(surface["surfaceId"].text)
          } else if let text = parts[index].text, !text.isEmpty {
            Reading(text: text, model: model, fits: true, attachments: message.attachments ?? []).replyBubble()
          }
        }
      } else if !message.text.isEmpty {
        Reading(text: message.text, model: model, fits: true, attachments: message.attachments ?? []).replyBubble()
      } else if message.status == "streaming" && !waiting {
        ChatThinking().replyBubble(compact: true)
      }
      attachments
      if message.status == "error" {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
          Image(systemName: "exclamationmark.triangle")
          Text(message.error?.message ?? "The reply failed.").textSelection(.enabled)
            .fixedSize(horizontal: false, vertical: true)
        }
        .font(.callout).foregroundStyle(Ink.error)
        .padding(.horizontal, 12).padding(.vertical, 10)
        .background(Ink.error.opacity(0.1), in: RoundedRectangle(cornerRadius: ChatMetrics.corner))
      } else if message.status == "aborted" {
        Text("Stopped").font(.caption).foregroundStyle(Ink.support)
      }
      assistantFooter.padding(.top, -6)
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .contextMenu {
      if canReply {
        Button("Reply", systemImage: "arrowshape.turn.up.left") { selectReply() }
      }
    }
  }

  /// A finished session as one slim line; its result opens under it.
  private func report(_ report: Value) -> some View {
    let outcome = report["outcome"].text
    let summary = report["summary"].text.trimmingCharacters(in: .whitespacesAndNewlines)
    let verb = outcome == "failed" ? "failed" : outcome == "cancelled" ? "was cancelled" : "finished"
    let symbol = outcome == "failed" ? "exclamationmark.triangle" : outcome == "cancelled" ? "stop" : "checkmark"
    return VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 10) {
        Image(systemName: symbol).foregroundStyle(outcome == "failed" ? Ink.error : Ink.support)
        Text((report["title"].text.isEmpty ? "A chat" : report["title"].text) + " " + verb).fontWeight(.medium)
          .fixedSize(horizontal: false, vertical: true)
        Spacer(minLength: 8)
        if !summary.isEmpty {
          Button(resultShown ? "Hide Result" : "Show Result") { resultShown.toggle() }
        }
        if !report["sessionId"].text.isEmpty {
          Button("Open Chat", systemImage: "arrow.up.right") {
            model.openChat(
              report["sessionId"].text, message: report["resultId"].text.isEmpty ? nil : report["resultId"].text)
          }
        }
      }
      .buttonStyle(.borderless).foregroundStyle(Ink.support)
      if resultShown {
        Reading(text: summary, model: model)
        if report["resultChars"].numeric > Double(report["summary"].text.utf16.count) {
          Text("Showing the start of the result. Open the chat for the rest.").font(.caption).foregroundStyle(Ink.support)
        }
      }
    }
    .font(.callout)
    .padding(.horizontal, 12).padding(.vertical, 9)
    .background(Ink.reply.opacity(0.5), in: RoundedRectangle(cornerRadius: ChatMetrics.corner))
    .overlay { RoundedRectangle(cornerRadius: ChatMetrics.corner).strokeBorder(Ink.divider).allowsHitTesting(false) }
  }

  /// A trigger's line: a notify is a centered pill; a report, failure or pause is a box. One that only started a
  /// reply is a Detail-mode line, since the reply says the rest.
  @ViewBuilder private func trigger(_ trigger: Value) -> some View {
    let kind = trigger["kind"].text
    let name = trigger["triggerName"].text.isEmpty ? "Trigger" : trigger["triggerName"].text
    let text = trigger["text"].text.isEmpty ? message.text : trigger["text"].text
    let tint = kind == "failed" ? Ink.error : kind == "paused" ? Ink.attentionText : Ink.primary
    let fill = kind == "failed" ? Ink.error.opacity(0.1) : kind == "paused" ? Ink.attentionSoft : Ink.reply
    let shape = RoundedRectangle(cornerRadius: ChatMetrics.corner)
    if message.runId != nil {
      if details {
        HStack(spacing: 10) {
          Text("Background result · " + name).lineLimit(1)
          Spacer(minLength: 8)
          if !trigger["sessionId"].text.isEmpty {
            ChatLink(model: model, id: trigger["sessionId"].text, title: "Open chat")
          }
        }
        .font(.callout).foregroundStyle(Ink.support)
        .padding(.horizontal, 12).padding(.vertical, 8).background(Ink.reply, in: shape)
      }
    } else if kind == "notify" {
      HStack(alignment: .firstTextBaseline, spacing: 8) {
        Image(systemName: "bell").foregroundStyle(Ink.support)
        Text("\(Text(name).fontWeight(.semibold))  \(text)").textSelection(.enabled)
          .fixedSize(horizontal: false, vertical: true)
      }
      .font(.callout)
      .padding(.horizontal, 12).padding(.vertical, 5).background(fill, in: shape)
      .frame(maxWidth: .infinity)
    } else {
      VStack(alignment: .leading, spacing: 4) {
        HStack(spacing: 8) {
          Image(systemName: "clock").foregroundStyle(kind == "report" ? Ink.support : tint)
          Text(name).fontWeight(.semibold)
          Spacer(minLength: 8)
          if !trigger["sessionId"].text.isEmpty {
            ChatLink(model: model, id: trigger["sessionId"].text, title: "Open run").font(.caption.weight(.medium))
          }
        }
        if kind == "report" {
          Reading(text: text, model: model)
        } else {
          Text(text).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
        }
      }
      .font(.callout).foregroundStyle(tint)
      .padding(.horizontal, 12).padding(.vertical, 9).background(fill, in: shape)
    }
  }

  @ViewBuilder private var notice: some View {
    let divides = message.role == "compaction" || message.role == "reset"
    HStack(spacing: 12) {
      if divides { Rectangle().fill(Ink.divider).frame(height: 1) }
      Text(message.text.isEmpty && message.role == "compaction" ? "Older messages were summarized" : message.text)
        .font(divides ? .caption : .callout).foregroundStyle(Ink.support).multilineTextAlignment(.center)
        .textSelection(.enabled).layoutPriority(1)
      if divides { Rectangle().fill(Ink.divider).frame(height: 1) }
    }
    .frame(maxWidth: .infinity)
  }

  @ViewBuilder private var skillChips: some View {
    let skills = (message.selectedSkills ?? []).map { $0["name"].text.isEmpty ? $0["id"].text : $0["name"].text }
    if !skills.isEmpty {
      HStack(spacing: 4) {
        ForEach(skills, id: \.self) { Badge(text: $0, systemImage: "wand.and.stars") }
      }
      .accessibilityElement(children: .contain).accessibilityLabel("Skills")
    }
  }

  @ViewBuilder private var attachments: some View {
    if let files = message.attachments, !files.isEmpty, let id = model.selection {
      VStack(alignment: .leading, spacing: 6) {
        ForEach(files) { file in
          DocumentLink(model: model, item: PreviewItem(path: "sessions/\(id)/attachments/\(file.id)", name: file.name))
            .disabled(file.unavailable != nil)
            .padding(.horizontal, 10).padding(.vertical, 6)
            .background(Ink.card, in: RoundedRectangle(cornerRadius: 10))
            .overlay { RoundedRectangle(cornerRadius: 10).strokeBorder(Ink.divider).allowsHitTesting(false) }
        }
      }
    }
  }

  private var isVersioned: Bool { (message.versions?["count"].numeric ?? 0) > 1 }

  /// Like web: actions stay visible on the newest reply and on versioned messages; otherwise they wait for hover.
  private var showsActions: Bool {
    hover || isVersioned || (message.role == "assistant" && latest)
  }

  private var agentName: String? {
    model.agent?.name
  }

  private var canReply: Bool {
    model.selection != nil && message.canReference
  }

  private var canSteer: Bool {
    model.selection != nil && message.canSteer(sessionOrigin: model.conversation?.session.origin)
  }

  private func steerMessage() {
    guard let id = model.selection, !steering else { return }
    steering = true
    Task {
      await model.steer(id, messageId: message.id)
      steering = false
    }
  }

  private func selectReply() {
    guard let id = model.selection, message.canReference else { return }
    model.replyTo[id] = message.makeReference()
    room.focusComposer = UUID()
  }

  private var canEdit: Bool { message.role == "user" && message.editable == true && model.selection != nil }

  private var canFork: Bool { message.role == "assistant" && message.forkable == true && model.selection != nil }

  private var inspectRun: String? {
    guard details, message.role == "assistant", let run = message.runId,
      room.allRuns.contains(where: { $0.id == run })
    else { return nil }
    return run
  }

  @ViewBuilder private var userFooter: some View {
    if isVersioned || canReply || canEdit || !message.text.isEmpty {
      HStack(spacing: 8) {
        versionControls
        if canReply { footerButton("Reply", systemImage: "arrowshape.turn.up.left") { selectReply() } }
        if canEdit { footerButton("Edit", systemImage: "pencil") { room.edit = .init(message) } }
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
    let hasActions = done && (!message.text.isEmpty || canReply || canFork || inspectRun != nil)
    return VStack(alignment: .leading, spacing: 5) {
      if let finished {
        Text(finished)
          .font(.caption).monospacedDigit().foregroundStyle(Ink.support)
          .fixedSize(horizontal: false, vertical: true)
      }
      if hasActions {
        HStack(spacing: 8) {
          if !message.text.isEmpty { ChatCopyButton(text: message.text, label: "Copy reply") }
          if canReply { footerButton("Reply", systemImage: "arrowshape.turn.up.left") { selectReply() } }
          if canFork {
            // Detail mode's fork asks first; here the branch opens straight away.
            if details {
              footerButton("Fork from here", systemImage: "arrow.triangle.branch") { forking = true }
            } else {
              footerButton("Branch in new chat", systemImage: "arrow.triangle.branch") { branch() }.disabled(branching)
            }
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

  /// Opens a copy of the chat up to this reply, straight away.
  private func branch() {
    guard let id = model.selection, !branching else { return }
    branching = true
    Task {
      do { try await model.fork(id, at: message.replyID ?? message.id) } catch { model.report(error) }
      branching = false
    }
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
