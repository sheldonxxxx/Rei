import SwiftUI

// Plain-language labels and small rules the chat shares with Rei web (lib/policy.ts, lib/activity.ts, lib/trace.ts,
// lib/approvals.ts, lib/quiet.ts). Kept in one place so the transcript, cards and Inspector say the same thing.

enum ChatWords {
  static let actionClass: [String: String] = [
    "read_internal": "Read", "read_external": "Read outside content", "write_internal": "Write",
    "write_device": "Change files on your device",
    "write_external": "Reversible write", "send": "Send", "irreversible": "Irreversible", "credentials": "Login",
    "memory_write": "Memory write", "configure": "Set up",
  ]
  static let profiles = ["strict", "standard", "yolo"]
  static func profile(_ name: String) -> String {
    ["strict": "Strict", "standard": "Standard", "yolo": "YOLO", "relaxed": "Standard"][name] ?? name.displayName
  }
  static func profileHelp(_ name: String) -> String {
    switch name {
    case "strict": "Asks before web research and actions outside the sandbox."
    case "yolo":
      "Runs built-in actions automatically, including sends and irreversible actions. Logins still need you."
    default: "Researches, makes reversible edits, manages triggers, and updates memory automatically."
    }
  }

  /// "0.8 s", "2.3 s", "1 min 4 s".
  static func duration(_ ms: Double?) -> String {
    guard let ms else { return "…" }
    if ms < 1000 { return "\(Int(ms.rounded())) ms" }
    let s = ms / 1000
    if s < 60 { return s < 10 ? String(format: "%.1f s", s) : "\(Int(s.rounded())) s" }
    let m = Int(s / 60)
    return "\(m) min \(Int((s - Double(m * 60)).rounded())) s"
  }

  /// Compact token counts: 1.2K, 34K, 1.1M.
  static func tokens(_ value: Double?) -> String {
    guard let value else { return "Unavailable" }
    return value.formatted(.number.notation(.compactName).precision(.fractionLength(0...1)))
  }

  static func when(_ ms: Double) -> String {
    guard ms > 0 else { return "" }
    let date = Format.date(ms)
    return Calendar.current.isDateInToday(date)
      ? date.formatted(date: .omitted, time: .shortened) : date.formatted(date: .abbreviated, time: .shortened)
  }

  /// "111.6 tok/s", matching web's one-decimal throughput.
  static func throughput(_ tokensPerSecond: Double) -> String {
    tokensPerSecond.formatted(.number.precision(.fractionLength(1))) + " tok/s"
  }

  /// "3 h 20 min", "12 min", "under a minute".
  static func timeLeft(_ expiresAt: Double?) -> String {
    guard let expiresAt else { return "" }
    let minutes = Int(((expiresAt - Date().timeIntervalSince1970 * 1000) / 60_000).rounded(.down))
    if minutes < 1 { return "under a minute" }
    if minutes < 60 { return "\(minutes) min" }
    let hours = minutes / 60
    if hours < 48 { return minutes % 60 == 0 ? "\(hours) h" : "\(hours) h \(minutes % 60) min" }
    return "\(hours / 24) days"
  }
}

// MARK: - Approvals

extension Approval {
  var pending: Bool { status == "pending" }
  var classLabel: String { ChatWords.actionClass[actionClass ?? ""] ?? (actionClass ?? "").displayName }

  /// "Approved once", "Approved for 4 hours", "Denied" …
  var decisionLabel: String {
    switch status {
    case "approved":
      switch grantLength {
      case "once": return "Approved once"
      case "session": return "Approved for this chat"
      case "web_session": return "All web approved for this chat"
      case "agent": return "Approved for this agent"
      case "hours":
        if let end = grantExpiresAt, let start = decidedAt {
          let hours = Int(((end - start) / 3_600_000).rounded())
          if hours >= 1 { return "Approved for \(hours) \(hours == 1 ? "hour" : "hours")" }
        }
        return "Approved for a set time"
      case "always": return "Always allowed"
      case "trigger": return "Approved for this trigger"
      default: return "Approved"
      }
    case "denied": return "Denied"
    case "expired": return "Expired"
    case "cancelled": return "Cancelled"
    default: return "Approval needed"
    }
  }

