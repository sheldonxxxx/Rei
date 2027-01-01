import Foundation

// Rules the sidebar shares with Rei web (state/global.ts, lib/time.ts, lib/policy.ts, lib/family.ts).

/// Where a sidebar row leads. Agents' Home chats and chats are `.chat`; waiting rows open their chat.
enum SidebarDestination: Hashable {
  case chat(String)
  case area(String)
  case space(String)
  case waiting(String)
}

enum SidebarRules {
  /// "waiting_for_user" while approvals or a browser takeover wait for you, otherwise the session's own status.
  static func status(_ chat: Chat) -> String {
    (chat.pendingApprovals ?? 0) > 0 || chat.browser?["takeover"]["status"] == "pending" ? "waiting_for_user" : chat.status
  }

  /// The word for a status the row marks; nil for idle, completed and cancelled.
  static func statusLabel(_ status: String) -> String? {
    switch status {
    case "running": "Running"
    case "failed": "Failed"
    case "waiting_for_user": "Waiting for you"
    default: nil
    }
  }

  static func unreadLabel(_ count: Int) -> String { count == 1 ? "1 unread message" : "\(count) unread messages" }

  /// One agent's chats, newest first. Home chats stay out (they open from the agents). Hidden trigger runs stay out
  /// unless open, waiting for you, failed, or `showTriggers` is on.
  static func chats(_ all: [Chat], agents: [Agent], agentID: String, selected: String?, showTriggers: Bool) -> [Chat] {
    let homes = Set(agents.map(\.homeSessionId))
    return all.filter { chat in
      chat.agentId == agentID && chat.origin != "home" && !homes.contains(chat.id)
        && (chat.id == selected || chat.hideInList != true || showTriggers || chat.status == "failed"
          || status(chat) == "waiting_for_user")
    }.sorted { a, b in
      let (x, y) = (a.updatedAt ?? 0, b.updatedAt ?? 0)
      return x != y ? x > y : a.id > b.id
    }
  }

  /// "Today", "Yesterday", "Previous 7 days", "Previous 30 days", then the month (and year when it is not this one).
  static func dateGroup(_ ms: Double, now: Date = .now) -> String {
    let calendar = Calendar.current
    let date = Format.date(ms)
    let days = calendar.dateComponents([.day], from: calendar.startOfDay(for: date), to: calendar.startOfDay(for: now))
      .day ?? 0
    if days <= 0 { return "Today" }
    if days == 1 { return "Yesterday" }
    if days < 7 { return "Previous 7 days" }
    if days < 30 { return "Previous 30 days" }
    let sameYear = calendar.component(.year, from: date) == calendar.component(.year, from: now)
    return date.formatted(sameYear ? .dateTime.month(.wide) : .dateTime.month(.wide).year())
  }

  /// Consecutive runs of chats (already newest first) under their date label.
  static func groups(_ chats: [Chat], now: Date = .now) -> [(label: String, chats: [Chat])] {
    var out: [(label: String, chats: [Chat])] = []
    for chat in chats {
      let label = dateGroup(chat.updatedAt ?? 0, now: now)
      if out.last?.label == label {
        out[out.count - 1].chats.append(chat)
      } else {
        out.append((label, [chat]))
      }
    }
    return out
  }

  /// Chats branched from `id`, and from those, transitively.
  static func branches(of id: String, in all: [Chat]) -> [String] {
    var out: [String] = []
    var queue = [id]
    while !queue.isEmpty {
      let current = queue.removeFirst()
      for chat in all where chat.forkedFrom?["sessionId"].text == current && !out.contains(chat.id) {
        out.append(chat.id)
        queue.append(chat.id)
      }
    }
    return out
  }
}

/// A request to delete a chat or clear an agent's Home chat, with what the confirmation needs to say.
struct SidebarDeletion: Identifiable {
  let id: String
  let title: String
  let home: Bool
  let branches: [String]
  let spawned: Bool
}
