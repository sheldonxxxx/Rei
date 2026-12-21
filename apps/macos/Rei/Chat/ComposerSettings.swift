import SwiftUI

// The composer's model menu and context usage ring, as web's ComposerSettings and ContextUsage.

// MARK: - Model and thinking effort

/// The agent's model and thinking effort, changed in one click. A choice applies to every chat with the agent
/// from the next reply, as in its settings (PATCH /api/agents/:id).
struct ComposerModelMenu: View {
  let model: Workspace
  let room: ChatRoom
  @State private var saving = false

  private var agentID: String { room.agent.value["id"].text }
  private var agentName: String { room.agent.value["name"].text }
  private var current: String? { room.agent.model }
  private var homeCurrent: String? { room.agent.homeModel }

  private func label(_ id: String) -> String { room.modelLabels[id] ?? id }

  private var title: String {
    if let current { return label(current) }
    return room.defaultModel ?? "Model"
  }

  private var efforts: [String] {
    let id = current ?? ""
    let supported = room.thinkingLevels[id] == .null ? nil : room.thinkingLevels[id].list.map(\.text)
    let effort = room.agent.effort
    return AgentWords.efforts.filter { $0 == "off" || $0 == effort || supported?.contains($0) ?? true }
  }

  var body: some View {
    if !agentID.isEmpty {
      Menu {
        Section("Model for all chats with \(agentName)") {
          if room.modelIDs.isEmpty {
            Text("No models available. Add a provider in Settings › Providers.")
          } else {
            if let current, !room.modelIDs.contains(current) {
              pick("Current model unavailable", on: true) {}
            }
            ForEach(room.modelIDs, id: \.self) { id in
              pick(label(id), on: current == id) { save(["model": .string(id)]) }
            }
          }
        }
        if !room.modelIDs.isEmpty {
          Section("Home chat model") {
            pick("Same as agent model", on: homeCurrent == nil) { save(["homeModel": .null]) }
            if let homeCurrent, !room.modelIDs.contains(homeCurrent) {
              pick("Current model unavailable", on: true) {}
            }
            ForEach(room.modelIDs, id: \.self) { id in
              pick(label(id), on: homeCurrent == id) { save(["homeModel": .string(id)]) }
            }
          }
        }
        Section("Thinking effort") {
          ForEach(efforts, id: \.self) { effort in
            pick(AgentWords.effort(effort), on: room.agent.effort == effort) { save(["thinkingLevel": .string(effort)]) }
          }
        }
      } label: {
        Text(title) + Text("  " + AgentWords.effort(room.agent.effort)).foregroundStyle(Ink.support.opacity(0.7))
      }
      .menuStyle(.button).menuIndicator(.hidden).lineLimit(1)
      .frame(maxWidth: 280, alignment: .trailing).fixedSize()
      .disabled(saving)
      .help("Model and thinking effort for \(agentName). Applies from the next reply.")
      .accessibilityLabel("Model: \(title), thinking effort: \(AgentWords.effort(room.agent.effort))")
    }
  }

  /// A checkmarked menu item that only acts when it changes something.
  private func pick(_ text: String, on: Bool, _ action: @escaping () -> Void) -> some View {
    Toggle(text, isOn: Binding(get: { on }, set: { if $0 && !on { action() } }))
  }

  private func save(_ patch: [String: Value]) {
    let id = agentID
    Task {
      saving = true
      defer { saving = false }
      do {
        let result = try await model.api.call("agents/" + id.segment, method: "PATCH", body: .object(patch))
        let updated = result["agent"]
        guard updated != .null else { return }
        room.agent = ChatAgentInfo(value: updated)
        if let agent = try? updated.decoded(Agent.self), let index = model.agents.firstIndex(where: { $0.id == id }) {
          model.agents[index] = agent
        }
      } catch { model.report(error) }
    }
  }
}

// MARK: - Context usage

/// A ring showing how full the context is; its popover breaks the latest request down
/// (GET /api/sessions/:id/context), refreshed every few seconds while a reply runs.
struct ContextUsageButton: View {
  let model: Workspace
  let id: String
  let running: Bool
  /// Changes when a run starts or ends, so the figures catch up without polling an idle chat.
  var revision: String?
  @State private var usage: Value?
  @State private var failed = false
  @State private var showing = false
  @State private var open: Set<String> = []

