import SwiftUI

/// The ⌘K search: everything said in every chat. With nothing typed it lists recent chats, so it doubles as a quick
/// switcher; while typing, chats whose title matches come first. Arrow keys move, Return opens, Esc closes.
struct HistorySearchSheet: View {
  let model: Workspace
  @Environment(\.dismiss) private var dismiss
  @State private var search: HistorySearchModel
  @State private var filters = false
  @State private var highlight = 0
  @FocusState private var focused: Bool

  init(model: Workspace) {
    self.model = model
    _search = State(initialValue: HistorySearchModel(model: model))
  }

  private enum Row: Identifiable {
    case chat(Chat)
    case hit(Value)
    var id: String {
      switch self {
      case .chat(let chat): "chat:" + chat.id
      case .hit(let hit): "hit:" + hit["chunkId"].text
      }
    }
  }

  private var chats: [Chat] { search.trimmed.isEmpty ? search.recent(8) : search.titleMatches(5) }
  private var rows: [Row] { chats.map(Row.chat) + (search.result?.hits ?? []).map(Row.hit) }

  var body: some View {
    VStack(spacing: 0) {
      header
      if filters {
        HistoryFilters(search: search).padding(.horizontal, 18).padding(.vertical, 10)
        Divider()
      }
      results
    }
    .frame(minWidth: 560, idealWidth: 660, minHeight: 360, idealHeight: 520)
    .background(Ink.canvas)
    .onAppear { focused = true }
    .onChange(of: search.trimmed) { highlight = 0 }
    .onChange(of: search.result?.hits.count) { highlight = min(highlight, max(rows.count - 1, 0)) }
  }

  private var header: some View {
    HStack(spacing: 8) {
      Image(systemName: "magnifyingglass").foregroundStyle(Ink.support).imageScale(.large)
      TextField("Search your history", text: $search.query)
        .textFieldStyle(.plain).font(.title3).focused($focused)
        .accessibilityLabel("Search your history")
        .onSubmit { submit() }
        .onKeyPress(.downArrow) {
          highlight = min(highlight + 1, max(rows.count - 1, 0))
          return .handled
        }
        .onKeyPress(.upArrow) {
          highlight = max(highlight - 1, 0)
          return .handled
        }
      if search.busy { ProgressView().controlSize(.small).accessibilityLabel("Searching") }
      Toggle(isOn: $filters) {
        Label(
          "Filters",
          systemImage: search.filtered ? "line.3.horizontal.decrease.circle.fill" : "line.3.horizontal.decrease.circle")
      }
      .toggleStyle(.button).labelStyle(.iconOnly).buttonStyle(.borderless)
      .foregroundStyle(search.filtered ? Ink.accent : Ink.support).help("Filters")
      IconButton("Show All Results", systemImage: "arrow.up.left.and.arrow.down.right") {
        HistoryHandoff.query = search.query
        model.panel = "history"
        dismiss()
      }
      IconButton("Close", systemImage: "xmark") { dismiss() }.keyboardShortcut(.cancelAction).help("Close (Esc)")
    }
    .padding(.horizontal, 18).padding(.vertical, 12)
    .overlay(alignment: .bottom) { Divider() }
  }

  private var results: some View {
    ScrollViewReader { proxy in
      Scroller {
        LazyVStack(alignment: .leading, spacing: 2) {
          let rows = rows
          let chatCount = chats.count
          if chatCount > 0 {
            Text(search.trimmed.isEmpty ? "Recent chats" : "Chats").font(.caption.weight(.medium))
              .foregroundStyle(Ink.support).padding(.horizontal, 12).padding(.top, 8)
          }
          ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in
            if index == chatCount && chatCount > 0 && search.result != nil { Divider().padding(.vertical, 6) }
            if index == chatCount { HistoryResultNotes(search: search).padding(.horizontal, 12) }
            switch row {
            case .chat(let chat):
              chatRow(chat, highlighted: index == highlight) { open(at: index) }.id(row.id)
            case .hit(let hit):
              HistoryHitRow(
                hit: hit, query: search.result?.query ?? search.trimmed,
                agent: search.several ? model.agents.first { $0.id == hit["agentId"].text } : nil,
                highlighted: index == highlight
              ) { open(at: index) }.id(row.id)
            }
          }
          if rows.count == chatCount { HistoryResultNotes(search: search).padding(.horizontal, 12) }
          if search.trimmed.isEmpty && rows.isEmpty {
            EmptyState(title: "Search your history", systemImage: "magnifyingglass",
                       message: "Find anything said in any chat, by words or by meaning.")
          }
        }
        .padding(10)
      }
      .onChange(of: highlight) {
        let rows = rows
        if rows.indices.contains(highlight) { proxy.scrollTo(rows[highlight].id) }
      }
    }
  }

  private func chatRow(_ chat: Chat, highlighted: Bool, open: @escaping () -> Void) -> some View {
    Button(action: open) {
      HStack(spacing: 10) {
        AgentAvatar(value: model.agents.first { $0.id == chat.agentId }?.avatar, size: 20)
        Text(chat.name).lineLimit(1)
        Spacer(minLength: 8)
        if let updated = chat.updatedAt {
          Text(HistoryText.when(updated)).font(.caption).foregroundStyle(Ink.support).fixedSize()
        }
      }
      .padding(.horizontal, 12).padding(.vertical, 8).contentShape(Rectangle())
      .background(highlighted ? Ink.selected : .clear, in: RoundedRectangle(cornerRadius: 10))
    }.buttonStyle(.plain)
  }

  /// Return: opens the highlighted row. While the results are still those of an earlier search it waits for the new
  /// ones, unless a chat the title search already found is highlighted.
  private func submit() {
    guard search.stale, highlight >= chats.count else {
      open(at: highlight)
      return
    }
    Task {
      let typed = search.trimmed
      await search.finish()
      guard typed == search.trimmed, !search.stale else { return }
      open(at: highlight)
    }
  }

  private func open(at index: Int) {
    let rows = rows
    guard rows.indices.contains(index) else {
      search.runNow()
      return
    }
    switch rows[index] {
    case .chat(let chat): model.openChat(chat.id)
    case .hit(let hit): model.openChat(hit["sessionId"].text, message: hit["messageId"].text)
    }
    dismiss()
  }
}
