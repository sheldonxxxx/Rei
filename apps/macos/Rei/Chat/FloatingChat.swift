import SwiftUI

/// A chat floating in the corner, like web's assistant card: what the agent is doing, its latest reply as it streams,
/// whatever waits for you, and one line to talk to it. It folds into a small avatar that peeks when a reply arrives,
/// and opens out to the whole conversation. A Space shows its paired chat this way, and an expanded browser its own.
struct FloatingChat: View {
  let model: Workspace
  /// The chat; nil for a Space whose paired chat the first message will make.
  let sessionID: String?
  let agentID: String?
  /// The Space whose paired chat this is.
  var spaceID: String? = nil
  /// The first message made the Space's paired chat.
  var paired: (_ sessionID: String, _ agentID: String) -> Void = { _, _ in }
  /// Shows the chat itself again (an expanded browser goes back beside it). Nil opens the chat in the main window.
  var showChat: (() -> Void)? = nil

  @State private var feed = FloatingChatFeed()
  @AppStorage("assistantMinimized") private var minimized = false
  @AppStorage("assistantExpanded") private var expanded = false
  @State private var following = true
  @State private var scrollAnchor = TopScrollAnchor()
  @State private var peek: String?
  @State private var seenReply: String?
  @State private var seenNeeds = Set<String>()
  @State private var draft = ""
  @State private var replyTo: MessageReference?
  @State private var targetMessage: String?
  @State private var highlighted: String?
  @State private var hoveredTurn: String?
  @State private var sending = false
  @State private var stopping = false
  @State private var steeringIDs: Set<String> = []
  @State private var failed: (text: String, requestID: String, replyTo: MessageReference?, error: String)?
  @FocusState private var typing: Bool

  private var agent: Agent? {
    model.agents.first { $0.id == (agentID ?? "") } ?? model.agent
  }
  private var name: String { agent?.name ?? "Assistant" }
  private var messages: [Message] { feed.messages }
  private var latest: Message? { messages.last { $0.role == "assistant" } }
  private var approvals: [Approval] {
    messages.compactMap { $0.role == "approval" && $0.approval?.status == "pending" ? $0.approval : nil }
  }
  private var takeover: Value? {
    let pending = messages.last {
      $0.role == "takeover" && $0.takeover?["status"] == "pending" && $0.takeover?["requestedBy"] == "agent"
    }?.takeover
    if let pending { return pending }
    let open = feed.conversation?.session.browser?["takeover"] ?? .null
    return open["status"] == "pending" && open["requestedBy"] == "agent" ? open : nil
  }
  private var waiting: Int { approvals.count + (takeover == nil ? 0 : 1) }
  private var running: Bool { sending || feed.conversation?.busy == true }
  private var status: (label: String, needs: Bool) {
    if waiting > 0 { return ("Needs you", true) }
    if running {
      if let host = URL(string: feed.conversation?.session.browser?["url"].text ?? "")?.host() {
        return ("Working… on \(host)", false)
      }
      return ("Working…", false)
    }
    return ("Idle", false)
  }
  private var needKey: Set<String> {
    Set(approvals.map(\.id) + (takeover.map { [$0["id"].text] } ?? []))
  }

  var body: some View {
    GeometryReader { space in
      VStack(alignment: .trailing, spacing: 8) {
        Spacer(minLength: 0)
        if minimized {
          if let peek { peekBubble(peek) }
          bot
        } else {
          card(height: space.size.height)
        }
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottomTrailing)
      .padding(16)
    }
    .task(id: sessionID) {
      replyTo = nil
      targetMessage = nil
      highlighted = nil
      await feed.follow(sessionID, api: model.api)
    }
    .onChange(of: latest?.id) {
      guard let id = latest?.id, id != seenReply else { return }
      let first = seenReply == nil
      seenReply = id
      if minimized && !first { peek = id }
    }
    .onChange(of: needKey) { old, new in
      // A new approval or takeover needs you, so it brings the card back; a plain reply only peeks.
      if !new.subtracting(old).isEmpty && !seenNeeds.isSuperset(of: new) { minimized = false }
      seenNeeds = new
    }
    .task(id: peek) {
      guard peek != nil else { return }
      try? await Task.sleep(for: .seconds(4))
      if !Task.isCancelled { peek = nil }
    }
    .onChange(of: minimized) { if !minimized { peek = nil } }
  }

