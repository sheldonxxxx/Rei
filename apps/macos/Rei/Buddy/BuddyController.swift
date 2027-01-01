import AppKit
import Foundation
import Observation
import SwiftUI
import UniformTypeIdentifiers

/// Non-activating transparent floating panel hosting the cut-paper Buddy sprite and peek bubble.
@MainActor
final class BuddySpritePanel: NSPanel {
  init(contentView: NSView) {
    super.init(
      contentRect: NSRect(x: 0, y: 0, width: 256, height: 152),
      styleMask: [.borderless, .nonactivatingPanel],
      backing: .buffered,
      defer: false
    )
    level = .floating
    isOpaque = false
    backgroundColor = .clear
    hasShadow = false
    isMovableByWindowBackground = false
    collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
    hidesOnDeactivate = false
    self.contentView = contentView
  }

  override var canBecomeKey: Bool { false }
  override var canBecomeMain: Bool { false }
}

/// Non-activating panel hosting the Buddy quick-chat card that can accept keyboard focus.
@MainActor
final class BuddyCardPanel: NSPanel {
  init(contentView: NSView) {
    super.init(
      contentRect: NSRect(x: 0, y: 0, width: 368, height: 340),
      styleMask: [.borderless, .nonactivatingPanel],
      backing: .buffered,
      defer: false
    )
    level = .floating
    isOpaque = false
    backgroundColor = .clear
    hasShadow = false
    collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary, .ignoresCycle]
    hidesOnDeactivate = false
    self.contentView = contentView
  }

  override var canBecomeKey: Bool { true }
  override var canBecomeMain: Bool { false }
}

/// Coordinates the two Buddy panels, global hotkeys, perching, live SSE feed, drag-and-drop, and macOS Services.
@MainActor @Observable
final class BuddyController {
  static let shared = BuddyController()

  static let spritePanelSize = CGSize(width: 256, height: 152)
  static let spriteHitSize = CGSize(width: 78, height: 78)

  let preferences = BuddyPreferences()
  let feed = FloatingChatFeed()

  private(set) var workspace: Workspace?
  private(set) var selectedAgentID: String?
  private var followedSessionID: String?
  private(set) var isCardOpen = false
  private(set) var isCardExpanded = false
  var isDraggingOver = false
  var stagedDraft = ""
  var stagedAttachments: [BuddyAttachment] = []
  /// Messages from the card that did not get through.
  var outbox = BuddyOutbox()
  /// Files being read or uploaded. The message waits for all of them.
  private var uploads = 0
  var uploadingAttachments: Bool { uploads > 0 }
  var uploadError: String?
  private(set) var activeAppSnapshot: ActiveAppSnapshot?
  private var peekNotice: String?
  private var peekReplyID: String?
  /// What the bubble says: a notice, or the first line of a reply as it is now.
  var peekText: String? {
    if let peekNotice { return peekNotice }
    guard let peekReplyID, let reply = feed.messages.last(where: { $0.id == peekReplyID }) else { return nil }
    return FloatingChat.firstLine(reply.text)
  }
  /// Where the sprite sits in its panel; the bubble takes the rest.
  private(set) var spriteAtTop = false
  private(set) var spriteAtLeading = false
  /// The height of the screen the card is on, and of what the card shows.
  private(set) var cardScreenHeight: CGFloat = 800
  private var cardContentHeight: CGFloat = 0
  /// Shortcuts another app already holds.
  private(set) var refusedShortcuts: [BuddyShortcut] = []
  private(set) var focusSignal = 0
  private(set) var cursorOffset: CGPoint = .zero
  private(set) var spriteOrigin: CGPoint = .zero
  private(set) var now = Date()

  private var lastActivityAt = Date()
  private var peek = BuddyPeek()
  private var lastSeenNeedsCount = 0
  private var hiddenForFullscreen = false
  private var coveredScreens: [ScreenBox] = []
  private var previousApp: NSRunningApplication?
  private var roamPhase: CGFloat = 0.8

