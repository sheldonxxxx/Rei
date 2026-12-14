import SwiftUI

/// Routes a main-window area id (Workspace.panel) to its view.
struct MainArea: View {
  let id: String
  let model: Workspace

  var body: some View {
    switch id {
    case "library": LibraryArea(model: model)
    case "knowledge": KnowledgeArea(model: model)
    case "spaces": SpacesArea(model: model)
    case "activity": ActivityArea(model: model)
    case "history": HistorySearchArea(model: model)
    case "approvals": ApprovalsArea(model: model)
    // Web keeps these in Settings. Until the sidebar is rebuilt they also open here.
    case "triggers": TriggerSettings(model: model)
    case "memory": MemorySettings(model: model)
    default: LegacyAreas(ids: [id], model: model)
    }
  }
}