  var executionLabel: String? {
    switch execution {
    case "ran": "Ran"
    case "failed": "Failed"
    case "needs_approval": "Fresh approval needed"
    case "interrupted": "Interrupted · May have run"
    default: nil
    }
  }

  /// A short action and target for the card. MCP calls name the app and the tool, then the most telling argument.
  var description: (action: String, target: String?) {
    guard let preview, preview["kind"] == "mcp-provider" else { return (summary, nil) }
    let app = preview["connectorName"].text
    let prefix = app.lowercased() + "-"
    let name = preview["tool"].text.replacingOccurrences(of: "_", with: "-")
    let verb = (name.lowercased().hasPrefix(prefix) ? String(name.dropFirst(prefix.count)) : name)
      .replacingOccurrences(of: "-", with: " ")
    let action = app + " · " + verb.prefix(1).uppercased() + verb.dropFirst()
    guard let parsed = try? JSONDecoder().decode(Value.self, from: Data(argsPreview.utf8)) else { return (action, nil) }
    let args = parsed["arguments"].fields
    let keys = ["to", "recipient", "destination", "query", "url", "path", "title", "name", "id"]
    guard let key = keys.first(where: { args[$0] != nil }) ?? args.keys.sorted().first, let value = args[key] else {
      return (action, nil)
    }
    var text: String
    if case .string(let s) = value {
      text = s.split(whereSeparator: \.isWhitespace).joined(separator: " ")
    } else {
      text = String(decoding: (try? JSONEncoder().encode(value)) ?? Data(), as: UTF8.self)
    }
    if text.count > 128 { text = String(text.prefix(127)) + "…" }
    return (action, key.replacingOccurrences(of: "_", with: " ") + " “" + text + "”")
  }

  var taintWarning: String {
    if actionClass == "memory_write" {
      return "This chat read outside content, so this memory change needs approval. Check what would be saved."
    }
    if taint.contains("private") {
      return taint.contains("external")
        ? "This chat has read outside content and may hold private data. Check the details before approving."
        : "This chat may hold private data. Check the details before approving."
    }
    return "This chat has read outside content. Check the details before approving."
  }
}

// MARK: - Trace steps

/// One step of a run's trace (`StepSummary`), read from the server's JSON.
struct ChatStep: Identifiable, Hashable {
  let value: Value
  var id: String { value["id"].text }
  var type: String { value["type"].text }
  var status: String { value["status"].text }
  var tool: String { value["toolName"].text }
  var callID: String { value["toolCallId"].text }
  var parentStep: String { value["parentStepId"].text }
  var decision: String { value["decision"].text }
  var approvalID: String { value["approvalId"].text }
  var sideEffect: Bool { value["sideEffect"].flag }
  var latency: Double? { value["latencyMs"] == .null ? nil : value["latencyMs"].numeric }
  var isScript: Bool { type == "tool.call" && tool == "codemode" }
  var isSurface: Bool { type == "tool.call" && ["show_surface", "update_surface"].contains(tool) }

  var label: String {
    if type == "llm.call" { return "Model call" }
    let activity = value["activity"].text.trimmingCharacters(in: .whitespacesAndNewlines)
    if isScript { return activity.isEmpty ? "Ran a script" : activity }
    if isSurface && status == "error" {
      return tool == "show_surface" ? "A surface was refused and sent back to fix" : "A surface change was refused"
    }
    if type == "capabilities.changed" { return "Capabilities changed" }
    if type == "delegation.routing" { return "Delegation routing" }
    let summary = value["summary"].text.trimmingCharacters(in: .whitespacesAndNewlines)
    if !activity.isEmpty { return activity }
    if !summary.isEmpty { return summary }
    return tool.isEmpty ? "Use a tool" : tool.replacingOccurrences(of: "_", with: " ")
  }

