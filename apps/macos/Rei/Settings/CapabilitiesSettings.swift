import SwiftUI

/// The three views of Settings → Capabilities, as in web's `/settings/plugins|skills|connectors`.
enum CapabilityView: String, CaseIterable, Hashable {
  case plugins, skills, connectors
  var title: String {
    switch self {
    case .plugins: "Plugins"
    case .skills: "Skills"
    case .connectors: "Connectors"
    }
  }
}

/// Opens an item in another Capabilities view (a plugin's skill, a skill's plugin, a plugin's connection).
typealias CapabilityNavigate = (CapabilityView, String?) -> Void

/// Settings → Capabilities: what the assistants can use. Plugins are optional packages; Skills and Connectors list
/// everything, standalone or from a plugin, with its owner.
///
/// `AppModel.settingsItem` may name a view ("skills"), or a view and an item ("skills/<id>", "plugins/<id>",
/// "connectors/<id>"), like web's routes. A bare id is looked up as a skill, then a plugin, then a connector.
struct CapabilitiesSettings: View {
  let model: Workspace
  @State private var tab: CapabilityView = .plugins
  @State private var plugin: String?
  @State private var skill: String?
  @State private var connector: String?

  var body: some View {
    PaneTabs(tabs: CapabilityView.allCases.map { ($0, $0.title) }, selection: $tab) { view in
      switch view {
      case .plugins: PluginSettings(model: model, open: $plugin, navigate: go)
      case .skills: SkillSettings(model: model, open: $skill, navigate: go)
      case .connectors: ConnectorSettings(model: model, open: $connector, navigate: go)
      }
    }
    .background(Ink.canvas)
    .task(id: AppModel.shared.settingsItem) { await consume() }
  }

  private func go(_ view: CapabilityView, _ id: String?) {
    switch view {
    case .plugins: plugin = id
    case .skills: skill = id
    case .connectors: connector = id
    }
    tab = view
  }

  private func consume() async {
    guard let item = AppModel.shared.settingsItem, !item.isEmpty else { return }
    AppModel.shared.settingsItem = nil
    let parts = item.split(separator: "/", maxSplits: 1).map(String.init)
    if let view = CapabilityView(rawValue: parts[0]) {
      go(view, parts.count > 1 ? parts[1] : nil)
      return
    }
    // A bare id: find which list has it.
    for (view, path, key) in [(CapabilityView.skills, "skills", "skills"), (.plugins, "plugins", "plugins"),
                              (.connectors, "connectors", "connectors")] {
      if let list = try? await model.api.call(path), list[key].list.contains(where: { $0["id"].text == item }) {
        go(view, item)
        return
      }
    }
  }
}