  // MARK: Folded

  private var bot: some View {
    let unread = (feed.conversation?.session.unread ?? 0) > 0
    return Button {
      minimized = false
    } label: {
      ChatAvatar(avatar: agent?.avatar ?? "", size: 44)
        .frame(width: 56, height: 56)
        .background(Ink.card, in: Circle())
        .overlay {
          Circle().strokeBorder(status.needs ? Ink.attention : Ink.divider, lineWidth: status.needs ? 2 : 1)
        }
        .overlay(alignment: .topTrailing) {
          if waiting > 0 {
            Text("\(waiting)").font(.caption.bold()).foregroundStyle(Ink.canvas)
              .padding(.horizontal, 6).frame(minWidth: 20, minHeight: 20)
              .background(Ink.attention, in: Capsule()).offset(x: 4, y: -4)
          } else if unread {
            Circle().fill(Ink.accent).frame(width: 12, height: 12).overlay { Circle().stroke(Ink.card, lineWidth: 2) }
          }
        }
        .overlay {
          if running && !status.needs { Circle().stroke(Ink.accent.opacity(0.5), lineWidth: 2).padding(-3) }
        }
        .shadow(color: .black.opacity(0.18), radius: 8, y: 3)
    }
    .buttonStyle(.plain)
    .help("\(name) · \(status.label)")
    .accessibilityLabel("Open \(name): \(status.label)\(unread ? ", new message" : "")")
  }

  private func peekBubble(_ id: String) -> some View {
    let line = FloatingChat.firstLine(messages.first { $0.id == id }?.text ?? "")
    return Group {
      if !line.isEmpty {
        Button {
          minimized = false
        } label: {
          VStack(alignment: .leading, spacing: 2) {
            Text(name).font(.caption.weight(.semibold)).foregroundStyle(Ink.support)
            Text(line).font(.callout).lineLimit(2).multilineTextAlignment(.leading)
          }
          .padding(.horizontal, 12).padding(.vertical, 8)
          .frame(maxWidth: 272, alignment: .leading)
          .background(Ink.card, in: RoundedRectangle(cornerRadius: 16))
          .overlay { RoundedRectangle(cornerRadius: 16).strokeBorder(Ink.divider) }
          .shadow(color: .black.opacity(0.15), radius: 8, y: 3)
        }
        .buttonStyle(.plain)
        .transition(.opacity.combined(with: .move(edge: .bottom)))
      }
    }
  }

  // MARK: Card

