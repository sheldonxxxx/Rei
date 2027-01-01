import SwiftUI

// Approval and takeover cards, drawn from structured fields only (never model text as Markdown), as in Rei web's
// ApprovalCard, ApprovalGroupCard, ApprovalPreview and TakeoverCard.

/// How a card shown outside the main window (Buddy's) opens a chat. Without one, the chat is selected in the window the
/// card is in.
struct OpenChatAction: Sendable {
  let open: @MainActor @Sendable (String) -> Void
}

extension EnvironmentValues {
  @Entry var openChat: OpenChatAction? = nil
}

/// Opens another chat from a card that belongs to a different session (the parent-chat mirror, the Approvals area).
struct ChatLink: View {
  let model: Workspace
  let id: String
  let title: String
  @Environment(\.openChat) private var openChat
  var body: some View {
    Button {
      if let openChat { openChat.open(id) } else { model.openChat(id) }
    } label: {
      Text(title.isEmpty ? "Open chat" : title).underline()
    }.buttonStyle(.plain).foregroundStyle(Ink.accent).help("Open this chat")
  }
}

private let grantLabels: [String: String] = [
  "once": "Just this once", "session": "For this chat", "web_session": "All web for this chat",
  "agent": "For this agent", "hours": "For a number of hours", "always": "Always", "trigger": "For this trigger",
]

/// A blocked call waiting for you, or what became of it.
struct ApprovalCard: View {
  let approval: Approval
  let model: Workspace
  /// The chat the card is shown in; a card for another session says where it is from.
  var chatID: String?
  /// The newest pending card in the chat answers ⌥⌘Return (approve) and ⌥⌘Delete (deny).
  var shortcuts = false
  var decided: (() -> Void)?
  @State private var local: Approval?

  var body: some View {
    let shown = approval.pending ? local ?? approval : approval
    Group {
      if shown.pending {
        PendingApproval(approval: shown, model: model, chatID: chatID, shortcuts: shortcuts) {
          local = $0
          decided?()
        }
      } else {
        DecidedApproval(approval: shown, model: model, chatID: chatID)
      }
    }.frame(maxWidth: .infinity, alignment: .leading)
  }
}

/// Kept for screens that still use the old name.
struct ApprovalView: View {
  let approval: Approval
  let model: Workspace
  var completion: (() -> Void)? = nil
  var body: some View { ApprovalCard(approval: approval, model: model, decided: completion) }
}

private struct ApprovalFacts: View {
  let approval: Approval
  let model: Workspace
  let chatID: String?
  var body: some View {
    let agent = model.agents.first { $0.id == approval.agentId }?.name ?? approval.agentId ?? "An agent"
    Grid(alignment: .leading, horizontalSpacing: 14, verticalSpacing: 4) {
      ChatFact(label: "Requested by", value: agent)
      if approval.connector == "mcp", let preview = approval.preview, preview["kind"] == "mcp-provider" {
        ChatFact(label: "App", value: preview["connectorName"].text)
        ChatFact(label: "Tool", value: preview["tool"].text)
      } else {
        ChatFact(
          label: "Action",
          value: [approval.connector ?? approval.tool, approval.operation ?? ""].filter { !$0.isEmpty }
            .joined(separator: " · "))
        if let destination = approval.destination, !destination.isEmpty {
          ChatFact(label: "Destination", value: destination)
        }
      }
      if approval.parentCallId != nil { ChatFact(label: "Asked by", value: "A script") }
      if let session = approval.sessionId, session != chatID {
        GridRow(alignment: .firstTextBaseline) {
          Text("Chat").foregroundStyle(Ink.support)
          ChatLink(model: model, id: session, title: approval.sessionTitle ?? "")
        }.font(.callout)
      }
    }
  }
}

private struct PendingApproval: View {
  let approval: Approval
  let model: Workspace
  let chatID: String?
  let shortcuts: Bool
  let done: (Approval) -> Void
  @State private var length = "once"
  @State private var hours = 1
  @State private var details = false
  @State private var busy = false
  @State private var error: String?
  @State private var confirmAlways = false

