import AppKit

/// Keeps the active look for a moment after a burst of short device-link calls, so the menu bar icon does not
/// flicker between outline and filled.
struct ActiveHold: Sendable {
  let duration: TimeInterval
  private var until = Date.distantPast
  private var wasLive = false

  init(duration: TimeInterval) {
    self.duration = duration
  }

  mutating func active(live: Bool, now: Date = Date()) -> Bool {
    if live {
      wasLive = true
      until = now.addingTimeInterval(duration)
      return true
    }
    if wasLive {
      wasLive = false
      until = now.addingTimeInterval(duration)
      return true
    }
    return now < until
  }

  mutating func reset() {
    wasLive = false
    until = .distantPast
  }

  func remaining(now: Date = Date()) -> TimeInterval {
    max(0, until.timeIntervalSince(now))
  }
}

/// The menu bar item: hidden while nothing is lent, an outline link while lending, filled while a call runs.
@MainActor
final class StatusMenu: NSObject, NSMenuDelegate {
  var onStop: (() -> Void)?
  var onOpen: (() -> Void)?
  private var item: NSStatusItem?
  private var status: LinkStatus?
  private var inUse: [String] = []
  private var hold = ActiveHold(duration: 1.5)
  private var holdTask: Task<Void, Never>?
  private var shownImageKey: String?

  /// `inUse`: the local MCP servers running now.
  func show(_ status: LinkStatus, inUse: [String] = []) {
    self.status = status
    self.inUse = inUse
    guard status.settings.lend else {
      holdTask?.cancel()
      holdTask = nil
      hold.reset()
      if let item { NSStatusBar.system.removeStatusItem(item) }
      item = nil
      shownImageKey = nil
      return
    }
    let item = self.item ?? NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    self.item = item
    let live = status.busy > 0 || !status.workspaceActivity.isEmpty
    let active = hold.active(live: live)
    if live {
      holdTask?.cancel()
      holdTask = nil
    } else if active, holdTask == nil {
      let remaining = hold.remaining()
      holdTask = Task { [weak self] in
        try? await Task.sleep(for: .seconds(remaining))
        guard !Task.isCancelled, let self else { return }
        self.holdTask = nil
        if let status = self.status { self.show(status, inUse: self.inUse) }
      }
    }
    let outside = status.workspaceActivity.contains(where: \.outsideSandbox)
    let symbol =
      switch status.state {
      case .lending: active ? "link.circle.fill" : "link"
      case .connecting: "link.badge.plus"
      case .off, .signInAgain: "exclamationmark.triangle"
      }
    let imageKey = "\(symbol)|\(outside)"
    if shownImageKey != imageKey || item.button?.image == nil {
      let image = NSImage(systemSymbolName: symbol, accessibilityDescription: "Rei Link")
      image?.isTemplate = !outside
      item.button?.image = image
      item.button?.contentTintColor = outside ? .systemOrange : nil
      shownImageKey = imageKey
    }
    item.button?.toolTip = headline(status)
    item.menu = menu(status, inUse: inUse)
  }

  private func headline(_ status: LinkStatus) -> String {
    switch status.state {
    case .lending: "Lending to Rei as \(status.deviceLabel ?? "this Mac")"
    case .connecting: "Connecting to Rei…"
    case .signInAgain: "Sign in to Rei again"
    case .off: "Not lending"
    }
  }

  private func menu(_ status: LinkStatus, inUse: [String]) -> NSMenu {
    let menu = NSMenu()
    menu.addItem(withTitle: headline(status), action: nil, keyEquivalent: "").isEnabled = false
    if let problem = status.problem, status.state != .lending {
      menu.addItem(withTitle: problem, action: nil, keyEquivalent: "").isEnabled = false
    }
    menu.addItem(.separator())
    for line in Self.lent(status.settings) {
      menu.addItem(withTitle: line, action: nil, keyEquivalent: "").isEnabled = false
    }
    for activity in status.workspaceActivity {
      let summary = [activity.folder, activity.command].compactMap { $0 }.joined(separator: ": ")
      let title = activity.outsideSandbox ? "\(summary) (outside sandbox)" : summary
      let entry = menu.addItem(withTitle: title, action: nil, keyEquivalent: "")
      entry.isEnabled = false
      if activity.outsideSandbox {
        entry.attributedTitle = NSAttributedString(
          string: title,
          attributes: [.foregroundColor: NSColor.systemOrange]
        )
      }
    }
    if !inUse.isEmpty {
      menu.addItem(withTitle: "In use: \(inUse.joined(separator: ", "))", action: nil, keyEquivalent: "").isEnabled = false
    }
    if status.busy > 0 {
      menu.addItem(withTitle: status.busy == 1 ? "1 request running" : "\(status.busy) requests running", action: nil, keyEquivalent: "")
        .isEnabled = false
    }
    menu.addItem(.separator())
    let open = menu.addItem(withTitle: "Open Rei", action: #selector(openRei), keyEquivalent: "")
    open.target = self
    let stop = menu.addItem(withTitle: "Stop Lending (\(status.settings.shortcut.label))", action: #selector(stop), keyEquivalent: "")
    stop.target = self
    return menu
  }

  /// One line per thing lent.
  static func lent(_ settings: LinkSettings) -> [String] {
    var lines: [String] = []
    if settings.browser { lines.append("Browser") }
    if settings.foldersEnabled, !settings.folders.isEmpty {
      lines.append(settings.folders.count == 1 ? "1 folder" : "\(settings.folders.count) folders")
    }
    let servers = settings.mcpServers.filter(\.enabled).count
    if servers > 0 { lines.append(servers == 1 ? "1 MCP server" : "\(servers) MCP servers") }
    return lines.isEmpty ? ["Nothing lent yet"] : lines
  }

  @objc private func stop() { onStop?() }
  @objc private func openRei() { onOpen?() }
}
