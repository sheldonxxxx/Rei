import SwiftUI

/// Settings → Agents: every agent with its look and model, New Agent, and an editor for one agent.
/// Honors `AppModel.shared.settingsItem` (an agent id) by opening that agent's editor.
struct AgentSettings: View {
  let model: Workspace
  @Environment(AppModel.self) private var app
  @Environment(\.openWindow) private var openWindow
  @State private var path: [String] = []
  @State private var creating = false
  @State private var defaultAgentID: String?
  @State private var companionID: String?

  var body: some View {
    NavigationStack(path: $path) {
      SettingsPage(title: "Agents", lead: "Each agent has its own look, instructions, model, tools and Home chat.") {
        Section {
          ForEach(model.agents) { agent in
            NavigationLink(value: agent.id) {
              HStack(spacing: 12) {
                AgentAvatar(value: agent.avatar, size: 32)
                VStack(alignment: .leading, spacing: 2) {
                  HStack(spacing: 6) {
                    Text(agent.name).font(.body.weight(.medium))
                    if agent.id == defaultAgentID { Badge(text: "Default") }
                    if agent.id == companionID { Badge(text: "Companion", tone: .accent) }
                  }
                  let detail = agent.description ?? ""
                  Text(detail.isEmpty ? (agent.model.map { "Model: " + $0 } ?? "Model not set") : detail)
                    .font(.callout).foregroundStyle(Ink.support).lineLimit(2)
                }
              }
              .padding(.vertical, 2)
            }
          }
          if model.agents.isEmpty {
            Text("No agents yet.").foregroundStyle(Ink.support)
          }
        } header: {
          HStack {
            Text("Agents")
            Spacer()
            Button("New Agent…", systemImage: "plus") { creating = true }
          }
        }
      }
      .navigationDestination(for: String.self) { id in
        if let agent = model.agents.first(where: { $0.id == id }) {
          AgentEditor(model: model, agent: agent, isDefault: id == defaultAgentID) { path.removeAll() }
            .id(id)
        } else {
          EmptyState(title: "Agent not found", systemImage: "person.crop.circle.badge.questionmark",
                     message: "It may have been deleted.")
        }
      }
    }
    .sheet(isPresented: $creating) {
      AgentCreateSheet(model: model) { home in
        model.openChat(home)
        openWindow(id: "main")
      }
    }
    .task {
      if let result = try? await model.api.call("agents") {
        defaultAgentID = result["defaultAgentId"].text
        companionID = result["companion"]["agentId"].text
      }
    }
    .onAppear(perform: openRequested)
    .onChange(of: app.settingsItem) { openRequested() }
  }

  private func openRequested() {
    guard app.settings == .agents, let item = app.settingsItem else { return }
    app.settingsItem = nil
    if model.agents.contains(where: { $0.id == item }) { path = [item] }
  }
}