  private var noCall: Bool { usage != nil && usage?["updatedAt"] == .null }
  private func figure(_ key: String) -> Double? {
    if noCall { return 0 }
    guard let value = usage?[key], value != .null else { return nil }
    return value.numeric
  }
  private var max: Double? { (usage?["maxTokens"].numeric ?? 0) > 0 ? usage?["maxTokens"].numeric : nil }
  private var used: Double? {
    guard let input = figure("inputTokens"), let output = figure("outputTokens") else { return nil }
    return input + output
  }
  private var fraction: Double? {
    if noCall { return 0 }
    guard let used, let max else { return nil }
    return used / max
  }
  private var summary: String {
    if noCall { return "0" }
    var text = "\(amount(used)) / \(amount(max))"
    if let fraction { text += " · \(Int((fraction * 100).rounded()))% used" }
    return text
  }
  private func amount(_ value: Double?) -> String { value.map(Format.compact) ?? "Unavailable" }

  var body: some View {
    let fraction = fraction ?? 0
    Button { showing.toggle() } label: {
      ZStack {
        Circle().stroke(Ink.support.opacity(0.28), lineWidth: 2.5)
        Circle().trim(from: 0, to: min(1, fraction)).stroke(
          fraction >= 0.9 ? Ink.error : fraction >= 0.75 ? Ink.attention : Ink.support,
          style: StrokeStyle(lineWidth: 2.5, lineCap: .round)
        ).rotationEffect(.degrees(-90))
      }
      .frame(width: 18, height: 18).padding(3).contentShape(Rectangle())
    }
    .help("Context usage: \(summary)")
    .accessibilityLabel("Context usage: \(summary)")
    .popover(isPresented: $showing, arrowEdge: .top) {
      Scroller { detail.padding(16) }.frame(width: 360).frame(maxHeight: 560).fixedSize(horizontal: false, vertical: true)
    }
    .task(id: "\(running)\(revision ?? "")") {
      repeat {
        do {
          usage = try await model.api.call("sessions/\(id.segment)/context")
          failed = false
        } catch {
          if Task.isCancelled { return }
          failed = true
        }
        if !running { return }
        try? await Task.sleep(for: .seconds(3))
      } while !Task.isCancelled
    }
  }

  @ViewBuilder private var detail: some View {
    let usage = usage ?? .null
    VStack(alignment: .leading, spacing: 12) {
      VStack(alignment: .leading, spacing: 3) {
        Text("Context usage").font(.headline)
        Text(usage["model"].text.isEmpty ? "No model call recorded" : usage["model"].text)
          .font(.caption).foregroundStyle(Ink.support).textSelection(.enabled)
      }
      if !noCall {
        VStack(alignment: .leading, spacing: 6) {
          Text(summary).font(.callout.weight(.medium)).monospacedDigit()
          if let fraction {
            Capsule().fill(Ink.support.opacity(0.18)).frame(height: 5).overlay(alignment: .leading) {
              GeometryReader { box in
                Capsule().fill(fraction >= 0.9 ? Ink.error : fraction >= 0.75 ? Ink.attention : Ink.accent)
                  .frame(width: box.size.width * min(1, fraction))
              }
            }
          }
        }
      }
      Grid(alignment: .leading, horizontalSpacing: 12, verticalSpacing: 5) {
        row("Input", figure("inputTokens"))
        row("Cached input (included above)", figure("cachedTokens"))
        row("Latest output", figure("outputTokens"))
        row("Remaining", used.flatMap { used in max.map { Swift.max(0, $0 - used) } })
        row("Max context", max)
      }
      .font(.callout)
      Divider()
      breakdown(usage["breakdown"])
      if failed {
        Text("Could not load context usage.").font(.caption).foregroundStyle(Ink.error)
      }
    }
  }

