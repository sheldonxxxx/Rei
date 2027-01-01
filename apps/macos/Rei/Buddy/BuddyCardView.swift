import AppKit
import SwiftUI
import UniformTypeIdentifiers

/// Floating quick-chat card anchored beside Buddy with cross-session triage, live transcript, attachments, and capture.
struct BuddyCardView: View {
  @Bindable var controller: BuddyController
  let model: Workspace
  @FocusState private var composerFocused: Bool
  @State private var following = true
  @State private var scrollAnchor = TopScrollAnchor()
  @State private var replyTo: MessageReference?
  @State private var captureError: String?
  @State private var hoveredTurn: String?
  @State private var sending = false
  @State private var stopping = false
  @State private var steeringIDs: Set<String> = []
  @State private var sendError: String?
  @State private var isDropTargeted = false

  private var sessionID: String? { controller.activeSessionID }
  private var agent: Agent? { controller.activeAgent }
  private var name: String { agent?.name ?? "Assistant" }
  private var messages: [Message] { controller.feed.messages }
  private var latest: Message? { messages.last { $0.role == "assistant" } }
  private var running: Bool { sending || controller.feed.conversation?.busy == true }
  private var stateOutput: BuddyStateOutput { controller.stateOutput }
  private var expanded: Bool { controller.isCardExpanded }

  private var triageApprovals: [Approval] { model.pendingApprovals }
  private var triageTakeovers: [BuddyTakeover] {
    model.chats.compactMap { BuddyTakeover(sessionID: $0.id, title: $0.name, browser: $0.browser) }
  }
  private var waiting: Bool { !triageApprovals.isEmpty || !triageTakeovers.isEmpty }
  private var limits: (requests: CGFloat, conversation: CGFloat) {
    BuddyCardSize.limits(screenHeight: controller.cardScreenHeight, expanded: expanded, waiting: waiting)
  }
  private var unsent: [BuddyMessage] { controller.outbox.unsent(in: sessionID) }

