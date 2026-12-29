import SwiftUI

/// Every approval waiting on you, across chats, grouped by chat. Deciding here is the same as deciding in the chat.
struct ApprovalsArea: View {
  let model: Workspace
  @State private var approvals: [Approval]?
  @State private var error: String?
  @State private var reload = 0

  var body: some View {
    AreaPage(title: "Approvals", subtitle: "Actions your agents asked to take. Decide here or in the chat.") {
      Button("Refresh", systemImage: "arrow.clockwise") { reload += 1 }.help("Refresh")
    } content: {
      InlineError(message: error)
      if let approvals {
        if approvals.isEmpty {
          EmptyState(
            title: "Nothing waiting", systemImage: "checkmark.seal",
            message: "When an agent needs your OK before acting, it shows up here and in its chat.")
        } else {
          ForEach(chats(approvals), id: \.id) { chat in
            VStack(alignment: .leading, spacing: 10) {
              HStack {
                Text(chat.title).font(.headline).lineLimit(1)
                Badge(text: "\(chat.items.count) waiting", tone: .attention)
                Spacer()
                Button("Open Chat") { model.openChat(chat.id) }.buttonStyle(.link)
              }
              ForEach(groups(chat.items), id: \.id) { group in
                if group.items.count > 1 {
                  ApprovalGroupCard(id: group.id, approvals: group.items, model: model, chatID: chat.id)
                } else if let approval = group.items.first {
                  ApprovalCard(approval: approval, model: model, chatID: chat.id) {
                    Task {
                      try? await Task.sleep(for: .seconds(1))
                      reload += 1
                    }
                  }
                }
              }
            }
            .padding(.bottom, 8)
          }
        }
      } else {
        ProgressView().frame(maxWidth: .infinity, minHeight: 160)
      }
    }
    .task(id: reload) { await load() }
    // Approvals change as chats run; keep the list fresh while it is open.
    .task {
      while !Task.isCancelled {
        try? await Task.sleep(for: .seconds(10))
        await load()
      }
    }
  }

  private struct Chat {
    let id, title: String
    let items: [Approval]
  }

  private struct Group {
    let id: String
    let items: [Approval]
  }

  private func chats(_ approvals: [Approval]) -> [Chat] {
    var order: [String] = []
    var byChat: [String: [Approval]] = [:]
    for approval in approvals {
      let key = approval.sessionId ?? ""
      if byChat[key] == nil { order.append(key) }
      byChat[key, default: []].append(approval)
    }
    return order.map { key in
      let items = byChat[key] ?? []
      let title =
        model.chats.first { $0.id == key }?.name ?? items.first?.sessionTitle.flatMap { $0.isEmpty ? nil : $0 }
        ?? "A chat"
      return Chat(id: key, title: title, items: items)
    }
  }

  private func groups(_ approvals: [Approval]) -> [Group] {
    var order: [String] = []
    var byGroup: [String: [Approval]] = [:]
    for approval in approvals {
      let key = approval.groupId ?? approval.id
      if byGroup[key] == nil { order.append(key) }
      byGroup[key, default: []].append(approval)
    }
    return order.map { Group(id: $0, items: byGroup[$0] ?? []) }
  }

  private func load() async {
    do {
      let result = try await model.api.call("approvals")
      let pending = result["approvals"].list.filter { $0["status"] == .null || $0["status"] == "pending" }
      approvals = try Value.array(pending).decoded([Approval].self)
      error = nil
    } catch {
      if !Task.isCancelled { self.error = error.localizedDescription }
    }
  }
}
