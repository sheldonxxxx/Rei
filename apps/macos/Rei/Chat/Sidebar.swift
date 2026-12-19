import SwiftUI

/// The main window's source list, in web's order: search (⌘K), the main destinations, what waits for you, the agents,
/// pinned Spaces, then the listed agent's chats (Pinned, then date groups), and Settings at the foot. Signing out
/// is in Settings › General › Account.
struct Sidebar: View {
  @Bindable var model: Workspace
  @Environment(\.openWindow) private var openWindow
  @State private var searching = false
  @State private var creatingAgent = false
  @State private var showTriggers = false
  @State private var show = SidebarShow.all
  @State private var renaming: String?
  @State private var draft = ""
  @FocusState private var renameFocus: Bool
  @State private var deletion: SidebarDeletion?
  @State private var agentDeletion: Agent?
  @State private var openSpace: String?
  @State private var approvals: [Value] = []
  @State private var defaultAgentID: String?

  private static let destinations: [(id: String, name: String, icon: String)] = [
    ("library", "Library", "books.vertical"),
    ("knowledge", "Knowledge", "book.closed"),
    ("spaces", "Spaces", "square.grid.2x2"),
    ("activity", "Background Activity", "waveform.path.ecg"),
  ]

  var body: some View {
    VStack(spacing: 0) {
      searchButton
      List(selection: selection) {
        Section {
          ForEach(Self.destinations, id: \.id) { item in
            Label {
              Text(item.name)
            } icon: {
              Image(systemName: item.icon).foregroundStyle(Ink.support)
            }
            .tag(SidebarDestination.area(item.id))
          }
        }
        waitingSection
        agentsSection
        pinnedSpacesSection
        chatSections
      }
      .listStyle(.sidebar)
      footer
    }
    .sheet(isPresented: $searching) { HistorySearchSheet(model: model) }
    .sheet(isPresented: $creatingAgent) {
      AgentCreateSheet(model: model) { session in
        model.openChat(session)
      }
    }
    .alert(
      deletion.map { $0.home ? "Clear Home chat?" : "Delete this chat?" } ?? "",
      isPresented: Binding(get: { deletion != nil }, set: { if !$0 { deletion = nil } }), presenting: deletion
    ) { item in
      Button("Cancel", role: .cancel) {}
      Button(item.home ? "Clear Home Chat" : "Delete", role: .destructive) { delete(item, withForks: false) }
      if !item.branches.isEmpty {
        Button(item.home ? "Clear Home Chat and Branches" : "Delete with Branches", role: .destructive) {
          delete(item, withForks: true)
        }
      }
    } message: { item in
      Text(deletionMessage(item))
    }
    .confirmDestructive(
      $agentDeletion, title: { "Delete \($0.name)?" },
      message: { "\($0.name) and all of its chats, triggers, permissions and memory will be removed. This can’t be undone." }
    ) { agent in
      Task { await deleteAgent(agent) }
    }
    .task(id: waitingKey) { await loadApprovals() }
    .task { await loadDefaultAgent() }
    .onChange(of: model.panel) { if model.panel != "spaces" { openSpace = nil } }
  }

  // MARK: Navigation