  private var lengths: [String] {
    guard approval.lengths.count > 1 else { return [] }
    guard approval.lengths.contains("trigger") else { return approval.lengths }
    var rest = approval.lengths.filter { $0 != "trigger" }
    rest.insert("trigger", at: (rest.firstIndex(of: "once") ?? -1) + 1)
    return rest
  }

  var body: some View {
    let mcp = approval.connector == "mcp"
    let (action, target) = approval.description
    VStack(alignment: .leading, spacing: 10) {
      HStack(alignment: .firstTextBaseline, spacing: 8) {
        Image(systemName: "hand.raised.fill").foregroundStyle(Ink.attention)
        Text("Approval needed").font(.headline)
        if let number = approval.number { Text("#\(Int(number))").font(.caption).foregroundStyle(Ink.support) }
        if approval.actionClass != nil { Badge(text: approval.classLabel, tone: .attention) }
        Spacer(minLength: 8)
        if let expires = approval.expiresAt {
          Text("Expires in " + ChatWords.timeLeft(expires)).font(.caption).foregroundStyle(Ink.support)
        }
      }
      Text(action).font(.system(size: 16, weight: .medium)).textSelection(.enabled)
        .fixedSize(horizontal: false, vertical: true)
      if let target { Text(target).font(.callout).foregroundStyle(Ink.support).textSelection(.enabled) }
      if approval.preview?["kind"] != "mcp-provider" || approval.sessionId != chatID {
        ApprovalFacts(approval: approval, model: model, chatID: chatID)
      }
      if let preview = approval.preview, preview["kind"] != "mcp-provider" { ApprovalPreview(preview: preview) }
      if !approval.taint.isEmpty {
        Label(approval.taintWarning, systemImage: "exclamationmark.triangle").font(.callout)
          .foregroundStyle(Ink.attention).fixedSize(horizontal: false, vertical: true)
      }
      if approval.actionClass == "memory_write" {
        Text(
          approval.destination?.hasPrefix("agent:") == true
            ? "This memory belongs to the requesting assistant." : "Profile memory is shared with every assistant."
        ).font(.callout).foregroundStyle(Ink.support)
      }
      if approval.actionClass == "configure" {
        let kind = approval.preview?["kind"].text
        Text(
          "Change it later in Settings → "
            + (kind == "trigger" ? "Triggers" : kind == "skill" ? "Capabilities" : "Triggers or Capabilities") + "."
        ).font(.callout).foregroundStyle(Ink.support)
      }
      if approval.actionClass == "irreversible" {
        Label("This can’t be undone.", systemImage: "exclamationmark.octagon").font(.callout.weight(.semibold))
          .foregroundStyle(Ink.error)
      }
      if mcp, approval.preview?["kind"] == "mcp-provider" {
        Text(approval.lengths.contains("session") ? "Review connector permissions in Settings → MCP." : "Only this exact call.")
          .font(.callout).foregroundStyle(Ink.support)
      }
      DisclosureGroup("Details", isExpanded: $details) {
        VStack(alignment: .leading, spacing: 8) {
          if let preview = approval.preview, preview["kind"] == "mcp-provider" { ApprovalPreview(preview: preview) }
          ChatPre(text: approval.argsPreview).accessibilityLabel("Exact arguments")
        }.padding(.top, 6)
      }.font(.callout)
      if !lengths.isEmpty {
        VStack(alignment: .leading, spacing: 6) {
          Picker("Allow", selection: $length) {
            ForEach(lengths, id: \.self) { l in
              Text(l == "session" ? sessionLabel : grantLabels[l] ?? l.displayName).tag(l)
            }
          }
          .pickerStyle(.radioGroup).disabled(busy)
          if length == "hours" {
            Stepper(value: $hours, in: 1...168) { Text("\(hours) \(hours == 1 ? "hour" : "hours")") }
              .fixedSize()
          }
          if length != "once" {
            Text(
              mcp
                ? "This tool can run with different arguments in this chat without asking again."
                : "Matching actions can run without asking while this grant is active."
            ).font(.callout).foregroundStyle(Ink.attention)
          }
          if length == "web_session" {
            Text("Search queries and page URLs may contain information from this chat.").font(.callout)
              .foregroundStyle(Ink.support)
          }
        }
      }
      InlineError(message: error)
      HStack {
        Spacer()
        Button("Deny") { Task { await decide(false) } }
          .disabled(busy).modifier(Shortcut(on: shortcuts, key: .delete))
          .help(shortcuts ? "Deny (⌥⌘Delete)" : "Deny")
        Button(approveLabel) {
          if length == "always" { confirmAlways = true } else { Task { await decide(true) } }
        }
        .buttonStyle(.borderedProminent).disabled(busy)
        .modifier(Shortcut(on: shortcuts, key: .return))
        .help(shortcuts ? "Approve (⌥⌘Return)" : "Approve")
      }
    }
    .padding(16)
    .background(Ink.card, in: RoundedRectangle(cornerRadius: 16))
    .overlay { RoundedRectangle(cornerRadius: 16).strokeBorder(Ink.attention.opacity(0.7), lineWidth: 1.2) }
    .accessibilityElement(children: .contain).accessibilityLabel("Approval needed: " + action)
    .onAppear { if !approval.lengths.contains(length) { length = approval.lengths.first ?? "once" } }
    .alert("Always allow this?", isPresented: $confirmAlways) {
      Button("Cancel", role: .cancel) {}
      Button("Always Allow") { Task { await decide(true) } }
    } message: {
      Text("Matching actions will run without asking until you revoke the grant in Settings → Permissions.")
    }
  }