  func decided(_ outcomes: [String: String]) -> String? {
    guard status == "blocked", decision == "ask", !approvalID.isEmpty else { return nil }
    return ["approved": "Approved", "denied": "Denied", "expired": "Expired", "cancelled": "Cancelled"][
      outcomes[approvalID] ?? ""]
  }

  func symbol(_ outcomes: [String: String]) -> String {
    if decided(outcomes) == "Approved" { return "checkmark.circle" }
    if ["error", "blocked", "not_executed"].contains(status) { return "exclamationmark.triangle" }
    if type == "llm.call" { return "sparkles" }
    if type == "capabilities.changed" { return "puzzlepiece.extension" }
    if type == "delegation.routing" { return "arrow.triangle.branch" }
    switch tool {
    case "codemode": return "curlybraces"
    case "bash": return "terminal"
    case "show_surface", "update_surface": return "square.grid.2x2"
    case "read", "read_skill_file", "use_skill": return "book"
    case "write", "edit": return "pencil"
    default: break
    }
    if tool.contains("search") { return "magnifyingglass" }
    if tool.hasPrefix("web_") || tool.hasPrefix("browser_") { return "globe" }
    if tool.hasSuffix("_session") || tool == "list_sessions" { return "bubble.left.and.bubble.right" }
    if tool.hasPrefix("memory_") { return "brain" }
    if tool.hasPrefix("knowledge_") { return "doc.text" }
    return "wrench.and.screwdriver"
  }

  func statusWord(_ outcomes: [String: String], waiting: Bool = false, parked: Set<String> = []) -> String {
    if let word = decided(outcomes) { return word }
    switch status {
    case "running":
      if (waiting && decision == "ask") || (!approvalID.isEmpty && outcomes[approvalID] == "pending") {
        return "Waiting for approval"
      }
      if !callID.isEmpty && parked.contains(callID) { return decision == "ask" ? "Waiting for approval" : "Waiting" }
      return "Running"
    case "error": return "Failed"
    case "cancelled": return "Stopped"
    case "not_executed": return value["errorCode"] == "interrupted" ? "Interrupted" : "Not run"
    case "blocked": return decision == "ask" ? "Needs approval" : "Blocked"
    default: return "Completed"
    }
  }

  func tone(_ outcomes: [String: String]) -> Color {
    if let word = decided(outcomes) { return word == "Approved" ? Ink.primary : Ink.support }
    switch status {
    case "blocked": return Ink.attention
    case "error": return Ink.error
    case "running": return Ink.primary
    default: return Ink.support
    }
  }

  /// "Model · gpt · 1,234 → 321 tokens · 2.3 s"
  var line: String {
    let time = status == "running" ? "running…" : ChatWords.duration(latency)
    if type == "llm.call" {
      let tokens = value["tokens"]
      var count = ""
      if tokens["input"] != .null || tokens["output"] != .null {
        let n = { (v: Value) in v == .null ? "?" : v.numeric.formatted() }
        count = n(tokens["input"]) + " → " + n(tokens["output"]) + " tokens"
      } else if tokens["total"] != .null {
        count = tokens["total"].numeric.formatted() + " tokens"
      }
      return ["Model", value["model"].text, count, time, status == "error" ? "failed" : ""].filter { !$0.isEmpty }
        .joined(separator: " · ")
    }
    if type == "capabilities.changed" {
      return value["summary"].text.isEmpty ? "Connector tools changed" : value["summary"].text
    }
    let decisionWord =
      decision.isEmpty
      ? ""
      : status == "blocked" && decision == "ask"
        ? "waiting for you" : ["allow": "allowed", "granted": "granted", "ask": "asked you", "deny": "denied"][decision]
          ?? decision
    return [
      tool.isEmpty ? "tool" : tool, ChatWords.actionClass[value["actionClass"].text] ?? "", decisionWord, time,
      status == "error" ? "failed" : "", status == "not_executed" ? "not run" : "",
    ].filter { !$0.isEmpty }.joined(separator: " · ")
  }
}