  private var spritePanel: BuddySpritePanel?
  private var cardPanel: BuddyCardPanel?
  private let summonHotKey = HotKey()
  private let toggleHotKey = HotKey()

  private var feedTask: Task<Void, Never>?
  private var tickTask: Task<Void, Never>?
  private var peekTask: Task<Void, Never>?
  private var observers: [NSObjectProtocol] = []
  private var outsideClickMonitor: Any?
  private var mouseMoveMonitor: Any?

  var companionAgent: Agent? { workspace?.companionAgent }

  var activeAgent: Agent? {
    guard let workspace else { return nil }
    return BuddyAgentSelection.resolveAgent(
      selectedAgentID: selectedAgentID,
      companionAgentID: workspace.companionAgentID,
      agents: workspace.agents
    )
  }

  var activeSessionID: String? {
    BuddyAgentSelection.mainSessionID(for: activeAgent)
  }

  var hasUnreadInActiveAgent: Bool {
    guard let id = activeSessionID else { return false }
    return (workspace?.chats.first { $0.id == id }?.unread ?? 0) > 0
  }

  var stateOutput: BuddyStateOutput {
    let model = workspace
    let activeLatest = feed.messages.last { $0.role == "assistant" }
    let streamingText = activeLatest?.status == "streaming" && !activeLatest!.text.isEmpty
    let host = URL(string: feed.conversation?.session.browser?["url"].text ?? "")?.host()
    let linkStatus = LinkHelper.shared.status
    let linkBusy = (linkStatus?.busy ?? 0) > 0 || !(linkStatus?.workspaceActivity.isEmpty ?? true)
    let linkBrowser = linkBusy && (linkStatus?.settings.browser ?? false)
    let linkFolders = !(linkStatus?.workspaceActivity.isEmpty ?? true)
    let linkMcp = linkBusy && (linkStatus?.mcp.contains { $0.running } ?? false)
    let completion = model?.lastCompletion
    let secondsSinceCompletion = completion.map { now.timeIntervalSince($0.at) } ?? .infinity
    let hasError = model?.error != nil || (feed.conversation?.live.runFailure != nil
      && feed.conversation?.live.runFailure != .null)

    return BuddyState.resolve(
      BuddyStateInput(
        isDraggingOver: isDraggingOver,
        isCardOpen: isCardOpen,
        pendingApprovals: model?.pendingApprovals.count ?? 0,
        pendingTakeovers: model?.pendingTakeoverSessions.count ?? 0,
        activeFeedBusy: feed.conversation?.busy == true,
        activeFeedStreamingText: streamingText,
        activeBrowserHost: host,
        runningSessions: model?.runningSessionCount ?? 0,
        linkBusy: linkBusy,
        linkBrowserActive: linkBrowser,
        linkFoldersActive: linkFolders,
        linkMcpActive: linkMcp,
        hasError: hasError,
        recentCompletionFailed: completion?.failed == true,
        recentCompletionSucceeded: completion?.failed == false,
        secondsSinceCompletion: secondsSinceCompletion,
        isSnoozed: preferences.snoozed,
        sleepThresholdSeconds: TimeInterval(preferences.sleepSeconds),
        secondsSinceActivity: now.timeIntervalSince(lastActivityAt)
      )
    )
  }

  private init() {}

  func attach(workspace: Workspace) {
    // The card talks to the server through the workspace it was made with.
    if self.workspace !== workspace { dropCard() }
    self.workspace = workspace
    lastActivityAt = Date()
    updateHotKeys()
    installObservers()
    selectedAgentID = nil
    followedSessionID = nil
    syncActiveSession()
    if preferences.enabled {
      showSpritePanel()
    }
    startTickLoop()
  }