  @ViewBuilder private func breakdown(_ breakdown: Value) -> some View {
    let categories = breakdown["categories"].list
    let total = categories.reduce(0) { $0 + $1["estimatedTokens"].numeric }
    VStack(alignment: .leading, spacing: 10) {
      HStack {
        Text("Estimated input breakdown").font(.callout.weight(.medium))
        Spacer()
        if breakdown != .null {
          Text("~" + Format.compact(breakdown["estimatedTokens"].numeric)).font(.callout).monospacedDigit()
        }
      }
      if breakdown == .null {
        Text("Detailed request breakdown unavailable.").font(.caption).foregroundStyle(Ink.support)
      } else {
        if total > 0 {
          GeometryReader { box in
            HStack(spacing: 1.5) {
              ForEach(Array(categories.enumerated()), id: \.offset) { index, category in
                let tokens = category["estimatedTokens"].numeric
                if tokens > 0 {
                  Rectangle().fill(color(index))
                    .frame(width: Swift.max(2, (box.size.width - 1.5 * Double(categories.count)) * tokens / total))
                    .help("\(category["label"].text): ~\(Format.compact(tokens)) · \(percent(tokens, of: total))")
                }
              }
            }
          }
          .frame(height: 10).clipShape(Capsule())
          .accessibilityElement().accessibilityLabel("Estimated input distribution")
        }
        VStack(alignment: .leading, spacing: 2) {
          ForEach(Array(categories.enumerated()), id: \.offset) { index, category in
            categoryRow(category, color: color(index), total: total)
          }
        }
        Text("Estimates use the o200k_base tokenizer and exclude provider formatting, media and encrypted reasoning.")
          .font(.caption2).foregroundStyle(Ink.support).fixedSize(horizontal: false, vertical: true)
      }
    }
  }

  private func categoryRow(_ category: Value, color: Color, total: Double) -> some View {
    let key = category["id"].text
    let expanded = open.contains(key)
    let tokens = category["estimatedTokens"].numeric
    return VStack(alignment: .leading, spacing: 4) {
      Button {
        if expanded { open.remove(key) } else { open.insert(key) }
      } label: {
        HStack(spacing: 8) {
          Circle().fill(color).frame(width: 8, height: 8)
          Text(category["label"].text)
          Spacer(minLength: 8)
          if tokens > 0 {
            Text(percent(tokens, of: total)).foregroundStyle(Ink.support).monospacedDigit()
          }
          Text((tokens > 0 ? "~" : "") + Format.compact(tokens)).monospacedDigit().frame(minWidth: 44, alignment: .trailing)
          Image(systemName: "chevron.right").font(.caption2.weight(.semibold)).foregroundStyle(Ink.support)
            .rotationEffect(.degrees(expanded ? 90 : 0))
        }
        .font(.callout).padding(.horizontal, 8).padding(.vertical, 5).contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityHint(expanded ? "Hides the details" : "Shows the details")
      if expanded {
        let details = category["details"].list
        VStack(alignment: .leading, spacing: 4) {
          if details.isEmpty {
            Text("None in this request.").foregroundStyle(Ink.support)
          }
          ForEach(Array(details.enumerated()), id: \.offset) { _, detail in
            HStack(alignment: .firstTextBaseline, spacing: 12) {
              Text(detail["label"].text).foregroundStyle(Ink.support).fixedSize(horizontal: false, vertical: true)
              Spacer(minLength: 8)
              Text("~" + Format.compact(detail["estimatedTokens"].numeric)).monospacedDigit()
            }
          }
        }
        .font(.caption).padding(.leading, 24).padding(.trailing, 8).padding(.bottom, 6)
      }
    }
    .background(expanded ? Ink.inset : .clear, in: RoundedRectangle(cornerRadius: 8))
  }

  private func color(_ index: Int) -> Color { Ink.chart[index % Ink.chart.count] }

  private func percent(_ part: Double, of total: Double) -> String {
    total > 0 ? (part / total * 100).formatted(.number.precision(.fractionLength(1))) + "%" : ""
  }

  private func row(_ label: String, _ value: Double?) -> some View {
    GridRow {
      Text(label).foregroundStyle(Ink.support)
      Text(amount(value)).monospacedDigit().gridColumnAlignment(.trailing)
    }
  }
}