  private var sessionLabel: String {
    if approval.connector == "mcp" { return "This tool for this chat" }
    if approval.lengths.contains("web_session") { return "This destination for this chat" }
    if approval.connector == "browser" && approval.operation == "type" { return "This site for this chat" }
    return grantLabels["session"]!
  }

  private var approveLabel: String {
    approval.connector == "mcp" ? (length == "session" ? "Allow for this chat" : "Allow once") : "Approve"
  }

  private func decide(_ approve: Bool) async {
    busy = true
    error = nil
    defer { busy = false }
    var body: Value = ["decision": approve ? "approve" : "deny"]
    if approve {
      body["length"] = .string(length)
      if length == "hours" { body["hours"] = .number(Double(hours)) }
    }
    do {
      let result = try await model.api.call("approvals/" + approval.id.segment + "/decide", method: "POST", body: body)
      if let decided = try? result["approval"].decoded(Approval.self) { done(decided) }
    } catch ClientError.expired {
      model.expired = true
    } catch {
      let text = error.localizedDescription
      self.error = text.lowercased().contains("not found") ? "This request no longer exists." : text
    }
  }

  private struct Shortcut: ViewModifier {
    let on: Bool
    let key: KeyEquivalent
    func body(content: Content) -> some View {
      if on { content.keyboardShortcut(key, modifiers: [.command, .option]) } else { content }
    }
  }
}

private struct DecidedApproval: View {
  let approval: Approval
  let model: Workspace
  let chatID: String?
  @State private var open = false