  func detach() {
    dropCard()
    spritePanel?.orderOut(nil)
    feedTask?.cancel()
    feedTask = nil
    tickTask?.cancel()
    tickTask = nil
    clearPeek()
    removeObservers()
    workspace = nil
    updateHotKeys()
    selectedAgentID = nil
    followedSessionID = nil
    feed.reset()
    stagedAttachments = []
    stagedDraft = ""
    outbox = BuddyOutbox()
    uploadError = nil
  }

  func teardown() {
    detach()
    spritePanel = nil
  }

  private func dropCard() {
    closeCard(restoreFocus: false)
    cardPanel?.orderOut(nil)
    cardPanel = nil
    cardContentHeight = 0
  }

  func markActivity() {
    lastActivityAt = Date()
    if preferences.snoozed { preferences.snoozed = false }
  }

  /// Shows or hides Buddy. Hidden, it leaves its shortcuts to other apps.
  func setEnabled(_ enabled: Bool) {
    preferences.enabled = enabled
    updateHotKeys()
    if enabled, workspace != nil {
      showSpritePanel()
      repositionSprite(animated: false)
    } else {
      closeCard(restoreFocus: false)
      spritePanel?.orderOut(nil)
    }
  }

  func toggleEnabled() {
    setEnabled(!preferences.enabled)
  }

  func setPerchMode(_ mode: BuddyPerchMode) {
    preferences.perchMode = mode
    hiddenForFullscreen = false
    repositionSprite(animated: true)
  }

  func updateSummonShortcut(_ shortcut: BuddyShortcut) {
    preferences.summonShortcut = shortcut
    updateHotKeys()
  }

  func resetPosition() {
    preferences.resetPosition()
    hiddenForFullscreen = false
    repositionSprite(animated: true)
  }

  func selectAgent(_ id: String) {
    guard let workspace, workspace.agents.contains(where: { $0.id == id }) else { return }
    markActivity()
    selectedAgentID = id
    syncActiveSession()
  }

  func syncActiveSession() {
    guard let workspace else { return }
    if let selectedAgentID, !workspace.agents.contains(where: { $0.id == selectedAgentID }) {
      self.selectedAgentID = nil
    }
    let target = activeSessionID
    guard followedSessionID != target else { return }
    followedSessionID = target
    peek = BuddyPeek()
    clearPeek()
    feedTask?.cancel()
    feedTask = nil
    feed.reset()
    guard let target else { return }
    feedTask = Task { @MainActor in
      await feed.follow(target, api: workspace.api)
    }
  }

  // MARK: Panels & Summoning

  func toggleCard() {
    if isCardOpen {
      closeCard(restoreFocus: true)
    } else {
      openCard()
    }
  }

  func summonCard() {
    guard workspace != nil else { return }
    if isCardOpen {
      closeCard(restoreFocus: true)
    } else {
      if !preferences.enabled { setEnabled(true) }
      openCard()
    }
  }

  func openCard() {
    guard workspace != nil else { return }
    markActivity()
    clearPeek()

    syncActiveSession()

    if let front = NSWorkspace.shared.frontmostApplication,
      front.processIdentifier != ProcessInfo.processInfo.processIdentifier
    {
      previousApp = front
      activeAppSnapshot = BuddyCapture.captureFrontmostAppSnapshot()
    }

    ensureCardPanel()
    isCardOpen = true
    focusSignal &+= 1
    if !preferences.enabled && spriteOrigin == .zero {
      let (screens, _) = BuddyPerchEngine.currentScreens()
      spriteOrigin = BuddyPerchEngine.screenEdgeFallback(screens: screens, spriteSize: Self.spriteHitSize)
    }
    repositionCard()
    cardPanel?.alphaValue = 1
    cardPanel?.ignoresMouseEvents = false
    cardPanel?.makeKeyAndOrderFront(nil)
    installOutsideClickMonitor()
  }

