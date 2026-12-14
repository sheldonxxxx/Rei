import AppKit

/// The menu bar item: hidden while nothing is lent, an outline link while lending, filled while a call runs.
@MainActor
final class StatusMenu: NSObject, NSMenuDelegate {
  var onStop: (() -> Void)?
  var onOpen: (() -> Void)?
  private var item: NSStatusItem?
  private var status: LinkStatus?

  /// `inUse`: the local MCP servers running now.
  func show(_ status: LinkStatus, inUse: [String] = []) {
    self.status = status
    guard status.settings.lend else {
      if let item { NSStatusBar.system.removeStatusItem(item) }
      item = nil
      return
    }
    let item = self.item ?? NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    self.item = item
    let symbol =
      switch status.state {
      case .lending: status.busy > 0 ? "link.circle.fill" : "link"
      case .connecting: "link.badge.plus"
      case .off, .signInAgain: "exclamationmark.triangle"
      }
    item.button?.image = NSImage(systemSymbolName: symbol, accessibilityDescription: "Rei Link")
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
    if !settings.folders.isEmpty { lines.append(settings.folders.count == 1 ? "1 folder" : "\(settings.folders.count) folders") }
    let servers = settings.mcpServers.filter(\.enabled).count
    if servers > 0 { lines.append(servers == 1 ? "1 MCP server" : "\(servers) MCP servers") }
    return lines.isEmpty ? ["Nothing lent yet"] : lines
  }

  @objc private func stop() { onStop?() }
  @objc private func openRei() { onOpen?() }
}