  var body: some View {
    let (action, target) = approval.description
    let failed = approval.execution == "failed"
    let attention = ["interrupted", "needs_approval"].contains(approval.execution ?? "")
    let symbol =
      failed || attention
      ? "exclamationmark.triangle"
      : ["approved": "checkmark.circle", "denied": "xmark.circle", "expired": "clock", "cancelled": "stop.circle"][
        approval.status] ?? "hand.raised"
    let tone = failed || approval.status == "denied" ? Ink.error : attention ? Ink.attention : Ink.support
    let outcome =
      approval.status == "cancelled" && approval.cancelReason == "script_ended"
      ? "The script that asked for this ended"
      : approval.executionLabel ?? (approval.resumesTool == true && approval.status == "approved" ? "Resuming" : nil)
    // Built in steps: one long `Text` + `String` chain can exceed the type checker's time limit on slower machines.
    let outcomeText: String = outcome.map { " · " + $0 } ?? ""
    let targetText: String = target.map { " · " + $0 } ?? ""
    let scriptText: String = approval.parentCallId != nil ? " · Asked by a script" : ""
    let detailText: String = " · " + action + targetText + scriptText
    let decision: Text = Text(approval.decisionLabel).fontWeight(.semibold)
    let outcomeLine: Text = Text(outcomeText).foregroundColor(failed || attention ? tone : Ink.support)
    let heading: Text = decision + outcomeLine + Text(detailText).foregroundColor(Ink.support)
    VStack(alignment: .leading, spacing: 8) {
      Button {
        withAnimation(.snappy(duration: 0.2)) { open.toggle() }
      } label: {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
          Image(systemName: symbol).foregroundStyle(tone)
          heading
            .multilineTextAlignment(.leading).frame(maxWidth: .infinity, alignment: .leading)
          Text(ChatWords.when(approval.decidedAt ?? approval.createdAt ?? 0)).font(.caption)
            .foregroundStyle(Ink.support)
          Image(systemName: "chevron.down").rotationEffect(.degrees(open ? 180 : 0)).font(.caption)
            .foregroundStyle(Ink.support)
        }.contentShape(Rectangle())
      }
      .buttonStyle(.plain).font(.callout)
      .accessibilityLabel(approval.decisionLabel + ": " + approval.summary)
      .accessibilityHint(open ? "Hides details" : "Shows details")
      if open {
        Divider()
        VStack(alignment: .leading, spacing: 8) {
          ApprovalFacts(approval: approval, model: model, chatID: chatID)
          if let preview = approval.preview { ApprovalPreview(preview: preview) }
          Text("Exact arguments").font(.caption).foregroundStyle(Ink.support)
          ChatPre(text: approval.argsPreview)
        }.padding(.leading, 24)
      }
    }
    .padding(.horizontal, 12).padding(.vertical, 9)
    .background(Ink.inset.opacity(0.6), in: RoundedRectangle(cornerRadius: 12))
    .overlay { RoundedRectangle(cornerRadius: 12).strokeBorder(Ink.divider) }
  }
}

/// What a "Set up" card is about to set up: a trigger, a skill, a plugin or an MCP provider.
struct ApprovalPreview: View {
  let preview: Value

  var body: some View {
    switch preview["kind"].text {
    case "trigger": trigger
    case "skill": SkillPreview(preview: preview)
    case "plugin":
      VStack(alignment: .leading, spacing: 8) {
        Grid(alignment: .leading, horizontalSpacing: 14, verticalSpacing: 4) {
          ChatFact(label: "Plugin", value: preview["name"].text)
          ChatFact(
            label: "Change",
            value: preview["op"] == "create" ? "Create" : "Update revision \(preview["fromRevision"].text)")
          let skills = preview["package"]["skills"].list.map { $0["name"].text }.joined(separator: ", ")
          ChatFact(label: "Skills", value: skills.isEmpty ? "None" : skills)
          ForEach(preview["package"]["mcp"].list.indices, id: \.self) { i in
            let c = preview["package"]["mcp"].list[i]
            ChatFact(
              label: c["name"].text,
              value: "\(c["url"].text) (\(c["auth"].text)); skills: "
                + (c["skills"].list.isEmpty ? "none" : c["skills"].list.map(\.text).joined(separator: ", ")))
          }
        }
        if !preview["diff"].text.isEmpty { ChatPre(text: preview["diff"].text) }
      }
    case "mcp-provider":
      Grid(alignment: .leading, horizontalSpacing: 14, verticalSpacing: 4) {
        ChatFact(label: "Provider", value: preview["connectorName"].text)
        ChatFact(label: "Provider URL", value: preview["url"].text)
        ChatFact(label: "Tool", value: preview["tool"].text)
        ChatFact(
          label: "Claimed effect",
          value: preview["claimedReadOnly"].flag
            ? "Read-only (provider claim; destructive hints take precedence)" : "Not declared read-only")
        if preview["actionClass"] != .null {
          ChatFact(label: "Effective effect", value: ChatWords.actionClass[preview["actionClass"].text] ?? "")
        }
        ChatFact(
          label: "MCP profile",
          value: [
            "read_only": "Read-only: other actions require approval",
            "read_write": "Read and write: sends and irreversible actions require approval", "yolo": "YOLO",
          ][preview["mcpProfile"].text] ?? "Always Ask")
      }
    default: EmptyView()
    }
  }