  private var selection: Binding<SidebarDestination?> {
    Binding(
      get: {
        if let panel = model.panel {
          if panel == "spaces", let openSpace { return .space(openSpace) }
          return .area(panel)
        }
        return model.selection.map { .chat($0) }
      },
      set: { destination in
        guard let destination else { return }
        renaming = nil
        switch destination {
        case .chat(let id), .waiting(let id):
          if let agent = model.agents.first(where: { $0.homeSessionId == id }) { model.agentID = agent.id }
          model.openChat(id)
        case .area(let id):
          openSpace = nil
          model.panel = id
        case .space(let id):
          openSpace = id
          model.panel = "spaces"
          // The Spaces area may not be on screen yet: tell it again once it is.
          NotificationCenter.default.post(name: .init("OpenReiSpace"), object: id)
          Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(200))
            if openSpace == id { NotificationCenter.default.post(name: .init("OpenReiSpace"), object: id) }
          }
        }
      })
  }

  private var searchButton: some View {
    Button {
      searching = true
    } label: {
      HStack(spacing: 6) {
        Image(systemName: "magnifyingglass")
        Text("Search")
        Spacer(minLength: 4)
        Text("⌘K").font(.caption).foregroundStyle(Ink.support.opacity(0.8))
      }
      .foregroundStyle(Ink.support)
      .padding(.horizontal, 9).padding(.vertical, 6)
      .background(Ink.card.opacity(0.7), in: RoundedRectangle(cornerRadius: 8))
      .overlay { RoundedRectangle(cornerRadius: 8).strokeBorder(Ink.divider) }
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .keyboardShortcut("k")
    .help("Search your history (⌘K)")
    .accessibilityLabel("Search your history")
    .padding(.horizontal, 12).padding(.top, 10).padding(.bottom, 6)
  }

  // MARK: Waiting for you

  private struct Waiting: Identifiable {
    let id, sessionID, title, summary, icon: String
  }

  private var waitingChats: [Chat] { model.chats.filter { SidebarRules.status($0) == "waiting_for_user" } }
  private var waitingKey: String {
    waitingChats.map { "\($0.id):\($0.pendingApprovals ?? 0)" }.sorted().joined(separator: ",")
  }

  private var waiting: [Waiting] {
    var rows: [Waiting] = []
    let chats = waitingChats
    for chat in chats where (chat.pendingApprovals ?? 0) > 0 {
      let mine = approvals.filter { $0["sessionId"].text == chat.id }
      if mine.isEmpty {
        let count = chat.pendingApprovals ?? 0
        rows.append(.init(id: "a:" + chat.id, sessionID: chat.id, title: chat.name,
                          summary: count == 1 ? "Needs your approval" : "\(count) requests need your approval",
                          icon: "checkmark.shield"))
        continue
      }
      var groups: [String: Int] = [:]
      for approval in mine { groups[approval["groupId"].text, default: 0] += 1 }
      var seen = Set<String>()
      for approval in mine {
        let group = approval["groupId"].text
        if !group.isEmpty && !seen.insert(group).inserted { continue }
        let size = group.isEmpty ? 1 : groups[group] ?? 1
        rows.append(.init(id: approval["id"].text, sessionID: chat.id, title: chat.name,
                          summary: size > 1 ? "\(size) connector reads" : approval["summary"].text,
                          icon: "checkmark.shield"))
      }
    }
    for chat in chats where chat.browser?["takeover"]["status"] == "pending" {
      let reason = chat.browser?["takeover"]["reason"].text ?? ""
      rows.append(.init(id: "t:" + chat.id, sessionID: chat.id, title: chat.name,
                        summary: reason.isEmpty ? "Needs you in the browser" : "Needs you in the browser: " + reason,
                        icon: "cursorarrow.rays"))
    }
    return rows
  }

  @ViewBuilder private var waitingSection: some View {
    let rows = waiting
    if !rows.isEmpty {
      Section {
        ForEach(rows) { row in
          HStack(alignment: .firstTextBaseline, spacing: 8) {
            Image(systemName: row.icon).foregroundStyle(Ink.attention)
            VStack(alignment: .leading, spacing: 1) {
              Text(row.title).fontWeight(.medium).lineLimit(1)
              Text(row.summary).font(.callout).foregroundStyle(Ink.support).lineLimit(1)
            }
          }
          .padding(.vertical, 2)
          .tag(SidebarDestination.waiting(row.sessionID))
          .help(row.title + ": " + row.summary)
        }
      } header: {
        HStack(spacing: 6) {
          Text("Waiting for you")
            .font(.system(size: 11.5, weight: .semibold))
            .foregroundStyle(Ink.attention)
          Text("\(rows.count)").font(.caption2.bold()).foregroundStyle(Ink.canvas)
            .padding(.horizontal, 5).background(Ink.attention, in: Capsule())
            .accessibilityLabel("\(rows.count) waiting")
        }
        .frame(minHeight: 24)
        .padding(.top, 4)
      }
    }
  }

  private func loadApprovals() async {
    guard !waitingChats.filter({ ($0.pendingApprovals ?? 0) > 0 }).isEmpty else {
      approvals = []
      return
    }
    guard let result = try? await model.api.call("approvals") else { return }
    approvals = result["approvals"].list.filter { $0["status"] == .null || $0["status"] == "pending" }
  }

  // MARK: Agents

  private var agentsSection: some View {
    Section {
      ForEach(model.agents) { agent in
        agentRow(agent).tag(SidebarDestination.chat(agent.homeSessionId))
      }
    } header: {
      SidebarSectionHeader("Agents") {
        Button {
          creatingAgent = true
        } label: {
          SidebarHeaderIcon(systemImage: "plus")
        }
        .buttonStyle(.plain)
        .help("New agent")
        .accessibilityLabel("New Agent")
      }
    }
  }

  private func agentRow(_ agent: Agent) -> some View {
    let home = model.chats.first { $0.id == agent.homeSessionId }
    let current = agent.id == model.agentID
    return HStack(spacing: 9) {
      AgentAvatar(value: agent.avatar, size: 26)
      Text(agent.name).fontWeight(current ? .semibold : .regular).lineLimit(1)
      Spacer(minLength: 4)
      if let home, (home.unread ?? 0) > 0, home.id != model.selection { SidebarUnread(count: home.unread ?? 0) }
      if let home { SidebarStatus(status: SidebarRules.status(home)) }
    }
    .padding(.vertical, 1)
    .accessibilityElement(children: .combine)
    .accessibilityValue(current ? "Listed below" : "")
    .contextMenu {
      Button("Open Home") {
        model.agentID = agent.id
        model.openChat(agent.homeSessionId)
      }
      Button("New Chat with \(agent.name)") {
        model.agentID = agent.id
        Task { await model.create() }
      }
      Divider()
      Button("Agent Settings…") { AppModel.shared.showSettings(.agents, item: agent.id, open: openWindow) }
      Divider()
      Button("Clear Home Chat…", role: .destructive) {
        deletion = SidebarDeletion(
          id: agent.homeSessionId, title: home?.name ?? "Home", home: true,
          branches: SidebarRules.branches(of: agent.homeSessionId, in: model.chats),
          spawned: model.chats.contains { $0.parentSessionId == agent.homeSessionId })
      }
      if agent.id != defaultAgentID && defaultAgentID != nil {
        Button("Delete Agent…", role: .destructive) { agentDeletion = agent }
      }
    }
  }

  private func loadDefaultAgent() async {
    if let result = try? await model.api.call("agents") { defaultAgentID = result["defaultAgentId"].text }
  }

  private func deleteAgent(_ agent: Agent) async {
    guard await model.send("agents/" + agent.id.segment, method: "DELETE") != nil else { return }
    let removed = Set(model.chats.filter { $0.agentId == agent.id }.map(\.id))
    model.agents.removeAll { $0.id == agent.id }
    model.chats.removeAll { removed.contains($0.id) }
    if model.agentID == agent.id || model.selection.map(removed.contains) == true {
      let next = model.agents.first { $0.id == defaultAgentID } ?? model.agents.first
      model.agentID = next?.id ?? ""
      model.panel = nil
      model.selection = next?.homeSessionId
    }
  }

  // MARK: Pinned Spaces

  @ViewBuilder private var pinnedSpacesSection: some View {
    let spaces = model.pinnedSpaces.filter {
      ($0["status"] == .null || $0["status"] == "active") && SidebarRules.pinActive($0["pinScheduleJson"].text)
    }
    if !spaces.isEmpty {
      Section {
        ForEach(spaces, id: \.self) { space in
          HStack(spacing: 8) {
            Label {
              Text(space["title"].text.isEmpty ? "Untitled Space" : space["title"].text)
                .lineLimit(1)
            } icon: {
              Image(systemName: "square.grid.2x2").foregroundStyle(Ink.support)
            }
            Spacer(minLength: 4)
            if space["hasUnreadChanges"].flag {
              Circle().fill(Ink.accent).frame(width: 7, height: 7)
                .accessibilityLabel("Unread changes").help("Unread changes")
            }
          }
          .tag(SidebarDestination.space(space["id"].text))
        }
      } header: {
        SidebarSectionHeader("Pinned Spaces")
      }
    }
  }

  // MARK: Chats

  private var listed: [Chat] {
    SidebarRules.chats(
      model.chats, agents: model.agents, agentID: model.agentID, selected: model.selection, showTriggers: showTriggers
    ).filter(show.includes)
  }

  @ViewBuilder private var chatSections: some View {
    let chats = listed
    let pinned = chats.filter { $0.pinned == true }
    Section {
      if chats.isEmpty {
        Text(show == .all ? "No chats yet. Start a chat to begin." : "No chats match this filter.")
          .font(.callout).foregroundStyle(Ink.support).selectionDisabled()
          .padding(.vertical, 4)
      }
    } header: {
      SidebarSectionHeader("Chats") {
        filterMenu
        Button {
          Task { await model.create() }
        } label: {
          SidebarHeaderIcon(systemImage: "square.and.pencil", disabled: model.working)
        }
        .buttonStyle(.plain)
        .disabled(model.working)
        .help("New chat with \(model.agent?.name ?? "this agent")")
        .accessibilityLabel("New Chat")
      }
    }
    if !pinned.isEmpty {
      Section {
        ForEach(pinned) { chatRow($0) }
      } header: {
        SidebarSectionHeader("Pinned")
      }
    }
    ForEach(SidebarRules.groups(chats.filter { $0.pinned != true }), id: \.label) { group in
      Section {
        ForEach(group.chats) { chatRow($0) }
      } header: {
        SidebarSectionHeader(group.label)
      }
    }
  }

  private var filterMenu: some View {
    let active = showTriggers || show != .all
    return Menu {
      Toggle("Hidden trigger sessions", isOn: $showTriggers)
      Divider()
      Picker("Show", selection: $show) {
        ForEach(SidebarShow.allCases) { Text($0.title).tag($0) }
      }.pickerStyle(.inline)
    } label: {
      SidebarHeaderIcon(systemImage: "line.3.horizontal.decrease", active: active)
    }
    .menuStyle(.button)
    .buttonStyle(.plain)
    .menuIndicator(.hidden)
    .fixedSize()
    .help("Filter chats")
    .accessibilityLabel("Filter chats")
  }

  private func chatRow(_ chat: Chat) -> some View {
    HStack(spacing: 6) {
      if let kind = kindIcon(chat.origin) {
        Image(systemName: kind.icon).font(.caption).foregroundStyle(Ink.support).help(kind.label)
          .accessibilityLabel(kind.label)
      }
      if renaming == chat.id {
        TextField("Chat name", text: $draft)
          .textFieldStyle(.plain).focused($renameFocus)
          .onSubmit { commitRename(chat) }
          .onExitCommand { renaming = nil }
          .onChange(of: renameFocus) { if !renameFocus && renaming == chat.id { commitRename(chat) } }
          .onChange(of: draft) { if draft.count > 80 { draft = String(draft.prefix(80)) } }
      } else {
        Text(chat.name).lineLimit(1)
      }
      Spacer(minLength: 4)
      if (chat.unread ?? 0) > 0, chat.id != model.selection { SidebarUnread(count: chat.unread ?? 0) }
      SidebarStatus(status: SidebarRules.status(chat))
      if chat.pinned == true {
        Image(systemName: "pin.fill").font(.caption2).foregroundStyle(Ink.support).accessibilityLabel("Pinned")
      }
    }
    .tag(SidebarDestination.chat(chat.id))
    .help(chat.preview.isEmpty ? chat.name : chat.name + "\n" + chat.preview)
    .contextMenu {
      Button("Rename") { startRename(chat) }
      Button(chat.pinned == true ? "Unpin" : "Pin") {
        Task { await model.send("sessions/" + chat.id.segment, method: "PATCH", body: ["pinned": .bool(chat.pinned != true)]) }
      }
      Divider()
      Button("Delete…", role: .destructive) {
        deletion = SidebarDeletion(
          id: chat.id, title: chat.name, home: false, branches: SidebarRules.branches(of: chat.id, in: model.chats),
          spawned: model.chats.contains { $0.parentSessionId == chat.id })
      }
    }
  }

  private func kindIcon(_ origin: String) -> (icon: String, label: String)? {
    switch origin {
    case "spawned": ("arrow.turn.down.right", "Started by another chat")
    case "trigger": ("clock", "Trigger run")
    case "fork": ("arrow.triangle.branch", "Branch")
    default: nil
    }
  }

  private func startRename(_ chat: Chat) {
    draft = chat.name
    renaming = chat.id
    Task { @MainActor in
      try? await Task.sleep(for: .milliseconds(50))
      renameFocus = true
    }
  }

  private func commitRename(_ chat: Chat) {
    guard renaming == chat.id else { return }
    renaming = nil
    let title = draft.split(whereSeparator: \.isWhitespace).joined(separator: " ")
    guard !title.isEmpty, title != chat.name else { return }
    Task { await model.send("sessions/" + chat.id.segment, method: "PATCH", body: ["title": .string(title)]) }
  }

  private func deletionMessage(_ item: SidebarDeletion) -> String {
    var text = item.home
      ? "The messages in “\(item.title)” will be permanently deleted and a fresh Home chat will open. Saved memories stay."
      : "“\(item.title)” and its messages will be removed. This can’t be undone."
    if item.spawned { text += "\n\nSessions it started stay, but they won’t report back." }
    if !item.branches.isEmpty {
      text += "\n\nIt has \(item.branches.count == 1 ? "a branch" : "\(item.branches.count) branches"), which you can delete too."
    }
    return text
  }

  private func delete(_ item: SidebarDeletion, withForks: Bool) {
    Task {
      var query: [String: String] = [:]
      if withForks { query["withForks"] = "1" }
      if item.home { query["clearHome"] = "1" }
      guard let result = await model.send("sessions/" + item.id.segment, method: "DELETE", query: query) else { return }
      let removed = Set([item.id] + (withForks ? item.branches : []))
      let agent = model.chats.first { $0.id == item.id }?.agentId
      model.chats.removeAll { removed.contains($0.id) }
      let replacement = result["homeSessionId"].text
      if !replacement.isEmpty {
        // The agent now points at its fresh Home chat.
        if let directory = try? await model.api.directory() { model.agents = directory.agents }
        await model.refresh()
        model.openChat(replacement)
      } else if let selected = model.selection, removed.contains(selected) {
        let home = model.agents.first { $0.id == (agent ?? model.agentID) }?.homeSessionId
        model.selection = home
      }
    }
  }

  // MARK: Footer

  /// One full-width button: the whole bar opens Settings.
  private var footer: some View {
    VStack(spacing: 0) {
      Divider()
      Button {
        AppModel.shared.showSettings(AppModel.shared.settings, open: openWindow)
      } label: {
        HStack(spacing: 10) {
          Image(systemName: "gearshape")
            .font(.system(size: 13, weight: .medium))
            .frame(width: 26, height: 26)
            .background(Ink.inset, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 7, style: .continuous).strokeBorder(Ink.divider.opacity(0.7)))
          Text("Settings").font(.system(size: 13, weight: .medium))
          Spacer(minLength: 8)
          Text("⌘,").font(.system(size: 11, weight: .medium)).foregroundStyle(Ink.support.opacity(0.8))
        }
      }
      .buttonStyle(SidebarFooterButtonStyle())
      .padding(.horizontal, 8).padding(.vertical, 8)
      .help(footerHelp)
      .accessibilityLabel("Settings")
      .accessibilityHint("Opens the Settings window")
    }
  }

  private var footerHelp: String {
    let version = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String
    return "Open Settings (⌘,)" + (version.map { " · Rei " + $0 } ?? "")
  }
}