  func closeCard(restoreFocus: Bool) {
    guard isCardOpen || cardPanel?.isVisible == true else { return }
    isCardOpen = false
    removeOutsideClickMonitor()
    cardPanel?.orderOut(nil)
    if hiddenForFullscreen { spritePanel?.orderOut(nil) }
    if restoreFocus, let prev = previousApp, !prev.isTerminated {
      prev.activate()
    }
  }

  /// Opens a chat in Rei's own window, whatever that window shows or whether it is open.
  func openInRei(_ sessionID: String) {
    closeCard(restoreFocus: false)
    AppModel.shared.openChatInMainWindow(sessionID)
  }

  func toggleExpanded() {
    isCardExpanded.toggle()
    repositionCard()
  }

  /// Hides the card while a picture is taken, and brings it back open.
  func setCardTemporarilyHidden(_ hidden: Bool) {
    guard let cardPanel else { return }
    if hidden {
      cardPanel.alphaValue = 0
      cardPanel.ignoresMouseEvents = true
      pauseOutsideClicks()
    } else {
      cardPanel.alphaValue = 1
      cardPanel.ignoresMouseEvents = false
      isCardOpen = true
      repositionCard()
      cardPanel.makeKeyAndOrderFront(nil)
      resumeOutsideClicks()
    }
  }

  /// Clicks in macOS's own pickers come from outside Rei; they do not close the card.
  func pauseOutsideClicks() { removeOutsideClickMonitor() }

  func resumeOutsideClicks() {
    if isCardOpen { installOutsideClickMonitor() }
  }

  /// The card tells how tall its content is, and its panel follows.
  func cardContentChanged(height: CGFloat) {
    guard height > 0, abs(height - cardContentHeight) >= 1 else { return }
    cardContentHeight = height
    // After this layout pass: the panel's size starts another one.
    Task { @MainActor in self.repositionCard() }
  }

  private func showSpritePanel() {
    guard let workspace else { return }
    if spritePanel == nil {
      let host = NSHostingView(rootView: BuddySpriteView(controller: self))
      host.frame = NSRect(origin: .zero, size: Self.spritePanelSize)
      spritePanel = BuddySpritePanel(contentView: host)
    }
    _ = workspace
    repositionSprite(animated: false)
    if !hiddenForFullscreen {
      spritePanel?.orderFrontRegardless()
    }
  }

  private func ensureCardPanel() {
    guard let workspace else { return }
    if cardPanel == nil {
      let host = NSHostingView(rootView: BuddyCardView(controller: self, model: workspace))
      // The panel's size comes from repositionCard, which keeps it on the screen.
      host.sizingOptions = []
      cardPanel = BuddyCardPanel(contentView: host)
    }
  }

  // MARK: Dragging & Perching

  func dragSprite(to origin: CGPoint) {
    let (screens, _) = BuddyPerchEngine.currentScreens()
    let clamped = BuddyPerchEngine.clamp(origin, size: Self.spriteHitSize, to: screens)
    spriteOrigin = clamped
    setSpritePanelFrame(forSpriteOrigin: clamped, animated: false)
    if isCardOpen { repositionCard() }
  }

  func finishSpriteDrag() {
    markActivity()
    preferences.perchMode = .pinned
    preferences.pinnedPoint = spriteOrigin
    repositionSprite(animated: true)
  }