  @ViewBuilder private var trigger: some View {
    let before = preview["before"]
    let action = preview["action"]
    let notify = action["kind"] == "notify"
    let schedule = preview["startKind"] == "schedule"
    Grid(alignment: .leading, horizontalSpacing: 14, verticalSpacing: 5) {
      if preview["op"] == "delete" {
        ChatFact(label: "Trigger", value: preview["name"].text)
        ChatFact(label: "Starts", value: preview["startText"].text)
        ChatFact(label: "Agent", value: preview["agentName"].text)
      } else {
        Changed(label: "Name", value: preview["name"].text, before: before["name"])
        ChatFact(label: "Agent", value: preview["agentName"].text)
        Changed(label: "Starts", value: preview["startText"].text, before: before["startText"])
        ChatFact(
          label: "Next runs",
          value: preview["nextRuns"].list.isEmpty
            ? "None coming up"
            : preview["nextRuns"].list.map { run in
              run.numeric > 0
                ? Format.date(run.numeric).formatted(date: .abbreviated, time: .shortened) : run.text
            }.joined(separator: "\n"))
        Changed(label: "Does", value: Self.action(action), before: before == .null ? .null : .string(Self.action(before["action"])))
        if !notify {
          let landing = ["new": "A new chat each run", "ongoing": "One ongoing chat"]
          let report = ["never": "Never", "on_change": "Only when something changed", "always": "Every run"]
          Changed(
            label: "Runs in", value: landing[preview["landing"].text] ?? "",
            before: before == .null ? .null : .string(landing[before["landing"].text] ?? ""))
          Changed(
            label: "Reports", value: report[preview["report"].text] ?? "",
            before: before == .null ? .null : .string(report[before["report"].text] ?? ""))
          Changed(
            label: "Chat list", value: preview["hideInList"].flag ? "Hide in chat list" : "Show in chat list",
            before: before == .null ? .null : .string(before["hideInList"].flag ? "Hide in chat list" : "Show in chat list"))
        }
        if schedule {
          Changed(
            label: "Skipped if late by", value: preview["latenessMinutes"].text + " min",
            before: before == .null ? .null : .string(before["latenessMinutes"].text + " min"))
          let catchUp = ["once": "Run it once when back", "skip": "Skip it"]
          Changed(
            label: "If a run is missed", value: catchUp[preview["catchUp"].text] ?? "",
            before: before == .null ? .null : .string(catchUp[before["catchUp"].text] ?? ""))
        }
        if !notify && schedule {
          let overlap = ["skip": "Skip this run", "queue": "Run it after"]
          Changed(
            label: "If the last run is still going", value: overlap[preview["overlap"].text] ?? "",
            before: before == .null ? .null : .string(overlap[before["overlap"].text] ?? ""))
        }
        if !notify {
          let level = { (p: String) in p == "yolo" ? "YOLO: built-in actions run without asking" : ChatWords.profile(p) }
          Changed(
            label: "Permissions", value: level(preview["profile"].text),
            before: before == .null ? .null : .string(level(before["profile"].text)))
        }
        if !preview["allow"].list.isEmpty {
          ChatFact(
            label: "Allowed without asking",
            value: preview["allow"].list.map { a in
              a["label"].text.replacingOccurrences(of: #"\.$"#, with: "", options: .regularExpression)
                + (a["destination"].text.isEmpty ? "" : " · " + a["destination"].text) + " ("
                + (ChatWords.actionClass[a["actionClass"].text] ?? a["actionClass"].text) + ")"
            }.joined(separator: "\n"))
        }
        if !preview["skillNeeds"].list.isEmpty {
          ChatFact(
            label: "The skill needs",
            value: preview["skillNeeds"].list.map(\.text).joined(separator: ", ")
              + ". This grants nothing by itself; each action is still decided by the permission level.")
        }
      }
    }
  }

  static func action(_ a: Value) -> String {
    switch a["kind"].text {
    case "notify": "Post the message: " + a["message"].text
    case "prompt": "Run this prompt: " + a["prompt"].text
    default: "Run the skill “\(a["skill"].text)”" + (a["args"].text.isEmpty ? "" : " with: " + a["args"].text)
    }
  }

  private struct Changed: View {
    let label: String
    let value: String
    let before: Value
    var body: some View {
      GridRow(alignment: .firstTextBaseline) {
        Text(label).foregroundStyle(Ink.support)
        VStack(alignment: .leading, spacing: 2) {
          if before != .null && before.text != value {
            Text(before.text).strikethrough().foregroundStyle(Ink.support).accessibilityLabel("Was " + before.text)
          }
          Text(value).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
        }
      }.font(.callout)
    }
  }
}

private struct SkillPreview: View {
  let preview: Value
  @State private var diff = false
  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      Grid(alignment: .leading, horizontalSpacing: 14, verticalSpacing: 4) {
        ChatFact(label: "Name", value: preview["name"].text)
        ChatFact(label: "Description", value: preview["description"].text)
        ChatFact(
          label: "Saves as",
          value: preview["op"] == "update"
            ? "A new version (changes version \(preview["fromVersion"] == .null ? "?" : preview["fromVersion"].text))"
            : "A new skill")
        if !preview["files"].list.isEmpty {
          ChatFact(label: "Other files", value: preview["files"].list.map(\.text).joined(separator: ", "))
        }
      }
      HStack {
        Text(diff ? "Changes" : "SKILL.md").font(.caption).foregroundStyle(Ink.support)
        Spacer()
        if !preview["diff"].text.isEmpty {
          Button(diff ? "Show SKILL.md" : "Show diff") { diff.toggle() }.buttonStyle(.borderless).font(.caption)
        }
      }
      if diff {
        Scroller([.horizontal, .vertical]) {
          VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(preview["diff"].text.components(separatedBy: "\n").enumerated()), id: \.offset) { _, line in
              let meta = line.hasPrefix("+++") || line.hasPrefix("---") || line.hasPrefix("@@")
              Text(verbatim: line.isEmpty ? " " : line).font(.system(.caption, design: .monospaced))
                .foregroundStyle(meta ? Ink.support : Ink.primary)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                  !meta && line.hasPrefix("+")
                    ? Ink.accent.opacity(0.14) : !meta && line.hasPrefix("-") ? Ink.error.opacity(0.12) : .clear)
            }
          }.padding(10)
        }
        .frame(maxHeight: 240).background(Ink.inset, in: RoundedRectangle(cornerRadius: 10))
      } else {
        ChatPre(text: preview["skillMd"].text)
      }
    }
  }
}