/// A quiet sidebar section heading with optional trailing icon actions aligned on a shared horizontal rhythm.
private struct SidebarSectionHeader<Actions: View>: View {
  let title: String
  @ViewBuilder let actions: Actions

  init(_ title: String, @ViewBuilder actions: () -> Actions) {
    self.title = title
    self.actions = actions()
  }

  init(_ title: String) where Actions == EmptyView {
    self.title = title
    self.actions = EmptyView()
  }

  var body: some View {
    HStack(spacing: 4) {
      Text(title)
        .font(.system(size: 11.5, weight: .semibold))
        .foregroundStyle(Ink.support)
        .lineLimit(1)
      Spacer(minLength: 8)
      if Actions.self != EmptyView.self {
        HStack(spacing: 2) {
          actions
        }
        .padding(.trailing, 2)
      }
    }
    .frame(minHeight: 24)
    .padding(.top, 4)
  }
}

/// Uniform 24 x 24 icon button / menu label for sidebar section headers, with Engawa hover and active states.
private struct SidebarHeaderIcon: View {
  let systemImage: String
  var active = false
  var disabled = false
  @State private var hovering = false

  var body: some View {
    ZStack(alignment: .topTrailing) {
      Image(systemName: systemImage)
        .font(.system(size: 12.5, weight: .medium))
        .imageScale(.medium)
        .foregroundStyle(active || hovering ? Ink.primary : Ink.support)
        .frame(width: 24, height: 24)
        .background(
          RoundedRectangle(cornerRadius: 6, style: .continuous).fill(
            active ? Ink.selected : hovering && !disabled ? Ink.selected.opacity(0.6) : .clear)
        )
      if active {
        Circle()
          .fill(Ink.accent)
          .frame(width: 5, height: 5)
          .padding(3)
      }
    }
    .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
    .opacity(disabled ? 0.4 : 1)
    .onHover { hovering = $0 }
    .animation(.easeOut(duration: 0.12), value: hovering)
  }
}

