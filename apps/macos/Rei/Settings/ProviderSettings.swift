import SwiftUI

/// Settings → Providers: chat providers, then the services other features use, in web's tabs.
/// `AppModel.settingsItem` may name a tab ("decision", "transcription", "embedding", "search", "fetch", "images").
struct ProviderSettings: View {
  enum Tab: String, CaseIterable {
    case chat, decision, transcription, embedding, search, fetch, images
    var title: String {
      switch self {
      case .chat: "Chat"
      case .decision: "Decision"
      case .transcription: "Transcription"
      case .embedding: "Embeddings"
      case .search: "Web search"
      case .fetch: "Web fetch"
      case .images: "Images"
      }
    }
  }

  let model: Workspace
  @State private var tab: Tab = .chat
  @State private var editRequest: String?

  var body: some View {
    ProviderTabsPage(title: "Providers", tabs: Tab.allCases.map { ($0, $0.title) }, selection: $tab) { tab in
      switch tab {
      case .chat: ProviderChatTab(model: model, editRequest: $editRequest)
      case .decision: ProviderEndpointTab(model: model, kind: .decision)
      case .transcription: ProviderEndpointTab(model: model, kind: .transcription)
      case .embedding: ProviderEmbeddingTab(model: model)
      case .search: ProviderSearchTab(model: model)
      case .fetch: ProviderFetchTab(model: model)
      case .images:
        ProviderImagesTab(model: model) { id in
          editRequest = id.isEmpty ? nil : id
          self.tab = .chat
        }
      }
    }
    .onChange(of: AppModel.shared.settingsItem, initial: true) {
      guard let item = AppModel.shared.settingsItem else { return }
      if let next = Tab(rawValue: item) {
        tab = next
      } else {
        // Any other item is a chat provider id to edit.
        tab = .chat
        editRequest = item
      }
      AppModel.shared.settingsItem = nil
    }
  }
}
