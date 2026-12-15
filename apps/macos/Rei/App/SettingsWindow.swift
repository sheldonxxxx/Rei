import SwiftUI

/// Settings (⌘,): web's sections in a Mac settings window. Each section is its own view in Settings/.
struct SettingsWindow: View {
  @Environment(AppModel.self) private var app

  var body: some View {
    @Bindable var app = app
    Group {
      if let model = app.workspace {
        NavigationSplitView {
          List(selection: $app.settings) {
            ForEach(SettingsSection.groups.indices, id: \.self) { index in
              Section {
                ForEach(SettingsSection.groups[index]) { section in
                  Label(section.title, systemImage: section.systemImage).tag(section)
                }
              }
            }
          }
          .listItemTint(Ink.support)
          .navigationSplitViewColumnWidth(min: 190, ideal: 210, max: 260)
        } detail: {
          // minWidth/minHeight 0: a pane never sets the window's minimum size. A pane that claimed more than the
          // window (a vertically fixed line of text measured at no width does) pushed the whole window's content
          // up under the title bar and the Save bar off the bottom.
          SettingsPane(section: app.settings, model: model)
            .id(app.settings)
            .frame(minWidth: 0, maxWidth: .infinity, minHeight: 0, maxHeight: .infinity, alignment: .top)
            .background(Ink.canvas)
        }
        .navigationTitle(app.settings.title)
      } else {
        EmptyState(
          title: "Not signed in", systemImage: "person.crop.circle.badge.questionmark",
          message: "Sign in to a Rei server in the main window to change its settings.")
      }
    }
    .frame(minWidth: 760, minHeight: 520)
    .background(Ink.canvas.ignoresSafeArea())
    .foregroundStyle(Ink.primary).tint(Ink.accent)
  }
}

private struct SettingsPane: View {
  let section: SettingsSection
  let model: Workspace

  var body: some View {
    switch section {
    case .general: GeneralSettings(model: model)
    case .notifications: NotificationSettings(model: model)
    case .thisMac: ThisMacSettings(model: model)
    case .providers: ProviderSettings(model: model)
    case .models: ModelSettings(model: model)
    case .runtime: RuntimeSettings(model: model)
    case .memory: MemorySettings(model: model)
    case .capabilities: CapabilitiesSettings(model: model)
    case .agents: AgentSettings(model: model)
    case .triggers: TriggerSettings(model: model)
    case .permissions: PermissionSettings(model: model)
    case .mcp: MCPSettings(model: model)
    case .backups: BackupSettings(model: model)
    case .usage: UsageSettings(model: model)
    case .developer: DeveloperSettings(model: model)
    }
  }
}

/// Shows one or more of the first build's generic areas. Used only by sections not yet rebuilt.
struct LegacyAreas: View {
  let ids: [String]
  let model: Workspace
  @State private var selection = ""

  var body: some View {
    let areas = ids.compactMap { id in Area.all.first { $0.id == id } }
    VStack(spacing: 0) {
      if areas.count > 1 {
        Picker("Section", selection: $selection) {
          ForEach(areas) { Text($0.name).tag($0.id) }
        }.pickerStyle(.segmented).labelsHidden().padding(.horizontal, 20).padding(.top, 12)
      }
      if let area = areas.first(where: { $0.id == selection }) ?? areas.first {
        Library(area: area, model: model).id(area.id)
      }
    }
    .onAppear { if selection.isEmpty { selection = ids.first ?? "" } }
  }
}