/// One run of the trace (`RunTrace`).
struct ChatRun: Identifiable {
  let value: Value
  var id: String { value["run"]["id"].text }
  var status: String { value["run"]["status"].text }
  var live: Bool { ["running", "queued"].contains(status) }
  var trigger: String { value["triggerMessageId"].text }
  var steps: [ChatStep] { value["steps"].list.map(ChatStep.init) }
  /// The tool calls the transcript lists; a Surface that worked shows itself in the reply.
  var activitySteps: [ChatStep] {
    steps.filter { $0.type == "tool.call" && !($0.isSurface && $0.status != "error") }
  }
  var totals: Value { value["totals"] }
  var outputTokensPerSecond: Double? {
    guard case .number(let value) = totals["outputTokensPerSecond"], value.isFinite else { return nil }
    return value
  }
  var startedAt: Double { value["run"]["startedAt"].numeric }
  var statusLabel: String {
    ["queued": "Queued", "running": "Running", "completed": "Finished", "failed": "Failed", "cancelled": "Cancelled"][
      status] ?? status.displayName
  }
}

// MARK: - Transcript rules

enum ChatRules {
  /// The server's note of an approval you gave; the card already says it.
  static func isApprovalEcho(_ m: Message) -> Bool {
    m.role == "notice" && m.text.wholeMatch(of: /You approved #\d+: [\s\S]*/) != nil
  }

  static func outcomes(_ messages: [Message]) -> [String: String] {
    var out: [String: String] = [:]
    for m in messages where m.role == "approval" { if let a = m.approval { out[a.id] = a.status } }
    return out
  }

  /// A run's approval card goes above that run's reply: decide before reading the answer that depended on it.
  static func liftApprovalCards(_ messages: [Message]) -> [Message] {
    var replyAt: [String: Int] = [:]
    for (i, m) in messages.enumerated() where m.role == "assistant" { if let run = m.runId { replyAt[run] = i } }
    guard !replyAt.isEmpty else { return messages }
    var byRun: [String: [Message]] = [:]
    var lifted = Set<String>()
    for m in messages where m.role == "approval" {
      guard let run = m.runId, replyAt[run] != nil else { continue }
      lifted.insert(m.id)
      byRun[run, default: []].append(m)
    }
    guard !lifted.isEmpty else { return messages }
    var out: [Message] = []
    for (i, m) in messages.enumerated() {
      if m.role == "assistant", let run = m.runId, replyAt[run] == i { out += byRun[run] ?? [] }
      if !lifted.contains(m.id) { out.append(m) }
    }
    return out
  }

  /// Runs the assistant started by itself whose only work was saving memory: their reply repeats what was said.
  static func quietRuns(_ runs: [ChatRun], outcomes: [String: String], messages: [Message]) -> Set<String> {
    let yours = Set(messages.filter { $0.role == "user" }.map(\.id))
    var quiet = Set<String>()
    for run in runs {
      if run.value["run"]["dismissed"].flag {
        quiet.insert(run.id)
        continue
      }
      if (!run.trigger.isEmpty && yours.contains(run.trigger)) || run.status != "completed" { continue }
      let steps = run.steps
      let tools = steps.filter { $0.type == "tool.call" }
      let onlyMemory =
        !tools.isEmpty
        && steps.allSatisfy { $0.type == "llm.call" || ($0.type == "tool.call" && $0.tool.hasPrefix("memory_")) }
        && tools.allSatisfy {
          $0.status != "error" && $0.status != "not_executed" && !($0.status == "blocked" && $0.decided(outcomes) == nil)
        }
      if onlyMemory { quiet.insert(run.id) }
    }
    return quiet
  }

  /// Bookkeeping the chat leaves out: an approval you gave, memory chips are shown separately, quiet replies.
  static func isNoise(_ m: Message, quiet: Set<String>) -> Bool {
    if m.role == "approval", let a = m.approval {
      return a.status == "approved" && a.groupId == nil && a.resumesTool != true
    }
    return m.role == "assistant" && m.runId.map(quiet.contains) == true
  }
}

// MARK: - Agent details

/// The parts of an agent record the chat shows (avatar, model, capabilities), read from `GET /api/agents`.
struct ChatAgentInfo {
  var value: Value = .null
  var avatar: String { value["avatar"].text }
  var model: String? { value["model"] == .null ? nil : value["model"].text }
  var effort: String { value["thinkingLevel"].text.isEmpty ? "off" : value["thinkingLevel"].text }
  func capability(_ key: String) -> Value { value["capabilities"][key] }
  func allowed(_ key: String) -> [String]? {
    value[key] == .null ? nil : value[key].list.map(\.text)
  }
}

/// An agent's look: a picture, an emoji or short badge, or the Rei portrait for built-in bots.
struct ChatAvatar: View {
  let avatar: String
  var size: CGFloat = 26
  var body: some View {
    Group {
      if avatar.hasPrefix("data:image/"), let comma = avatar.firstIndex(of: ","),
        let data = Data(base64Encoded: String(avatar[avatar.index(after: comma)...])), let image = NSImage(data: data)
      {
        Image(nsImage: image).resizable().scaledToFill()
          .frame(width: size, height: size).clipShape(Circle())
      } else if !avatar.isEmpty && !avatar.hasPrefix("bot:") && !avatar.hasPrefix("data:") {
        Text(avatar).font(.system(size: size * (avatar.count > 2 ? 0.36 : 0.6))).lineLimit(1)
          .minimumScaleFactor(0.5).frame(width: size, height: size).background(Ink.inset, in: Circle())
      } else {
        Portrait(size: size).clipShape(Circle())
      }
    }.accessibilityHidden(true)
  }
}

// MARK: - Small shared views

/// A copy button that confirms with a checkmark for a moment.
struct ChatCopyButton: View {
  let text: String
  var label = "Copy"
  @State private var copied = false
  var body: some View {
    Button(copied ? "Copied" : label, systemImage: copied ? "checkmark" : "doc.on.doc") {
      NSPasteboard.general.clearContents()
      NSPasteboard.general.setString(text, forType: .string)
      copied = true
      Task {
        try? await Task.sleep(for: .seconds(1.4))
        copied = false
      }
    }.labelStyle(.iconOnly).buttonStyle(.borderless).help(copied ? "Copied" : label).foregroundStyle(Ink.support)
  }
}

/// Three dots: the assistant has started and nothing has streamed yet.
struct ChatThinking: View {
  @Environment(\.accessibilityReduceMotion) private var still
  var body: some View {
    TimelineView(.animation(minimumInterval: 0.1, paused: still)) { context in
      let t = context.date.timeIntervalSinceReferenceDate
      HStack(spacing: 5) {
        ForEach(0..<3, id: \.self) { i in
          Circle().fill(Ink.support).frame(width: 6, height: 6)
            .opacity(still ? 0.7 : 0.35 + 0.65 * max(0, sin((t * 2 * .pi / 1.2) - Double(i) * 0.8)))
        }
      }.frame(height: 16)
    }
    .accessibilityElement().accessibilityLabel("Thinking")
  }
}

/// A label and value row for fact lists in cards and the Inspector.
struct ChatFact: View {
  let label: String
  let value: String
  var body: some View {
    GridRow(alignment: .firstTextBaseline) {
      Text(label).foregroundStyle(Ink.support).gridColumnAlignment(.leading)
      Text(value).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
    }.font(.callout)
  }
}

/// Preformatted text in a scrolling, selectable box (tool arguments, outputs).
struct ChatPre: View {
  let text: String
  var maxHeight: CGFloat = 240
  var body: some View {
    let lines = text.reduce(into: 1) { n, c in if c == "\n" { n += 1 } } + text.count / 90
    Scroller {
      Text(verbatim: text).font(.system(.caption, design: .monospaced)).textSelection(.enabled)
        .frame(maxWidth: .infinity, alignment: .leading).padding(10)
    }
    .frame(height: min(maxHeight, CGFloat(lines) * 15 + 22))
    .background(Ink.inset, in: RoundedRectangle(cornerRadius: 10))
    .overlay { RoundedRectangle(cornerRadius: 10).strokeBorder(Ink.divider) }
  }
}