  var body: some View {
    card
      .fixedSize(horizontal: false, vertical: true)
      .background {
        GeometryReader { space in
          Color.clear.onChange(of: space.size.height, initial: true) { _, height in
            controller.cardContentChanged(height: height)
          }
        }
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
      .environment(\.openChat, OpenChatAction { BuddyController.shared.openInRei($0) })
  }

  private var card: some View {
    VStack(spacing: 0) {
      header
      Divider()
      if waiting {
        ScrollView {
          triageSection
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
        }
        .frame(maxHeight: limits.requests)
        .fixedSize(horizontal: false, vertical: true)
        Divider()
      }
      conversationBody
      ForEach(unsent) { unsentRow($0) }
      if let err = sendError ?? captureError ?? controller.uploadError {
        HStack(spacing: 8) {
          Text(err).font(.caption).foregroundStyle(Ink.error).lineLimit(2)
          Spacer(minLength: 4)
          Button("Dismiss") {
            sendError = nil
            captureError = nil
            controller.uploadError = nil
          }
          .buttonStyle(.link).font(.caption)
        }
        .padding(.horizontal, 12)
        .padding(.bottom, 6)
      }
      Divider()
      composer
    }
    .frame(width: BuddyCardSize.width(expanded: expanded))
    .foregroundStyle(Ink.primary)
    .tint(Ink.accent)
    .background(Ink.card, in: RoundedRectangle(cornerRadius: 22))
    .overlay {
      RoundedRectangle(cornerRadius: 22)
        .strokeBorder(isDropTargeted ? Ink.accent : Ink.divider, lineWidth: isDropTargeted ? 2 : 1)
        .allowsHitTesting(false)
    }
    .shadow(color: .black.opacity(0.24), radius: 20, y: 8)
    .onDrop(of: [.fileURL, .image, .url, .plainText], isTargeted: $isDropTargeted) { providers in
      controller.handleDrop(providers: providers, openCardIfClosed: false)
    }
    .onAppear {
      composerFocused = true
    }
    .onChange(of: controller.focusSignal) {
      composerFocused = true
    }
    .onChange(of: controller.isCardOpen) { _, open in
      if open { composerFocused = true }
    }
    .onChange(of: sessionID) {
      replyTo = nil
      sendError = nil
      captureError = nil
    }
    .accessibilityElement(children: .contain)
    .accessibilityLabel("\(name) quick chat")
  }

  // MARK: Header

  private var header: some View {
    HStack(spacing: 8) {
      AgentAvatar(value: agent?.avatar, size: 30)
      VStack(alignment: .leading, spacing: 1) {
        agentSwitcherMenu
        Text(stateOutput.statusLabel)
          .font(.caption)
          .foregroundStyle(stateOutput.mood == .needsYou ? Ink.attentionText : Ink.support)
          .lineLimit(1)
      }
      Spacer(minLength: 4)
      if let sessionID {
        IconButton("Open in Rei", systemImage: "arrow.up.forward.square") { controller.openInRei(sessionID) }
      }
      IconButton(
        expanded ? "Collapse Conversation" : "Expand Conversation",
        systemImage: expanded ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right"
      ) {
        controller.toggleExpanded()
      }
      IconButton("Close", systemImage: "xmark") {
        controller.closeCard(restoreFocus: true)
      }
    }
    .padding(.leading, 12)
    .padding(.trailing, 8)
    .padding(.vertical, 9)
  }

  private var agentSwitcherMenu: some View {
    Menu {
      ForEach(model.agents) { item in
        let homeChat = model.chats.first { $0.id == item.homeSessionId }
        let title = BuddyAgentSelection.agentMenuTitle(agent: item, homeChat: homeChat)
        Button {
          controller.selectAgent(item.id)
        } label: {
          if agent?.id == item.id {
            Label(title, systemImage: "checkmark")
          } else {
            Text(title)
          }
        }
      }
    } label: {
      HStack(spacing: 4) {
        Text(name)
          .font(.callout.weight(.semibold))
          .foregroundStyle(Ink.primary)
          .lineLimit(1)
        Image(systemName: "chevron.down")
          .font(.system(size: 10, weight: .semibold))
          .foregroundStyle(Ink.support)
      }
      .contentShape(Rectangle())
    }
    .menuStyle(.button)
    .buttonStyle(.plain)
    .menuIndicator(.hidden)
    .help("Switch agent")
    .accessibilityLabel("Switch agent")
  }

  // MARK: Conversation & Triage

  private var conversationBody: some View {
    let height = limits.conversation
    return ScrollViewReader { proxy in
      Scroller {
        VStack(alignment: .leading, spacing: 10) {
          if expanded {
            historyRows
          } else {
            compactReply
          }
          Color.clear.frame(height: 1).id("buddy-end")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .followsBottom($following)
        .loadsOlderAtTop(
          anchor: scrollAnchor,
          enabled: expanded && controller.feed.cursor != nil && !controller.feed.loadingEarlier
            && controller.feed.earlierError == nil,
          threshold: 140
        ) {
          Task {
            await controller.feed.loadEarlier(api: model.api, beforeInsert: { scrollAnchor.preparePrepend() })
          }
        }
      }
      .defaultScrollAnchor(.bottom)
      .frame(height: expanded ? height : nil)
      .frame(maxHeight: height)
      .fixedSize(horizontal: false, vertical: !expanded)
      .onAppear { proxy.scrollTo("buddy-end", anchor: .bottom) }
      .onChange(of: sessionID) {
        following = true
        proxy.scrollTo("buddy-end", anchor: .bottom)
      }
      .onChange(of: messages.last?.id) {
        if following { proxy.scrollTo("buddy-end", anchor: .bottom) }
      }
      .onChange(of: latest?.text) {
        if !expanded { proxy.scrollTo("buddy-end", anchor: .bottom) }
      }
    }
  }

  @ViewBuilder
  private var triageSection: some View {
    let count = triageApprovals.count + triageTakeovers.count
    if count > 0 {
      VStack(alignment: .leading, spacing: 8) {
        HStack(spacing: 6) {
          Image(systemName: "hand.raised.fill").font(.caption).foregroundStyle(Ink.attention)
          Text(count == 1 ? "1 request waiting" : "\(count) requests waiting")
            .font(.caption.weight(.semibold))
            .foregroundStyle(Ink.attentionText)
          Spacer()
        }
        ForEach(groupedApprovals(triageApprovals), id: \.id) { group in
          if group.items.count > 1 {
            ApprovalGroupCard(
              id: group.id,
              approvals: group.items,
              model: model,
              chatID: sessionID
            )
          } else if let approval = group.items.first {
            ApprovalCard(approval: approval, model: model, chatID: sessionID) {
              Task { await model.refreshPendingApprovals() }
            }
          }
        }
        ForEach(triageTakeovers) { takeover in
          let chat = takeover.sessionID
          VStack(alignment: .leading, spacing: 4) {
            if chat != sessionID {
              ChatLink(model: model, id: chat, title: takeover.title).font(.caption)
            }
            // Its own chat, so it can be answered here whatever chat the card shows.
            TakeoverCard(
              takeover: takeover.request,
              model: model,
              chatID: chat,
              takeOver: { openTakeover(sessionID: chat, takeOver: true) },
              openBrowser: { openTakeover(sessionID: chat, takeOver: false) }
            )
          }
        }
      }
      .padding(8)
      .background(Ink.attentionSoft.opacity(0.65), in: RoundedRectangle(cornerRadius: 14))
    }
  }

  private struct ApprovalBlock {
    let id: String
    let items: [Approval]
  }

  private func groupedApprovals(_ list: [Approval]) -> [ApprovalBlock] {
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

  private func openTakeover(sessionID: String, takeOver: Bool) {
    guard !sessionID.isEmpty else { return }
    let room = ChatRoom.open(sessionID)
    if takeOver { room.takeoverSignal += 1 }
    room.browserOpen = true
    controller.openInRei(sessionID)
  }

  @ViewBuilder
  private var compactReply: some View {
    if let latest, !latest.text.isEmpty {
      VStack(alignment: .leading, spacing: 4) {
        Reading(text: latest.text, model: model, attachments: latest.attachments ?? [])
          .font(.system(size: 14))
        if latest.canReference {
          IconButton("Reply", systemImage: "arrowshape.turn.up.left") {
            replyTo = latest.makeReference()
            composerFocused = true
          }
          .foregroundStyle(Ink.support)
        }
      }
    } else if latest?.status == "streaming" || running {
      ChatThinking()
    } else if !waiting {
      Text("Ask \(name) anything, or drop a file or screenshot here.")
        .font(.callout)
        .foregroundStyle(Ink.support)
        .padding(.vertical, 6)
    }
  }

  @ViewBuilder
  private var historyRows: some View {
    let rows = Message.waitingCardsLast(messages).filter { FloatingChat.isTurn($0) }
    if controller.feed.loadingEarlier {
      HStack(spacing: 8) {
        Spacer()
        ProgressView().controlSize(.small)
        Text("Loading earlier messages…").font(.caption).foregroundStyle(Ink.support)
        Spacer()
      }
    }
    if rows.isEmpty && !running {
      Text("Nothing here yet.").font(.callout).foregroundStyle(Ink.support)
    }
    ForEach(rows) { message in
      if message.role == "user" {
        let steerable = sessionID != nil && message.canSteer(sessionOrigin: controller.feed.conversation?.session.origin)
        let isSteering = steeringIDs.contains(message.id)
        VStack(alignment: .trailing, spacing: 2) {
          ChatTrailing {
            VStack(alignment: .leading, spacing: 6) {
              if let ref = message.replyTo {
                ReplyQuoteView(
                  reference: ref,
                  author: ref.authorLabel(agentName: agent?.name),
                  onJump: {}
                )
              }
              Text(message.text).font(.system(size: 14)).textSelection(.enabled)
            }
            .mineBubble(onCard: true, compact: true)
            .contextMenu {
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
        }
        .id(message.id)
      } else {
        VStack(alignment: .leading, spacing: 2) {
          Reading(text: message.text, model: model, fits: true, attachments: message.attachments ?? [])
            .font(.system(size: 14))
            .padding(.horizontal, 14)
            .padding(.vertical, 9)
            .background(Ink.reply, in: RoundedRectangle(cornerRadius: ChatMetrics.corner))
          if message.canReference {
            IconButton("Reply", systemImage: "arrowshape.turn.up.left") {
              replyTo = message.makeReference()
              composerFocused = true
            }
            .foregroundStyle(Ink.support)
            .opacity(hoveredTurn == message.id ? 1 : 0.0001)
          }
        }
        .onHover { hoveredTurn = $0 ? message.id : (hoveredTurn == message.id ? nil : hoveredTurn) }
        .id(message.id)
      }
    }
    if latest?.status == "streaming" && (latest?.text ?? "").isEmpty {
      ChatThinking()
    }
  }

  // MARK: Composer

  /// A message that did not get through. What was typed since stays in the message box.
  private func unsentRow(_ message: BuddyMessage) -> some View {
    VStack(alignment: .leading, spacing: 3) {
      Text(message.text.isEmpty ? message.files.map(\.name).joined(separator: ", ") : message.text)
        .font(.callout).lineLimit(1)
      HStack(spacing: 10) {
        Text(message.error).font(.caption).foregroundStyle(Ink.error).lineLimit(2)
        Spacer(minLength: 4)
        Button("Edit") { controller.editUnsent(message.id, replyTo: &replyTo) }
        Button("Retry") {
          if let again = controller.outbox.take(message.id) { send(again) }
        }
      }
      .buttonStyle(.link).font(.caption)
      .disabled(sending)
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .padding(.horizontal, 12)
    .padding(.bottom, 6)
  }

  private var composer: some View {
    VStack(spacing: 6) {
      if let ref = replyTo {
        ComposerReplyBar(
          reference: ref,
          author: ref.authorLabel(agentName: agent?.name),
          onJump: {},
          onClear: {
            replyTo = nil
            composerFocused = true
          }
        )
      }

      if !controller.stagedAttachments.isEmpty || controller.uploadingAttachments {
        ScrollView(.horizontal, showsIndicators: false) {
          HStack(spacing: 6) {
            ForEach(controller.stagedAttachments) { item in
              HStack(spacing: 5) {
                Image(systemName: "paperclip").font(.caption2).foregroundStyle(Ink.support)
                Text(item.name).font(.caption).lineLimit(1)
                Button {
                  controller.removeAttachment(item.id)
                } label: {
                  Image(systemName: "xmark.circle.fill").font(.caption).foregroundStyle(Ink.support)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Remove \(item.name)")
              }
              .padding(.horizontal, 8)
              .padding(.vertical, 4)
              .background(Ink.inset, in: Capsule())
            }
            if controller.uploadingAttachments {
              HStack(spacing: 4) {
                ProgressView().controlSize(.mini)
                Text("Uploading…").font(.caption).foregroundStyle(Ink.support)
              }
              .padding(.horizontal, 8)
              .padding(.vertical, 4)
            }
          }
        }
      }

      HStack(spacing: 6) {
        captureMenu
        TextField("Message \(name)", text: $controller.stagedDraft)
          .textFieldStyle(.plain)
          .padding(.horizontal, 11)
          .frame(height: 34)
          .background(Ink.inset, in: Capsule())
          .focused($composerFocused)
          .onSubmit { submit() }
          .onExitCommand {
            if replyTo != nil {
              replyTo = nil
            } else {
              controller.closeCard(restoreFocus: true)
            }
          }
          .onPasteCommand(of: [.png, .tiff, .image]) { providers in
            controller.handlePasteProviders(providers)
          }
          .accessibilityLabel("Message \(name)")

        if running {
          Button {
            Task { await stop() }
          } label: {
            Image(systemName: "stop.fill")
              .font(.system(size: 11, weight: .semibold))
              .foregroundStyle(Ink.primary)
              .frame(width: 28, height: 28)
              .background(Ink.inset, in: Circle())
              .overlay { Circle().strokeBorder(Ink.divider, lineWidth: 1) }
          }
          .buttonStyle(.plain)
          .disabled(stopping || sessionID == nil)
          .help("Stop")
          .accessibilityLabel("Stop")
        }

        Button {
          submit()
        } label: {
          Image(systemName: "arrow.up")
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(cannotSend ? Ink.support : Ink.canvas)
            .frame(width: 28, height: 28)
            .background(cannotSend ? Ink.inset : Ink.accent, in: Circle())
        }
        .buttonStyle(.plain)
        .disabled(cannotSend)
        .help("Send")
        .accessibilityLabel("Send message")
      }
    }
    .padding(.horizontal, 10)
    .padding(.vertical, 9)
  }

  private var cannotSend: Bool {
    sending
      || controller.uploadingAttachments
      || (controller.stagedDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        && controller.stagedAttachments.isEmpty)
  }

  private var captureMenu: some View {
    Menu {
      if let app = controller.activeAppSnapshot {
        Button("Capture \(app.name) Window", systemImage: "macwindow") {
          Task { await runCapture { try await BuddyCapture.captureWindow(pid: app.pid) } }
        }
      }
      Button("Capture Region…", systemImage: "crop") {
        Task { await runCapture { try await BuddyCapture.captureRegion() } }
      }
      Button("Pick Window or Screen…", systemImage: "rectangle.on.rectangle") {
        Task { await runCapture { try await BuddyCapture.captureWithSystemPicker() } }
      }
      Divider()
      Button("Attach File…", systemImage: "paperclip") {
        attachFile()
      }
    } label: {
      Image(systemName: "camera.viewfinder")
        .font(.system(size: 14))
        .foregroundStyle(Ink.support)
        .frame(width: 28, height: 28)
        .contentShape(Circle())
    }
    .menuStyle(.borderlessButton)
    .menuIndicator(.hidden)
    .fixedSize()
    .help("Capture screen or attach file")
    .accessibilityLabel("Capture screen or attach file")
  }

  private func runCapture(_ action: @escaping @MainActor () async throws -> URL) async {
    captureError = nil
    let wasOpen = controller.isCardOpen
    if wasOpen { controller.setCardTemporarilyHidden(true) }
    try? await Task.sleep(for: .milliseconds(120))
    defer {
      if wasOpen { controller.setCardTemporarilyHidden(false) }
      composerFocused = true
    }
    do {
      let url = try await action()
      await controller.uploadAttachments([url])
    } catch BuddyCaptureError.cancelled {
      return
    } catch {
      captureError = error.localizedDescription
    }
  }

  private func attachFile() {
    let panel = NSOpenPanel()
    panel.allowsMultipleSelection = true
    panel.canChooseDirectories = false
    panel.canChooseFiles = true
    controller.pauseOutsideClicks()
    defer { controller.resumeOutsideClicks() }
    guard panel.runModal() == .OK else { return }
    let urls = panel.urls
    Task { await controller.uploadAttachments(urls) }
  }

  private func submit() {
    let text = controller.stagedDraft.trimmingCharacters(in: .whitespacesAndNewlines)
    let files = controller.stagedAttachments
    guard (!text.isEmpty || !files.isEmpty), !sending, !controller.uploadingAttachments else { return }
    guard let sessionID else {
      sendError = "No active chat selected."
      return
    }
    let message = controller.outbox.compose(text, files: files, replyTo: replyTo, in: sessionID)
    controller.stagedDraft = ""
    controller.stagedAttachments = []
    replyTo = nil
    send(message)
  }

  private func send(_ message: BuddyMessage) {
    guard !sending else { return }
    sendError = nil
    sending = true
    Task {
      defer { sending = false }
      do {
        try await model.api.call(
          "sessions/\(message.sessionID.segment)/messages", method: "POST", body: message.body)
        controller.markActivity()
      } catch {
        // Signed out meanwhile: the message does not go to the next account.
        guard controller.workspace === model else { return }
        controller.outbox.failed(message, error: "Not sent. \(error.localizedDescription)")
      }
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
}
