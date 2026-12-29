import Foundation

/// Expressive character mood driven strictly by real Rei activity and interaction state.
enum BuddyMood: String, Equatable, Sendable {
  case idle
  case sleeping
  case attentive
  case thinking
  case working
  case needsYou
  case happy
  case error
}

/// Optional mini cut-paper prop drawn beside Buddy while working.
enum BuddyToolProp: String, Equatable, Sendable {
  case none
  case reading
  case coding
  case browsing
  case writing
}

/// Inputs sampled from Workspace, FloatingChatFeed, Rei Link, and local UI state.
struct BuddyStateInput: Equatable, Sendable {
  var isDraggingOver = false
  var isCardOpen = false
  var pendingApprovals = 0
  var pendingTakeovers = 0
  var activeFeedBusy = false
  var activeFeedStreamingText = false
  var activeBrowserHost: String?
  var runningSessions = 0
  var linkBusy = false
  var linkBrowserActive = false
  var linkFoldersActive = false
  var linkMcpActive = false
  var hasError = false
  var recentCompletionFailed = false
  var recentCompletionSucceeded = false
  var secondsSinceCompletion: TimeInterval = .infinity
  var isSnoozed = false
  var sleepThresholdSeconds: TimeInterval = 300
  var secondsSinceActivity: TimeInterval = 0
}

struct BuddyStateOutput: Equatable, Sendable {
  var mood: BuddyMood
  var prop: BuddyToolProp
  var badgeCount: Int
  var statusLabel: String
}

/// Pure mood/prop resolver for Rei Buddy.
enum BuddyState {
  static func resolve(_ input: BuddyStateInput) -> BuddyStateOutput {
    let waiting = max(0, input.pendingApprovals) + max(0, input.pendingTakeovers)

    // 1. Active drag over the buddy always gets immediate attentive feedback.
    if input.isDraggingOver {
      return BuddyStateOutput(
        mood: .attentive,
        prop: .none,
        badgeCount: waiting,
        statusLabel: "Drop to ask"
      )
    }

    // 2. Approvals or takeovers wake Buddy from sleep immediately.
    if waiting > 0 {
      let label = waiting == 1 ? "Needs you" : "\(waiting) need you"
      return BuddyStateOutput(
        mood: .needsYou,
        prop: .none,
        badgeCount: waiting,
        statusLabel: label
      )
    }

    // 3. Running work / streaming / active Rei Link lending.
    let working = input.activeFeedBusy || input.runningSessions > 0 || input.linkBusy
    if working {
      let hasBrowsing = !(input.activeBrowserHost ?? "").isEmpty || input.linkBrowserActive
      let hasCoding = input.linkFoldersActive || input.linkMcpActive
      let prop: BuddyToolProp
      let mood: BuddyMood
      let label: String

      if hasBrowsing {
        prop = .browsing
        mood = .working
        if let host = input.activeBrowserHost, !host.isEmpty {
          label = "Working on \(host)"
        } else {
          label = "Browsing…"
        }
      } else if hasCoding {
        prop = .coding
        mood = .working
        label = "Working on this Mac…"
      } else if input.activeFeedStreamingText {
        prop = .writing
        mood = .working
        label = "Replying…"
      } else if input.activeFeedBusy && !input.linkBusy {
        prop = .none
        mood = .thinking
        label = "Thinking…"
      } else {
        prop = .reading
        mood = .working
        label = input.runningSessions > 1 ? "\(input.runningSessions) chats running…" : "Working…"
      }
      return BuddyStateOutput(mood: mood, prop: prop, badgeCount: 0, statusLabel: label)
    }

    // 4. Quick chat open & focused.
    if input.isCardOpen {
      return BuddyStateOutput(mood: .attentive, prop: .none, badgeCount: 0, statusLabel: "Listening")
    }

    // 5. Recent failure or disconnected error state.
    if input.hasError || (input.recentCompletionFailed && input.secondsSinceCompletion < 4) {
      return BuddyStateOutput(mood: .error, prop: .none, badgeCount: 0, statusLabel: "Needs attention")
    }

    // 6. Brief happy bounce when a run finishes cleanly.
    if input.recentCompletionSucceeded && input.secondsSinceCompletion < 2.5 {
      return BuddyStateOutput(mood: .happy, prop: .none, badgeCount: 0, statusLabel: "Done")
    }

    // 7. Manual snooze or idle nap timer.
    if input.isSnoozed
      || (input.sleepThresholdSeconds > 0 && input.secondsSinceActivity >= input.sleepThresholdSeconds)
    {
      return BuddyStateOutput(mood: .sleeping, prop: .none, badgeCount: 0, statusLabel: "Resting")
    }

    // 8. Quiet idle.
    return BuddyStateOutput(mood: .idle, prop: .none, badgeCount: 0, statusLabel: "Ready")
  }
}

/// Pure agent and main-chat resolution helpers for Rei Buddy.
enum BuddyAgentSelection {
  static func resolveAgent(selectedAgentID: String?, companionAgentID: String, agents: [Agent]) -> Agent? {
    if let selectedAgentID, let match = agents.first(where: { $0.id == selectedAgentID }) {
      return match
    }
    if let companion = agents.first(where: { $0.id == companionAgentID }) {
      return companion
    }
    return agents.first
  }

  static func mainSessionID(for agent: Agent?) -> String? {
    guard let id = agent?.homeSessionId, !id.isEmpty else { return nil }
    return id
  }

  static func agentMenuTitle(agent: Agent, homeChat: Chat?) -> String {
    let takeover = homeChat?.browser?["takeover"]
    let pendingTakeover = takeover != nil && takeover != .null
      && takeover?["status"] == "pending"
      && takeover?["requestedBy"] == "agent"
    if (homeChat?.pendingApprovals ?? 0) > 0 || pendingTakeover {
      return "\(agent.name) (Needs you)"
    }
    if (homeChat?.unread ?? 0) > 0 {
      return "\(agent.name) •"
    }
    return agent.name
  }
}