  func repositionSprite(animated: Bool) {
    guard preferences.enabled, workspace != nil else { return }
    let (screens, primaryHeight) = BuddyPerchEngine.currentScreens()
    guard !screens.isEmpty else { return }

    let windows = BuddyPerchEngine.currentWindows(primaryHeight: primaryHeight)
    let frontPID = NSWorkspace.shared.frontmostApplication?.processIdentifier
    coveredScreens = coveredByFullscreen(windows: windows, screens: screens)

    let target: PerchTarget
    switch preferences.perchMode {
    case .activeWindow:
      target = BuddyPerchEngine.activeWindowPerch(
        windows: windows,
        frontmostPID: frontPID,
        selfPID: ProcessInfo.processInfo.processIdentifier,
        screens: screens,
        spriteSize: Self.spriteHitSize,
        hideInFullscreen: preferences.hideInFullscreen
      )
    case .screenEdge:
      let box = screens[0].visibleFrame
      let pt = BuddyPerchEngine.roamPoint(
        along: box,
        current: spriteOrigin,
        spriteSize: Self.spriteHitSize,
        phase: roamPhase
      )
      target = BuddyPerchEngine.rest(at: pt, spriteSize: Self.spriteHitSize, screens: screens, covered: coveredScreens)
    case .pinned:
      let raw = preferences.pinnedPoint ?? BuddyPerchEngine.screenEdgeFallback(screens: screens, spriteSize: Self.spriteHitSize)
      target = BuddyPerchEngine.rest(
        at: BuddyPerchEngine.clamp(raw, size: Self.spriteHitSize, to: screens), spriteSize: Self.spriteHitSize,
        screens: screens, covered: coveredScreens)
    }

    switch target {
    case .hiddenForFullscreen:
      hiddenForFullscreen = true
      if !isCardOpen {
        spritePanel?.orderOut(nil)
      }
    case .point(let point):
      hiddenForFullscreen = false
      spriteOrigin = point
      setSpritePanelFrame(forSpriteOrigin: point, animated: animated)
      if spritePanel?.isVisible == false {
        spritePanel?.orderFrontRegardless()
      }
    }

    if isCardOpen {
      repositionCard()
    }
  }

  /// The screens a fullscreen app fills, when Buddy hides from those.
  private func coveredByFullscreen(windows: [WindowCandidate], screens: [ScreenBox]) -> [ScreenBox] {
    guard preferences.hideInFullscreen else { return [] }
    return BuddyPerchEngine.fullscreenScreens(
      windows: windows,
      frontmostPID: NSWorkspace.shared.frontmostApplication?.processIdentifier,
      selfPID: ProcessInfo.processInfo.processIdentifier,
      screens: screens
    )
  }

  /// An app can go in or out of fullscreen with no other sign than its window's size.
  private func followFullscreen() {
    guard preferences.enabled, preferences.hideInFullscreen else { return }
    let (screens, primaryHeight) = BuddyPerchEngine.currentScreens()
    let windows = BuddyPerchEngine.currentWindows(primaryHeight: primaryHeight)
    if coveredByFullscreen(windows: windows, screens: screens) != coveredScreens { repositionSprite(animated: false) }
  }

