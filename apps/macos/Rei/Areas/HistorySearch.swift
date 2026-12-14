import SwiftUI

/// Carries the ⌘K query into the full results view when it opens.
@MainActor
enum HistoryHandoff {
  static var query = ""
}

/// Search history (panel "history"): the full results view, with filters always in view and more results per search.
struct HistorySearchArea: View {
  let model: Workspace
  @State private var search: HistorySearchModel
  @FocusState private var focused: Bool

  init(model: Workspace) {
    self.model = model
    let query = HistoryHandoff.query
    HistoryHandoff.query = ""
    _search = State(initialValue: HistorySearchModel(model: model, query: query, limit: 50))
  }

  var body: some View {
    @Bindable var search = search
    AreaPage(title: "Search history", subtitle: "Everything said in every chat, by words and by meaning.") {
      if search.busy { ProgressView().controlSize(.small).accessibilityLabel("Searching") }
    } content: {
      SearchField(prompt: "Search your history", text: $search.query)
        .focused($focused).onSubmit { search.runNow() }
      HistoryFilters(search: search)
      if search.trimmed.isEmpty {
        EmptyState(
          title: "Type a word or phrase", systemImage: "magnifyingglass",
          message: "Results show the chat, who said it and when. Open one to jump to that message.")
      } else {
        HistoryResultNotes(search: search)
        if let result = search.result {
          LazyVStack(alignment: .leading, spacing: 2) {
            ForEach(result.hits, id: \.self) { hit in
              HistoryHitRow(
                hit: hit, query: result.query,
                agent: search.several ? model.agents.first { $0.id == hit["agentId"].text } : nil
              ) { model.openChat(hit["sessionId"].text, message: hit["messageId"].text) }
              Divider().opacity(0.5)
            }
          }
        } else if search.error == nil {
          ProgressView().frame(maxWidth: .infinity, minHeight: 120)
        }
      }
    }
    .onAppear { focused = true }
  }
}