  private func card(height: CGFloat) -> some View {
    VStack(spacing: 0) {
      header
      conversation(height: height)
      if let failed {
        HStack(spacing: 10) {
          Text(failed.error).foregroundStyle(Ink.error)
          if !failed.text.isEmpty {
            Button("Retry") {
              Task { await send(failed.text, requestID: failed.requestID, replyTo: failed.replyTo) }
            }.buttonStyle(.link)
          }
          Spacer(minLength: 0)
        }
        .font(.callout).padding(.horizontal, 14).padding(.bottom, 6)
      } else if let failure = runFailure {
        Text(failure).font(.callout).foregroundStyle(Ink.error)
          .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 14).padding(.bottom, 6)
      }
      Divider()
      composer
    }
    .frame(width: expanded ? 576 : 352)
    .background(Ink.card, in: RoundedRectangle(cornerRadius: 22))
    .overlay { RoundedRectangle(cornerRadius: 22).strokeBorder(Ink.divider) }
    .shadow(color: .black.opacity(0.22), radius: 18, y: 6)
    .accessibilityElement(children: .contain)
    .accessibilityLabel("\(name), the assistant")
  }

  private var runFailure: String? {
    guard let failure = feed.conversation?.live.runFailure, failure != .null, feed.conversation?.busy != true else {
      return nil
    }
    // A reply that got some way before the error shows what it wrote; the error still shows under it.
    let message = failure["error"]["message"].text
    return message.isEmpty ? "Something went wrong." : message
  }

  private var header: some View {
    HStack(spacing: 8) {
      ChatAvatar(avatar: agent?.avatar ?? "", size: 34)
      VStack(alignment: .leading, spacing: 1) {
        Text(name).font(.callout.weight(.semibold)).lineLimit(1)
        Text(status.label).font(.caption).lineLimit(1)
          .foregroundStyle(status.needs ? Ink.attention : running ? Ink.primary : Ink.support)
          .fontWeight(status.needs ? .semibold : .regular)
      }
      Spacer(minLength: 4)
      if let showChat {
        IconButton("Show Chat", systemImage: "sidebar.left") { showChat() }
      } else if let sessionID {
        IconButton("Open as a Chat", systemImage: "arrow.up.forward.square") { model.openChat(sessionID) }
      }
      IconButton(
        expanded ? "Collapse Conversation" : "Expand Conversation",
        systemImage: expanded ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right"
      ) { expanded.toggle() }
      IconButton("Minimize", systemImage: "minus") { minimized = true }
    }
    .padding(.leading, 12).padding(.trailing, 8).padding(.top, 10).padding(.bottom, 6)
  }

  private func conversation(height: CGFloat) -> some View {
    let limit = expanded ? height * 0.6 : height * (waiting > 0 ? 0.56 : 0.4)
    return ScrollViewReader { proxy in
      Scroller {
        VStack(alignment: .leading, spacing: 10) {
          if expanded {
            history
          } else {
            compact
          }
          Color.clear.frame(height: 1).id("end")
        }
        .padding(.leading, 14).padding(.trailing, 10).padding(.vertical, 4)
        .frame(maxWidth: .infinity, alignment: .leading)
        .followsBottom($following)
        .loadsOlderAtTop(
          anchor: scrollAnchor,
          enabled: expanded && feed.cursor != nil && !feed.loadingEarlier && feed.earlierError == nil,
          threshold: 160
        ) {
          Task { await feed.loadEarlier(api: model.api, beforeInsert: { scrollAnchor.preparePrepend() }) }
        }
      }
      .defaultScrollAnchor(.bottom)
      .frame(height: expanded ? max(240, limit) : nil)
      .frame(maxHeight: max(120, limit))
      .fixedSize(horizontal: false, vertical: !expanded)
      .onAppear { proxy.scrollTo("end", anchor: .bottom) }
      .onChange(of: messages.last?.id) { if following { withAnimation { proxy.scrollTo("end", anchor: .bottom) } } }
      .onChange(of: latest?.text) { if !expanded { proxy.scrollTo("end", anchor: .bottom) } }
      .onChange(of: expanded) {
        if targetMessage == nil {
          following = true
          proxy.scrollTo("end", anchor: .bottom)
        }
      }
      .task(id: targetMessage) {
        guard let target = targetMessage, expanded else { return }
        following = false
        var pages = 0
        while !messages.contains(where: { $0.id == target }), feed.cursor != nil, pages < 25, !Task.isCancelled {
          let before = feed.cursor
          await feed.loadEarlier(api: model.api)
          pages += 1
          if before == feed.cursor { break }
        }
        guard !Task.isCancelled else { return }
        if messages.contains(where: { $0.id == target }) {
          proxy.scrollTo(target, anchor: .center)
          highlighted = target
          Task {
            try? await Task.sleep(for: .seconds(2))
            if highlighted == target { highlighted = nil }
          }
        }
        targetMessage = nil
      }
    }
  }

  private func selectReply(_ message: Message) {
    guard message.canReference else { return }
    replyTo = message.makeReference()
    typing = true
  }

  private func jumpTo(_ messageID: String) {
    if !expanded { expanded = true }
    targetMessage = messageID
  }

  @ViewBuilder private var compact: some View {
    ForEach(approvalBlocks(approvals), id: \.id) { block in approval(block) }
    if let takeover { takeoverCard(takeover) }
    if let latest, !latest.text.isEmpty {
      VStack(alignment: .leading, spacing: 4) {
        Reading(text: latest.text, model: model, attachments: latest.attachments ?? []).font(.system(size: 14))
        if latest.canReference {
          IconButton("Reply", systemImage: "arrowshape.turn.up.left") { selectReply(latest) }
            .foregroundStyle(Ink.support)
        }
      }
      .contextMenu {
        if latest.canReference {
          Button("Reply", systemImage: "arrowshape.turn.up.left") { selectReply(latest) }
        }
      }
    } else if latest?.status == "streaming" || running {
      ChatThinking()
    } else if waiting == 0 && runFailure == nil {
      Text(sessionID == nil ? "Ask \(name) about this Space." : "Nothing from the assistant yet.")
        .font(.callout).foregroundStyle(Ink.support)
    }
  }

  @ViewBuilder private var history: some View {
    let rows = Message.waitingCardsLast(messages).filter { $0.approval != nil || $0.takeover != nil || Self.isTurn($0) }
    if feed.loadingEarlier {
      HStack(spacing: 8) {
        Spacer()
        ProgressView().controlSize(.small)
        Text("Loading earlier messages…").font(.caption).foregroundStyle(Ink.support)
        Spacer()
      }
    }
    if let error = feed.earlierError, feed.cursor != nil, !feed.loadingEarlier {
      HStack(spacing: 8) {
        Spacer()
        Text(error).font(.caption).foregroundStyle(Ink.error)
        Button("Retry") {
          Task { await feed.loadEarlier(api: model.api, beforeInsert: { scrollAnchor.preparePrepend() }) }
        }.buttonStyle(.link)
        Spacer()
      }
    }
    if rows.isEmpty && latest?.status != "streaming" {
      Text("Nothing here yet.").font(.callout).foregroundStyle(Ink.support)
    }
    let grouped = Dictionary(grouping: rows.compactMap(\.approval).filter { $0.groupId != nil }, by: { $0.groupId! })
    ForEach(rows) { message in
      if let approval = message.approval {
        if let group = approval.groupId, let items = grouped[group], items.count > 1 {
          if items.first?.id == approval.id {
            ApprovalGroupCard(id: group, approvals: items, model: model, chatID: sessionID)
          }
        } else {
          ApprovalCard(approval: approval, model: model, chatID: sessionID)
        }
      } else if let request = message.takeover {
        takeoverCard(request)
      } else if message.role == "user" {
        let steerable = sessionID != nil && message.canSteer(sessionOrigin: feed.conversation?.session.origin)
        let isSteering = steeringIDs.contains(message.id)
        VStack(alignment: .trailing, spacing: 2) {
          ChatTrailing {
            VStack(alignment: .leading, spacing: 6) {
              if let ref = message.replyTo {
                ReplyQuoteView(
                  reference: ref,
                  author: ref.authorLabel(agentName: agent?.name),
                  onJump: { jumpTo(ref.messageId) }
                )
              }
              Text(message.text).font(.system(size: 14)).textSelection(.enabled)
            }
            .mineBubble(onCard: true, compact: true)
            .contextMenu {
              if message.canReference {
                Button("Reply", systemImage: "arrowshape.turn.up.left") { selectReply(message) }
              }
              if steerable {
                Button("Steer", systemImage: "bolt") { steer(message) }
              }
            }
          }
          if message.status == "pending" {
            HStack(spacing: 8) {
              Text(message.steer == true ? "Steering" : "Queued").foregroundStyle(Ink.support)
              if steerable {
                Button(isSteering ? "Steering…" : "Steer") { steer(message) }
                  .buttonStyle(.link)
                  .disabled(isSteering)
              }
            }.font(.caption)
          }
          if message.canReference {
            IconButton("Reply", systemImage: "arrowshape.turn.up.left") { selectReply(message) }
              .foregroundStyle(Ink.support)
              .opacity(hoveredTurn == message.id ? 1 : 0.0001)
          }
        }
        .padding(highlighted == message.id ? 4 : 0)
        .background(highlighted == message.id ? Ink.attention.opacity(0.12) : .clear, in: RoundedRectangle(cornerRadius: 14))
        .onHover { hoveredTurn = $0 ? message.id : (hoveredTurn == message.id ? nil : hoveredTurn) }
        .id(message.id)
      } else {
        VStack(alignment: .leading, spacing: 2) {
          Reading(text: message.text, model: model, fits: true, attachments: message.attachments ?? []).font(.system(size: 14))
            .padding(.horizontal, 14).padding(.vertical, 9)
            .background(Ink.reply, in: RoundedRectangle(cornerRadius: ChatMetrics.corner))
            .contextMenu {
              if message.canReference {
                Button("Reply", systemImage: "arrowshape.turn.up.left") { selectReply(message) }
              }
            }
          if message.canReference {
            IconButton("Reply", systemImage: "arrowshape.turn.up.left") { selectReply(message) }
              .foregroundStyle(Ink.support)
              .opacity(hoveredTurn == message.id ? 1 : 0.0001)
          }
        }
        .padding(highlighted == message.id ? 4 : 0)
        .background(highlighted == message.id ? Ink.attention.opacity(0.12) : .clear, in: RoundedRectangle(cornerRadius: 14))
        .onHover { hoveredTurn = $0 ? message.id : (hoveredTurn == message.id ? nil : hoveredTurn) }
        .id(message.id)
      }
    }
    if latest?.status == "streaming" && (latest?.text ?? "").isEmpty { ChatThinking() }
  }

  private struct ApprovalBlock {
    let id: String
    let items: [Approval]
  }

  private func approvalBlocks(_ list: [Approval]) -> [ApprovalBlock] {
    var blocks: [ApprovalBlock] = []
    for approval in list {
      if let group = approval.groupId, let index = blocks.firstIndex(where: { $0.id == group }) {
        blocks[index] = ApprovalBlock(id: group, items: blocks[index].items + [approval])
      } else {
        blocks.append(ApprovalBlock(id: approval.groupId ?? approval.id, items: [approval]))
      }
    }
    return blocks
  }

  @ViewBuilder private func approval(_ block: ApprovalBlock) -> some View {
    if block.items.count > 1 {
      ApprovalGroupCard(id: block.id, approvals: block.items, model: model, chatID: sessionID)
    } else if let approval = block.items.first {
      ApprovalCard(approval: approval, model: model, chatID: sessionID)
    }
  }

  private func takeoverCard(_ request: Value) -> some View {
    TakeoverCard(
      takeover: request, model: model, chatID: sessionID,
      takeOver: { openBrowser(takeOver: true) }, openBrowser: { openBrowser(takeOver: false) })
  }

  /// The browser lives beside its chat, so a takeover shows the chat with its browser open.
  private func openBrowser(takeOver: Bool) {
    guard let sessionID else { return }
    let room = ChatRoom.open(sessionID)
    if takeOver { room.takeoverSignal += 1 }
    room.browserOpen = true
    if let showChat { showChat() } else { model.openChat(sessionID) }
  }

  // MARK: Composer

  private var composer: some View {
    VStack(spacing: 6) {
      if let ref = replyTo {
        ComposerReplyBar(
          reference: ref,
          author: ref.authorLabel(agentName: agent?.name),
          onJump: { jumpTo(ref.messageId) },
          onClear: {
            replyTo = nil
            typing = true
          }
        )
      }
      HStack(spacing: 6) {
        TextField("Message \(name)", text: $draft)
          .textFieldStyle(.plain)
          .padding(.horizontal, 12).frame(height: 34)
          .background(Ink.inset, in: Capsule())
          .focused($typing)
          .onSubmit { submit() }
          .onExitCommand { if replyTo != nil { replyTo = nil } }
          .accessibilityLabel("Message \(name)")
        if running {
          Button {
            Task { await stop() }
          } label: {
            Image(systemName: "stop.fill").frame(width: 28, height: 28)
          }
          .buttonStyle(.bordered).clipShape(Circle()).disabled(stopping || sessionID == nil)
          .help("Stop").accessibilityLabel("Stop")
        }
        Button {
          submit()
        } label: {
          Image(systemName: "arrow.up").fontWeight(.semibold).frame(width: 28, height: 28)
        }
        .buttonStyle(.borderedProminent).clipShape(Circle())
        .disabled(draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || sending)
        .help("Send").accessibilityLabel("Send message")
      }
    }
    .padding(.horizontal, 10).padding(.vertical, 9)
  }

  private func submit() {
    let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty, !sending else { return }
    let ref = replyTo
    draft = ""
    replyTo = nil
    Task { await send(text, requestID: UUID().uuidString, replyTo: ref) }
  }

  private func send(_ text: String, requestID: String, replyTo ref: MessageReference? = nil) async {
    sending = true
    failed = nil
    defer { sending = false }
    do {
      var session = sessionID
      if session == nil, let spaceID {
        var body: Value = [:]
        if let agentID = agent?.id { body["agentId"] = .string(agentID) }
        let ensured = try await model.api.call("spaces/\(spaceID.segment)/paired-session", method: "POST", body: body)
        session = ensured["sessionId"].text
        paired(ensured["sessionId"].text, ensured["agentId"].text)
      }
      guard let session else { return }
      var body: Value = ["text": .string(text), "requestId": .string(requestID)]
      if let ref { body["replyTo"] = .string(ref.messageId) }
      try await model.api.call("sessions/\(session.segment)/messages", method: "POST", body: body)
    } catch {
      failed = (text, requestID, ref, "Not sent. \(error.localizedDescription)")
    }
  }

  private func steer(_ message: Message) {
    guard let sessionID, !steeringIDs.contains(message.id) else { return }
    steeringIDs.insert(message.id)
    Task {
      await model.steer(sessionID, messageId: message.id)
      steeringIDs.remove(message.id)
    }
  }

  private func stop() async {
    guard let sessionID else { return }
    stopping = true
    defer { stopping = false }
    _ = try? await model.api.call("sessions/\(sessionID.segment)/cancel", method: "POST")
  }

  // MARK: Text

  /// A message that belongs in the conversation view: what you and the assistant said.
  static func isTurn(_ message: Message) -> Bool {
    (message.role == "user" || message.role == "assistant") && message.visible
      && !message.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  /// The first non-empty line of a reply, without the Markdown marks that read badly in a bubble.
  static func firstLine(_ text: String) -> String {
    for raw in text.split(separator: "\n", omittingEmptySubsequences: true) {
      let line = String(raw)
        .replacingOccurrences(of: #"^\s*(#{1,6}|[-*+>]|\d+[.)])\s+"#, with: "", options: .regularExpression)
        .replacingOccurrences(of: "[*_`]", with: "", options: .regularExpression)
        .trimmingCharacters(in: .whitespaces)
      if !line.isEmpty { return line }
    }
    return ""
  }
}

/// The chat's live view, followed for as long as the card shows.
@MainActor @Observable
final class FloatingChatFeed {
  var conversation: Conversation?
  var older: [Message] = []
  var cursor: String?
  var loadingEarlier = false
  var earlierError: String?
  private var following: String?

  var messages: [Message] {
    let recent = conversation?.items ?? []
    let ids = Set(recent.map(\.id))
    return older.filter { $0.visible && !ids.contains($0.id) } + recent.filter(\.visible)
  }

  func reset() {
    following = nil
    conversation = nil
    older = []
    cursor = nil
    earlierError = nil
  }

  func follow(_ id: String?, api: API) async {
    following = id
    conversation = nil
    older = []
    cursor = nil
    earlierError = nil
    guard let id else { return }
    var delay = 1
    while !Task.isCancelled && following == id {
      do {
        try await api.stream(id) { [weak self] view in
          await self?.receive(view, id: id)
        }
      } catch {
        if Task.isCancelled { return }
        if case ClientError.removed = error { return }
        try? await Task.sleep(for: .seconds(delay))
        delay = min(16, delay * 2)
      }
    }
  }

  private func receive(_ view: Conversation, id: String) {
    guard following == id else { return }
    if view.before == nil { older = [] }
    if older.isEmpty { cursor = view.before }
    conversation = view
  }

  func loadEarlier(api: API, beforeInsert: (() -> Void)? = nil) async {
    guard let id = following, let before = cursor, !loadingEarlier else { return }
    loadingEarlier = true
    earlierError = nil
    defer { loadingEarlier = false }
    do {
      let page = try await api.older(id, before: before)
      guard following == id, cursor == before else { return }
      beforeInsert?()
      let known = Set(older.map(\.id))
      older.insert(contentsOf: page.items.filter { !known.contains($0.id) }, at: 0)
      cursor = page.before == before ? nil : page.before
    } catch {
      earlierError = error.localizedDescription
    }
  }
}