// MARK: - Groups

/// Reads requested in one tool round, decided together.
struct ApprovalGroupCard: View {
  let id: String
  let approvals: [Approval]
  let model: Workspace
  var chatID: String?
  @State private var choices: [String: String] = [:]
  @State private var local: [Approval] = []
  @State private var busy = false
  @State private var error: String?

  var body: some View {
    let shown = approvals.map { a in a.pending ? local.first { $0.id == a.id } ?? a : a }
      .sorted { ($0.number ?? 0) < ($1.number ?? 0) }
    let pending = shown.filter(\.pending)
    let waiting = !pending.isEmpty
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 8) {
        if waiting { Image(systemName: "hand.raised.fill").foregroundStyle(Ink.attention) }
        Text(
          waiting
            ? "Review \(pending.count) connector \(pending.count == 1 ? "read" : "reads")" : "Connector read approvals"
        ).font(.headline)
      }
      if let owner = shown.first {
        let agent = model.agents.first { $0.id == owner.agentId }?.name
        HStack(spacing: 4) {
          if let agent { Text(agent) }
          if let session = owner.sessionId, session != chatID {
            if agent != nil { Text("·") }
            ChatLink(model: model, id: session, title: owner.sessionTitle ?? "")
          }
        }.font(.callout).foregroundStyle(Ink.support)
      }
      VStack(spacing: 0) {
        ForEach(shown) { approval in
          let (action, target) = approval.description
          VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline) {
              VStack(alignment: .leading, spacing: 2) {
                Text(action).fontWeight(.medium)
                if let target { Text(target).foregroundStyle(Ink.support) }
              }.font(.callout).frame(maxWidth: .infinity, alignment: .leading)
              if approval.pending {
                Picker("Decision", selection: binding(approval.id)) {
                  Text("Choose…").tag("")
                  Text("Allow once").tag("approve")
                  if approval.lengths.contains("session") { Text("Allow this tool for this chat").tag("session") }
                  Text("Deny").tag("deny")
                }
                .labelsHidden().fixedSize().disabled(busy)
                .accessibilityLabel("Decision for #\(Int(approval.number ?? 0)) \(action)")
              } else {
                Text(
                  (approval.grantLength == "session" ? "Approved for this chat" : approval.status.displayName)
                    + (approval.executionLabel.map { " · " + $0 } ?? "")
                )
                .font(.callout)
                .foregroundStyle(approval.execution != nil && approval.execution != "ran" ? Ink.error : Ink.support)
              }
            }
            DisclosureGroup("Arguments") { ChatPre(text: approval.argsPreview, maxHeight: 180).padding(.top, 4) }
              .font(.callout).foregroundStyle(Ink.support)
          }.padding(.vertical, 8)
          if approval.id != shown.last?.id { Divider() }
        }
      }
      InlineError(message: error)
      if waiting {
        HStack {
          Spacer()
          Button("Allow All Once") { Task { await submit(all: true, pending: pending) } }
            .disabled(busy || pending.contains { ["deny", "session"].contains(choices[$0.id] ?? "") })
          Button("Apply Decisions") { Task { await submit(all: false, pending: pending) } }
            .buttonStyle(.borderedProminent)
            .disabled(busy || pending.contains { (choices[$0.id] ?? "").isEmpty })
        }
      }
    }
    .padding(16)
    .background(waiting ? Ink.card : Ink.inset.opacity(0.6), in: RoundedRectangle(cornerRadius: 16))
    .overlay {
      RoundedRectangle(cornerRadius: 16).strokeBorder(waiting ? Ink.attention.opacity(0.7) : Ink.divider, lineWidth: 1.2)
    }
  }

  private func binding(_ id: String) -> Binding<String> {
    Binding(get: { choices[id] ?? "" }, set: { choices[id] = $0 })
  }

  private func submit(all: Bool, pending: [Approval]) async {
    let decisions: [Value] = pending.compactMap { a in
      let choice = all ? "approve" : choices[a.id] ?? ""
      if choice == "session" { return ["id": .string(a.id), "decision": "approve", "length": "session"] }
      return choice.isEmpty ? nil : ["id": .string(a.id), "decision": .string(choice)]
    }
    guard !busy, !decisions.isEmpty, decisions.count == pending.count else { return }
    busy = true
    error = nil
    defer { busy = false }
    do {
      let result = try await model.api.call(
        "approval-groups/" + id.segment + "/decide", method: "POST", body: ["decisions": .array(decisions)])
      local = (try? result["approvals"].decoded([Approval].self)) ?? []
    } catch ClientError.expired { model.expired = true } catch { self.error = error.localizedDescription }
  }
}

