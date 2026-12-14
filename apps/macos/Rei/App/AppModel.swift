import SwiftUI

/// State shared by the chat window and the Settings window: the signed-in workspace and where Settings is open.
@MainActor @Observable
final class AppModel {
  static let shared = AppModel()
  var workspace: Workspace?
  var settings: SettingsSection = .general
  /// The open item inside a Settings section, such as a trigger, skill, connector or provider tab id.
  var settingsItem: String?

  /// Opens Settings at a section, and optionally one item in it.
  func showSettings(_ section: SettingsSection, item: String? = nil, open: OpenWindowAction) {
    settings = section
    settingsItem = item
    open(id: "settings")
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
