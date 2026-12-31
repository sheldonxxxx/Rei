import AppKit
import SwiftUI

/// State shared by the chat window, Settings window and Floating Buddy: the signed-in workspace, app-lifetime event
/// listening, and where Settings is open.
@MainActor @Observable
final class AppModel {
  static let shared = AppModel()
  var workspace: Workspace? {
    didSet {
      guard oldValue !== workspace else { return }
      listenTask?.cancel()
      listenTask = nil
      presence?.stop(reportHidden: oldValue != nil)
      presence = nil
      if let workspace {
        listenTask = Task { @MainActor in
          await workspace.listen { Alerts.send(id: $0, title: $1) }
        }
        let controller = PresenceController(api: workspace.api)
        controller.start()
        presence = controller
        Task { @MainActor in
          await workspace.refreshPendingApprovals()
        }
        BuddyController.shared.attach(workspace: workspace)
      } else {
        BuddyController.shared.detach()
      }
    }
  }
  var settings: SettingsSection = .general
  /// The open item inside a Settings section, such as a trigger, skill, connector or provider tab id.
  var settingsItem: String?
  var openMainWindow: (() -> Void)?
  var openSettingsWindow: (() -> Void)?

  private var listenTask: Task<Void, Never>?
  private var presence: PresenceController?

  /// Opens Settings at a section, and optionally one item in it.
  func showSettings(_ section: SettingsSection, item: String? = nil, open: OpenWindowAction) {
    settings = section
    settingsItem = item
    open(id: "settings")
  }

  /// Opens a chat inside the main Rei window, reopening that window if it was closed while Buddy stayed visible.
  func openChatInMainWindow(_ id: String) {
    workspace?.openChat(id)
    showMainWindow()
  }

  func showMainWindow() {
    openMainWindow?()
    NSApp.activate(ignoringOtherApps: true)
  }

  func openBuddySettings() {
    settings = .general
    settingsItem = GeneralTab.buddy.rawValue
    openSettingsWindow?()
    NSApp.activate(ignoringOtherApps: true)
  }
}

enum SettingsSection: String, CaseIterable, Identifiable, Hashable {
  case general, notifications, thisMac, providers, models, runtime, memory, capabilities, agents, triggers, permissions,
    mcp, backups, usage, developer

  var id: String { rawValue }

  var title: String {
    switch self {
    case .general: "General"
    case .notifications: "Notifications"
    case .thisMac: "This Mac"
    case .providers: "Providers"
    case .models: "Models"
    case .runtime: "Runtime"
    case .memory: "Memory"
    case .capabilities: "Capabilities"
    case .agents: "Agents"
    case .triggers: "Triggers"
    case .permissions: "Permissions"
    case .mcp: "MCP"
    case .backups: "Backups"
    case .usage: "Usage"
    case .developer: "Developer"
    }
  }

  var systemImage: String {
    switch self {
    case .general: "gearshape"
    case .notifications: "bell"
    case .thisMac: "laptopcomputer"
    case .providers: "key"
    case .models: "cpu"
    case .runtime: "bolt.horizontal"
    case .memory: "brain"
    case .capabilities: "puzzlepiece.extension"
    case .agents: "person.2"
    case .triggers: "clock.arrow.circlepath"
    case .permissions: "lock.shield"
    case .mcp: "point.3.connected.trianglepath.dotted"
    case .backups: "archivebox"
    case .usage: "chart.bar"
    case .developer: "hammer"
    }
  }

  /// Sidebar groups, in order.
  static let groups: [[SettingsSection]] = [
    [.general, .notifications, .thisMac],
    [.providers, .models, .runtime],
    [.agents, .memory, .capabilities, .triggers, .permissions],
    [.mcp, .backups, .usage],
    [.developer],
  ]
}