/// The sidebar's Settings bar: a quiet full-width row that lights on hover and darkens while pressed.
private struct SidebarFooterButtonStyle: ButtonStyle {
  func makeBody(configuration: Configuration) -> some View {
    Row(configuration: configuration)
  }

  private struct Row: View {
    let configuration: Configuration
    @State private var hovering = false
    var body: some View {
      configuration.label
        .foregroundStyle(Ink.primary)
        .padding(.leading, 6).padding(.trailing, 10).padding(.vertical, 6)
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
        .background(
          RoundedRectangle(cornerRadius: 9, style: .continuous).fill(
            configuration.isPressed ? Ink.selected : hovering ? Ink.selected.opacity(0.55) : .clear)
        )
        .onHover { hovering = $0 }
        .animation(.easeOut(duration: 0.12), value: hovering)
    }
  }
}

/// Extra chat filters this Mac offers beside web's "Hidden trigger sessions".
enum SidebarShow: String, CaseIterable, Identifiable {
  case all, unread, running, workers
  var id: String { rawValue }
  var title: String {
    switch self {
    case .all: "All chats"
    case .unread: "Unread"
    case .running: "Running or waiting"
    case .workers: "Workers"
    }
  }
  func includes(_ chat: Chat) -> Bool {
    switch self {
    case .all: true
    case .unread: (chat.unread ?? 0) > 0
    case .running: ["running", "waiting_for_user"].contains(SidebarRules.status(chat))
    case .workers: chat.origin == "spawned"
    }
  }
}

/// New agent messages since the read marker every device shares.
struct SidebarUnread: View {
  let count: Int
  var body: some View {
    Text(count > 99 ? "99+" : "\(count)")
      .font(.caption2.weight(.semibold)).monospacedDigit().foregroundStyle(Ink.canvas)
      .padding(.horizontal, 5).padding(.vertical, 1)
      .background(Ink.accent, in: Capsule())
      .accessibilityLabel(SidebarRules.unreadLabel(count))
      .help(SidebarRules.unreadLabel(count))
  }
}

/// Running (a spinner), waiting for you (ochre) or failed (red); nothing for idle, completed and cancelled.
struct SidebarStatus: View {
  let status: String
  var body: some View {
    if let label = SidebarRules.statusLabel(status) {
      Group {
        switch status {
        case "running": ProgressView().controlSize(.mini)
        case "waiting_for_user": Image(systemName: "hand.raised.fill").font(.caption2).foregroundStyle(Ink.attention)
        default: Image(systemName: "exclamationmark.circle.fill").font(.caption2).foregroundStyle(Ink.error)
        }
      }
      .frame(width: 14, height: 14)
      .help(label).accessibilityLabel(label)
    }
  }
}