// MARK: - Takeover

/// The agent asked you to take over the browser (a sign-in, a code, a CAPTCHA), or you did.
struct TakeoverCard: View {
  let takeover: Value
  let model: Workspace
  let chatID: String?
  let takeOver: () -> Void
  let openBrowser: () -> Void
  @State private var local: Value?
  @State private var busy = false
  @State private var error: String?

  var body: some View {
    let shown = takeover["status"] == "pending" ? local ?? takeover : takeover
    let host = URL(string: shown["url"].text)?.host() ?? ""
    let elsewhere = !shown["sessionId"].text.isEmpty && shown["sessionId"].text != chatID
    switch shown["status"].text {
    case "pending", "active":
      let active = shown["status"] == "active"
      VStack(alignment: .leading, spacing: 10) {
        HStack(spacing: 8) {
          Image(systemName: "cursorarrow.rays").foregroundStyle(Ink.attention)
          Text(active ? "You’re in control" : "The assistant needs you in the browser").font(.headline)
          if active && !host.isEmpty { Text(host).font(.caption).foregroundStyle(Ink.support) }
        }
        if !active && !shown["reason"].text.isEmpty {
          Text(shown["reason"].text).font(.system(size: 16)).textSelection(.enabled)
        }
        if !active && !host.isEmpty {
          Grid(alignment: .leading, horizontalSpacing: 14) { ChatFact(label: "Page", value: host) }
        }
        InlineError(message: error)
        HStack {
          Spacer()
          if elsewhere {
            Button("Open Chat") { model.openChat(shown["sessionId"].text) }.buttonStyle(.borderedProminent)
          } else if active {
            Button("Open Browser", action: openBrowser).buttonStyle(.borderedProminent)
          } else {
            Button("Not Now") { Task { await notNow(shown) } }.disabled(busy)
            Button("Take Over", action: takeOver).buttonStyle(.borderedProminent).disabled(busy)
          }
        }
      }
      .padding(16)
      .background(Ink.card, in: RoundedRectangle(cornerRadius: 16))
      .overlay { RoundedRectangle(cornerRadius: 16).strokeBorder(Ink.attention.opacity(0.7), lineWidth: 1.2) }
    default:
      let done = shown["status"] == "done"
      let note = shown["note"].text.trimmingCharacters(in: .whitespacesAndNewlines)
      HStack(alignment: .firstTextBaseline, spacing: 8) {
        Image(systemName: done ? "checkmark.circle" : "stop.circle").foregroundStyle(Ink.support)
        (Text(done ? "You finished in the browser" : "Cancelled").fontWeight(.semibold)
          + Text(note.isEmpty ? "" : " — " + note).foregroundColor(Ink.support))
          .frame(maxWidth: .infinity, alignment: .leading)
        Text(ChatWords.when(shown["endedAt"].numeric > 0 ? shown["endedAt"].numeric : shown["createdAt"].numeric))
          .font(.caption).foregroundStyle(Ink.support)
      }
      .font(.callout).padding(.horizontal, 12).padding(.vertical, 9)
      .background(Ink.inset.opacity(0.6), in: RoundedRectangle(cornerRadius: 12))
      .overlay { RoundedRectangle(cornerRadius: 12).strokeBorder(Ink.divider) }
    }
  }

  private func notNow(_ shown: Value) async {
    busy = true
    error = nil
    defer { busy = false }
    do {
      let result = try await model.api.call(
        "takeovers/" + shown["id"].text.segment + "/end", method: "POST", body: ["action": "cancel"])
      local = result["takeover"]
    } catch ClientError.expired { model.expired = true } catch {
      let text = error.localizedDescription
      self.error = text.lowercased().contains("not open") ? "This request is already over." : text
    }
  }
}