  private func setSpritePanelFrame(forSpriteOrigin origin: CGPoint, animated: Bool) {
    guard let panel = spritePanel else { return }
    // The sprite sits in the corner of its transparent panel that leaves the bubble on the screen.
    let (screens, _) = BuddyPerchEngine.currentScreens()
    let layout = BuddyPerchEngine.spriteLayout(
      origin: origin, spriteSize: Self.spriteHitSize, panelSize: Self.spritePanelSize, screens: screens)
    let moved = layout.atTop != spriteAtTop || layout.atLeading != spriteAtLeading
    if moved {
      spriteAtTop = layout.atTop
      spriteAtLeading = layout.atLeading
    }
    let rect = layout.frame
    if animated && !moved && !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
      NSAnimationContext.runAnimationGroup { ctx in
        ctx.duration = 0.22
        ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
        panel.animator().setFrame(rect, display: true)
      }
    } else {
      panel.setFrame(rect, display: true)
    }
  }

  private func repositionCard() {
    guard let cardPanel else { return }
    let (screens, _) = BuddyPerchEngine.currentScreens()
    guard !screens.isEmpty else { return }
    let spriteRect = CGRect(origin: spriteOrigin, size: Self.spriteHitSize)
    let hostScreen = screens.first { $0.frame.intersects(spriteRect) } ?? screens[0]
    if cardScreenHeight != hostScreen.visibleFrame.height { cardScreenHeight = hostScreen.visibleFrame.height }
    let cardSize = CGSize(
      width: BuddyCardSize.width(expanded: isCardExpanded),
      height: cardContentHeight > 0 ? cardContentHeight : isCardExpanded ? 460 : 320)
    let targetFrame = BuddyPerchEngine.cardFrame(
      anchoredTo: spriteRect,
      cardSize: cardSize,
      in: hostScreen.visibleFrame,
      gap: 10
    )
    cardPanel.setFrame(targetFrame, display: true)
  }

  // MARK: Drag-and-Drop, Paste & Uploads

  func handleDrop(providers: [NSItemProvider], openCardIfClosed: Bool = true) -> Bool {
    guard !providers.isEmpty else { return false }
    markActivity()
    if uploads == 0 { uploadError = nil }
    var accepted = false
    for provider in providers {
      if provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
        accepted = true
        uploads += 1
        provider.loadItem(forTypeIdentifier: UTType.fileURL.identifier, options: nil) { item, _ in
          let url = Self.url(from: item)
          Task { @MainActor in
            await self.received(url, problem: "Couldn’t read that file.", openCard: openCardIfClosed)
          }
        }
      } else if let type = BuddyCapture.pictureType(of: provider) {
        accepted = true
        receivePicture(from: provider, type: type, prefix: "rei-drop", openCard: openCardIfClosed)
      } else if provider.hasItemConformingToTypeIdentifier(UTType.url.identifier) {
        accepted = true
        provider.loadItem(forTypeIdentifier: UTType.url.identifier, options: nil) { item, _ in
          guard let url = Self.url(from: item) else { return }
          Task { @MainActor in
            self.appendDraft(url.absoluteString)
            if openCardIfClosed && !self.isCardOpen { self.openCard() }
          }
        }
      } else if provider.hasItemConformingToTypeIdentifier(UTType.plainText.identifier) {
        accepted = true
        provider.loadObject(ofClass: NSString.self) { item, _ in
          guard let text = item as? String, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
          Task { @MainActor in
            self.appendDraft(text)
            if openCardIfClosed && !self.isCardOpen { self.openCard() }
          }
        }
      }
    }
    return accepted
  }

  func handlePasteProviders(_ providers: [NSItemProvider]) {
    for provider in providers {
      guard let type = BuddyCapture.pictureType(of: provider) else { continue }
      if uploads == 0 { uploadError = nil }
      receivePicture(from: provider, type: type, prefix: "rei-paste", openCard: false)
      return
    }
  }

  private nonisolated static func url(from item: NSSecureCoding?) -> URL? {
    if let direct = item as? URL { return direct }
    return (item as? Data).flatMap { URL(dataRepresentation: $0, relativeTo: nil) }
  }

  /// A dropped or pasted picture may come in any format, not only as PNG.
  private func receivePicture(from provider: NSItemProvider, type: String, prefix: String, openCard: Bool) {
    uploads += 1
    provider.loadDataRepresentation(forTypeIdentifier: type) { data, _ in
      let url = data.flatMap { try? BuddyCapture.writePicture($0, type: type, prefix: prefix) }
      Task { @MainActor in
        await self.received(url, problem: "Couldn’t read that picture.", openCard: openCard)
      }
    }
  }

  /// Uploads what a drop or paste brought. It was counted in `uploads` when it arrived.
  private func received(_ url: URL?, problem: String, openCard: Bool) async {
    defer { uploads -= 1 }
    if openCard && !isCardOpen { self.openCard() }
    if let url {
      await uploadAttachments([url])
    } else {
      uploadError = problem
    }
  }

  func appendDraft(_ snippet: String) {
    let trimmed = snippet.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }
    if stagedDraft.isEmpty {
      stagedDraft = trimmed
    } else {
      stagedDraft += "\n" + trimmed
    }
    focusSignal &+= 1
  }

  func uploadAttachments(_ urls: [URL]) async {
    defer { for url in urls { BuddyFiles.discard(url) } }
    guard let workspace, let sessionID = activeSessionID else { return }
    if uploads == 0 { uploadError = nil }
    uploads += 1
    defer { uploads -= 1 }
    for url in urls {
      do {
        let reply = try await workspace.api.call("sessions/\(sessionID.segment)/attachments", method: "POST", file: url)
        guard self.workspace === workspace else { return }
        let attachment = reply["attachment"]
        let fileId = attachment["fileId"]
        let versionId = attachment["versionId"]
        guard fileId != .null, versionId != .null else { throw ClientError.incompatible }
        stagedAttachments.append(
          BuddyAttachment(
            id: UUID().uuidString,
            name: attachment["name"].text.isEmpty ? url.lastPathComponent : attachment["name"].text,
            fileId: fileId,
            versionId: versionId
          )
        )
      } catch {
        if self.workspace === workspace { uploadError = "Upload failed: \(error.localizedDescription)" }
      }
    }
  }

  func removeAttachment(_ id: String) {
    stagedAttachments.removeAll { $0.id == id }
  }

  /// Puts a message that was not sent back in the message box, in front of what is there.
  func editUnsent(_ id: String, replyTo: inout MessageReference?) {
    var draft = stagedDraft
    var files = stagedAttachments
    outbox.edit(id, draft: &draft, files: &files, replyTo: &replyTo)
    stagedDraft = draft
    stagedAttachments = files
    focusSignal &+= 1
  }

  // MARK: Timers, Hotkeys & Observers

  /// Takes the system-wide shortcuts while Buddy shows, and gives them back to other apps otherwise.
  private func updateHotKeys() {
    summonHotKey.unregister()
    toggleHotKey.unregister()
    var refused: [BuddyShortcut] = []
    if workspace != nil && preferences.enabled {
      let summon = preferences.summonShortcut
      if !summon.isOff {
        let taken = summonHotKey.register(keyCode: summon.keyCode, modifiers: summon.modifiers) {
          BuddyController.shared.summonCard()
        }
        if !taken { refused.append(summon) }
      }
      let toggle = BuddyShortcut.toggleVisibility
      let taken = toggleHotKey.register(keyCode: toggle.keyCode, modifiers: toggle.modifiers) {
        BuddyController.shared.toggleEnabled()
      }
      if !taken { refused.append(toggle) }
    }
    refusedShortcuts = refused
  }

  private func startTickLoop() {
    tickTask?.cancel()
    tickTask = Task { @MainActor [weak self] in
      var ticks = 0
      while !Task.isCancelled, let self {
        self.now = Date()
        self.syncActiveSession()
        self.checkPeekAndWake()
        self.updateCursorGaze()
        if ticks % 2 == 0 { self.followFullscreen() }

        if self.preferences.enabled && !self.isCardOpen && self.preferences.perchMode == .screenEdge {
          self.roamPhase += 0.04
          if ticks % 4 == 0 {
            self.repositionSprite(animated: true)
          }
        }
        if self.preferences.enabled && ticks % 4 == 0 && LinkHelper.shared.available {
          await LinkHelper.shared.refresh()
        }
        ticks &+= 1
        try? await Task.sleep(for: .seconds(1))
      }
    }
  }

  private func checkPeekAndWake() {
    if feed.conversation != nil {
      let latest = feed.messages.last { $0.role == "assistant" }
      let hasText = latest.map { !FloatingChat.firstLine($0.text).isEmpty } ?? false
      if peek.shows(latest?.id, hasText: hasText, visible: isCardOpen) && preferences.enabled {
        showPeek(reply: latest?.id)
        markActivity()
      }
    }

    let waiting = (workspace?.pendingApprovals.count ?? 0) + (workspace?.pendingTakeoverSessions.count ?? 0)
    if waiting > lastSeenNeedsCount {
      markActivity()
      if !isCardOpen && preferences.enabled {
        showPeek(notice: waiting == 1 ? "Approval waiting for you." : "\(waiting) requests waiting for you.")
      }
    }
    lastSeenNeedsCount = waiting
  }

  private func showPeek(notice: String? = nil, reply: String? = nil) {
    peekNotice = notice
    peekReplyID = reply
    peekTask?.cancel()
    peekTask = Task { @MainActor [weak self] in
      try? await Task.sleep(for: .seconds(4))
      if !Task.isCancelled { self?.clearPeek() }
    }
  }

  private func clearPeek() {
    peekTask?.cancel()
    peekTask = nil
    peekNotice = nil
    peekReplyID = nil
  }

  private func updateCursorGaze() {
    guard preferences.enabled, !hiddenForFullscreen, !isCardOpen else {
      cursorOffset = .zero
      return
    }
    let mouse = NSEvent.mouseLocation
    let center = CGPoint(x: spriteOrigin.x + Self.spriteHitSize.width / 2, y: spriteOrigin.y + Self.spriteHitSize.height / 2)
    let dx = mouse.x - center.x
    let dy = center.y - mouse.y // invert Y for Canvas space
    let dist = hypot(dx, dy)
    if dist < 140 && dist > 1 {
      cursorOffset = CGPoint(x: dx / dist, y: dy / dist)
    } else {
      cursorOffset = .zero
    }
  }

  private func installObservers() {
    removeObservers()
    let wsCenter = NSWorkspace.shared.notificationCenter
    observers.append(
      wsCenter.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main) { [weak self] _ in
        MainActor.assumeIsolated {
          self?.repositionSprite(animated: true)
        }
      }
    )
    observers.append(
      wsCenter.addObserver(forName: NSWorkspace.activeSpaceDidChangeNotification, object: nil, queue: .main) { [weak self] _ in
        MainActor.assumeIsolated {
          self?.repositionSprite(animated: false)
        }
      }
    )
    observers.append(
      NotificationCenter.default.addObserver(forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main) { [weak self] _ in
        MainActor.assumeIsolated {
          self?.repositionSprite(animated: false)
        }
      }
    )
  }

  private func removeObservers() {
    let wsCenter = NSWorkspace.shared.notificationCenter
    for observer in observers {
      wsCenter.removeObserver(observer)
      NotificationCenter.default.removeObserver(observer)
    }
    observers.removeAll()
  }

  private func installOutsideClickMonitor() {
    removeOutsideClickMonitor()
    outsideClickMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) { [weak self] _ in
      MainActor.assumeIsolated {
        guard let self, self.isCardOpen else { return }
        let location = NSEvent.mouseLocation
        let inCard = self.cardPanel?.frame.contains(location) ?? false
        let inSprite = self.spritePanel?.frame.contains(location) ?? false
        if !inCard && !inSprite {
          self.closeCard(restoreFocus: false)
        }
      }
    }
  }

  private func removeOutsideClickMonitor() {
    if let outsideClickMonitor {
      NSEvent.removeMonitor(outsideClickMonitor)
      self.outsideClickMonitor = nil
    }
    if let mouseMoveMonitor {
      NSEvent.removeMonitor(mouseMoveMonitor)
      self.mouseMoveMonitor = nil
    }
  }
}

/// macOS Services handler ("Ask Rei Buddy") for passing selected text from any app without Accessibility permission.
final class BuddyServicesProvider: NSObject {
  @MainActor static let shared = BuddyServicesProvider()

  @objc func askReiBuddy(
    _ pboard: NSPasteboard,
    userData: String?,
    error: AutoreleasingUnsafeMutablePointer<NSString?>
  ) {
    guard let text = pboard.string(forType: .string), !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
      return
    }
    Task { @MainActor in
      BuddyController.shared.appendDraft(text)
      if BuddyController.shared.workspace == nil {
        // Signed out: the text waits in the card until there is someone to send it to.
        AppModel.shared.showMainWindow()
      } else {
        BuddyController.shared.openCard()
      }
    }
  }
}
