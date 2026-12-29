import AppKit
import Foundation
import Observation
import SwiftUI
import UniformTypeIdentifiers

struct BuddyAttachment: Identifiable, Equatable {
  let id: String
  let name: String
  let fileId: Value
  let versionId: Value
}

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
  private(set) var uploadingAttachments = false
  var uploadError: String?
  private(set) var activeAppSnapshot: ActiveAppSnapshot?
  private(set) var peekText: String?
  private(set) var focusSignal = 0
  private(set) var cursorOffset: CGPoint = .zero
  private(set) var spriteOrigin: CGPoint = .zero
  private(set) var now = Date()

  private var lastActivityAt = Date()
  private var lastSeenReplyID: String?
  private var lastSeenNeedsCount = 0
  private var hiddenForFullscreen = false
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
    self.workspace = workspace
    lastActivityAt = Date()
    registerHotKeys()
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
    closeCard(restoreFocus: false)
    spritePanel?.orderOut(nil)
    cardPanel?.orderOut(nil)
    feedTask?.cancel()
    feedTask = nil
    tickTask?.cancel()
    tickTask = nil
    peekTask?.cancel()
    peekTask = nil
    summonHotKey.unregister()
    toggleHotKey.unregister()
    removeObservers()
    workspace = nil
    selectedAgentID = nil
    followedSessionID = nil
    feed.reset()
    stagedAttachments = []
    stagedDraft = ""
  }

  func teardown() {
    detach()
    spritePanel = nil
    cardPanel = nil
  }

  func markActivity() {
    lastActivityAt = Date()
    if preferences.snoozed { preferences.snoozed = false }
  }

  func setEnabled(_ enabled: Bool) {
    preferences.enabled = enabled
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
    if workspace != nil {
      registerHotKeys()
    }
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
    lastSeenReplyID = nil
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
      if !preferences.enabled {
        preferences.enabled = true
        showSpritePanel()
      }
      openCard()
    }
  }

  func openCard() {
    guard workspace != nil else { return }
    markActivity()
    peekText = nil
    peekTask?.cancel()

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
    repositionCard()
    cardPanel?.makeKeyAndOrderFront(nil)
    installOutsideClickMonitor()
  }

  func closeCard(restoreFocus: Bool) {
    guard isCardOpen || cardPanel?.isVisible == true else { return }
    isCardOpen = false
    removeOutsideClickMonitor()
    cardPanel?.orderOut(nil)
    if restoreFocus, let prev = previousApp, !prev.isTerminated {
      prev.activate()
    }
  }

  func toggleExpanded() {
    isCardExpanded.toggle()
    repositionCard()
  }

  func setCardTemporarilyHidden(_ hidden: Bool) {
    guard let cardPanel else { return }
    if hidden {
      cardPanel.alphaValue = 0
      cardPanel.ignoresMouseEvents = true
    } else {
      cardPanel.alphaValue = 1
      cardPanel.ignoresMouseEvents = false
      cardPanel.makeKeyAndOrderFront(nil)
    }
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

    let target: PerchTarget
    switch preferences.perchMode {
    case .activeWindow:
      let windows = BuddyPerchEngine.currentWindows(primaryHeight: primaryHeight)
      let frontPID = NSWorkspace.shared.frontmostApplication?.processIdentifier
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
      target = .point(pt)
    case .pinned:
      let raw = preferences.pinnedPoint ?? BuddyPerchEngine.screenEdgeFallback(screens: screens, spriteSize: Self.spriteHitSize)
      target = .point(BuddyPerchEngine.clamp(raw, size: Self.spriteHitSize, to: screens))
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

  private func setSpritePanelFrame(forSpriteOrigin origin: CGPoint, animated: Bool) {
    guard let panel = spritePanel else { return }
    // Align the hit-test sprite in the bottom-right corner of the transparent spritePanel (room for peek bubbles).
    let panelOrigin = CGPoint(
      x: origin.x - (Self.spritePanelSize.width - Self.spriteHitSize.width),
      y: origin.y - 4
    )
    let rect = NSRect(origin: panelOrigin, size: Self.spritePanelSize)
    if animated && !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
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
    let cardSize = CGSize(width: isCardExpanded ? 560 : 368, height: isCardExpanded ? 460 : 320)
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
    var accepted = false
    for provider in providers {
      if provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
        accepted = true
        provider.loadItem(forTypeIdentifier: UTType.fileURL.identifier, options: nil) { item, _ in
          let url: URL? =
            if let direct = item as? URL { direct }
            else if let data = item as? Data { URL(dataRepresentation: data, relativeTo: nil) }
            else { nil }
          guard let url else { return }
          Task { @MainActor in
            if openCardIfClosed && !self.isCardOpen { self.openCard() }
            await self.uploadAttachments([url])
          }
        }
      } else if provider.hasItemConformingToTypeIdentifier(UTType.image.identifier) {
        accepted = true
        provider.loadDataRepresentation(forTypeIdentifier: UTType.png.identifier) { data, _ in
          guard let data, let url = try? BuddyCapture.writeTempImageData(data, fileExtension: "png", prefix: "rei-drop")
          else { return }
          Task { @MainActor in
            if openCardIfClosed && !self.isCardOpen { self.openCard() }
            await self.uploadAttachments([url])
          }
        }
      } else if provider.hasItemConformingToTypeIdentifier(UTType.url.identifier) {
        accepted = true
        provider.loadItem(forTypeIdentifier: UTType.url.identifier, options: nil) { item, _ in
          let url: URL? =
            if let direct = item as? URL { direct }
            else if let data = item as? Data { URL(dataRepresentation: data, relativeTo: nil) }
            else { nil }
          guard let url else { return }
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
      if provider.hasItemConformingToTypeIdentifier(UTType.png.identifier) {
        provider.loadDataRepresentation(forTypeIdentifier: UTType.png.identifier) { data, _ in
          guard let data, let url = try? BuddyCapture.writeTempImageData(data) else { return }
          Task { @MainActor in await self.uploadAttachments([url]) }
        }
        return
      }
      if provider.hasItemConformingToTypeIdentifier(UTType.tiff.identifier) {
        provider.loadDataRepresentation(forTypeIdentifier: UTType.tiff.identifier) { data, _ in
          guard let data, let image = NSImage(data: data),
            let tiff = image.tiffRepresentation,
            let rep = NSBitmapImageRep(data: tiff),
            let png = rep.representation(using: .png, properties: [:]),
            let url = try? BuddyCapture.writeTempImageData(png)
          else { return }
          Task { @MainActor in await self.uploadAttachments([url]) }
        }
        return
      }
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
    guard let workspace, let sessionID = activeSessionID else { return }
    uploadingAttachments = true
    uploadError = nil
    defer { uploadingAttachments = false }
    for url in urls {
      do {
        let reply = try await workspace.api.call("sessions/\(sessionID.segment)/attachments", method: "POST", file: url)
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
        uploadError = "Upload failed: \(error.localizedDescription)"
      }
    }
  }

  func removeAttachment(_ id: String) {
    stagedAttachments.removeAll { $0.id == id }
  }

  // MARK: Timers, Hotkeys & Observers

  private func registerHotKeys() {
    summonHotKey.register(keyCode: preferences.summonShortcut.keyCode, modifiers: preferences.summonShortcut.modifiers) {
      BuddyController.shared.summonCard()
    }
    toggleHotKey.register(
      keyCode: BuddyShortcut.toggleVisibility.keyCode,
      modifiers: BuddyShortcut.toggleVisibility.modifiers
    ) {
      BuddyController.shared.toggleEnabled()
    }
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
    if let latest = feed.messages.last(where: { $0.role == "assistant" }), latest.id != lastSeenReplyID {
      let isFirst = lastSeenReplyID == nil
      lastSeenReplyID = latest.id
      if !isFirst && !isCardOpen && preferences.enabled && !latest.text.isEmpty {
        let line = FloatingChat.firstLine(latest.text)
        if !line.isEmpty {
          showPeek(line)
          markActivity()
        }
      }
    }

    let waiting = (workspace?.pendingApprovals.count ?? 0) + (workspace?.pendingTakeoverSessions.count ?? 0)
    if waiting > lastSeenNeedsCount {
      markActivity()
      if !isCardOpen && preferences.enabled {
        showPeek(waiting == 1 ? "Approval waiting for you." : "\(waiting) requests waiting for you.")
      }
    }
    lastSeenNeedsCount = waiting
  }

  private func showPeek(_ text: String) {
    peekText = text
    peekTask?.cancel()
    peekTask = Task { @MainActor [weak self] in
      try? await Task.sleep(for: .seconds(4))
      if !Task.isCancelled { self?.peekText = nil }
    }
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
          guard let self, self.preferences.perchMode == .activeWindow else { return }
          self.repositionSprite(animated: true)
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
      BuddyController.shared.openCard()
    }
  }
}
