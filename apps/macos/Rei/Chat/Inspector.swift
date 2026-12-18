import SwiftUI

/// The chat's Inspector: each run's steps and their full detail, the chat's surfaces, and what the chat is.
struct Inspector: View {
  let model: Workspace
  let id: String
  @State private var room: ChatRoom
  @State private var tab = "run"
  @State private var runID: String?
  @State private var stepID: String?
  @State private var surfaceID: String?
  @State private var compacting = false
  @State private var guidance = ""

  init(model: Workspace, id: String) {
    self.model = model
    self.id = id
    _room = State(initialValue: ChatRoom.open(id))
  }

  private var surfaces: [Value] {
    var byID: [String: Value] = [:]
    var order: [String] = []
    for message in model.messages {
      for part in message.parts ?? [] {
        guard let surface = part.surface else { continue }
        let key = surface["surfaceId"].text
        if byID[key] == nil { order.append(key) }
        byID[key] = surface
      }
    }
    return order.compactMap { byID[$0] }
  }

  var body: some View {
    let runs = room.allRuns
    let outcomes = ChatRules.outcomes(model.messages)
    let run = runs.first { $0.id == runID } ?? (runID == nil ? runs.first : nil)
    let step = run?.steps.first { $0.id == stepID }
    VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 8) {
        if (tab == "run" && step != nil) || (tab == "surfaces" && surfaceID != nil) {
          IconButton(tab == "run" ? "Back to steps" : "Back to surfaces", systemImage: "chevron.left") {
            if tab == "run" { stepID = nil } else { surfaceID = nil }
          }
        }
        Picker("Inspect", selection: $tab) {
          Text("Run").tag("run")
          if !surfaces.isEmpty { Text("Surfaces").tag("surfaces") }
          Text("Session").tag("session")
        }.pickerStyle(.segmented).labelsHidden()
      }
      .padding(12)
      Divider()
      Scroller {
        VStack(alignment: .leading, spacing: 12) {
          switch tab {
          case "surfaces": surfacesView
          case "session": sessionView(runs: runs)
          default:
            if let error = room.traceError { InlineError(message: error) }
            if !room.traceLoaded && room.traceError == nil {
              ProgressView().frame(maxWidth: .infinity)
            } else if runs.isEmpty {
              Text("No runs recorded yet.").foregroundStyle(Ink.support)
            }
            if let step {
              InspectorStepDetail(model: model, step: step, outcomes: outcomes) { next in
                if let owner = runs.first(where: { $0.steps.contains { $0.id == next } }) { runID = owner.id }
                stepID = next
              }
            } else if let run {
              runView(run, runs: runs, outcomes: outcomes)
            } else if runID != nil && room.traceLoaded {
              Text("This run isn’t in the loaded trace yet.").foregroundStyle(Ink.support)
            }
          }
        }
        .padding(14).frame(maxWidth: .infinity, alignment: .leading)
      }
    }
    .background(Ink.inset)
    .onChange(of: room.inspect?.nonce, initial: true) {
      guard let focus = room.inspect else { return }
      tab = "run"
      runID = focus.run
      stepID = focus.step
    }
  }

  // MARK: Run

  @ViewBuilder private func runView(_ run: ChatRun, runs: [ChatRun], outcomes: [String: String]) -> some View {
    Picker("Run", selection: Binding(get: { run.id }, set: { runID = $0; stepID = nil })) {
      ForEach(Array(runs.enumerated()), id: \.element.id) { index, item in
        Text((index == 0 ? "Latest · " : "") + Format.dateTime(item.startedAt) + " · " + item.statusLabel).tag(item.id)
      }
    }
    if room.traceNext != nil {
      Button(room.loadingOlder ? "Loading…" : "Load Older Runs") { Task { await room.loadOlderTrace(model.api) } }
        .buttonStyle(.link).disabled(room.loadingOlder)
    }
    let totals = run.totals
    Grid(alignment: .leading, horizontalSpacing: 12, verticalSpacing: 6) {
      ChatFact(label: "Status", value: run.statusLabel)
      ChatFact(label: "Duration", value: Format.duration(ms: totals["durationMs"].numeric))
      ChatFact(
        label: "Totals",
        value:
          "\(Int(totals["modelCalls"].numeric)) model \(totals["modelCalls"].numeric == 1 ? "call" : "calls") · \(Int(totals["toolCalls"].numeric)) tool \(totals["toolCalls"].numeric == 1 ? "call" : "calls") · \(Format.number(totals["tokens"].numeric)) tokens"
      )
      if run.value["run"]["error"] != .null {
        ChatFact(label: "Error", value: run.value["run"]["error"]["message"].text)
      }
    }
    .font(.callout).card(padding: 12)
    if !run.trigger.isEmpty {
      Button("Show the message that started it") { model.targetMessage = run.trigger }.buttonStyle(.link)
    }
    Text("Steps · \(run.steps.count)").font(.headline).padding(.top, 4)
    if run.steps.isEmpty {
      Text("No steps recorded for this run.").foregroundStyle(Ink.support)
    }
    VStack(spacing: 2) {
      ForEach(run.steps, id: \.id) { step in
        ChatStepRow(step: step, outcomes: outcomes, detail: true) { stepID = step.id }
      }
    }
  }

  // MARK: Surfaces

  @ViewBuilder private var surfacesView: some View {
    if let surfaceID, let surface = surfaces.first(where: { $0["surfaceId"].text == surfaceID }) {
      SurfaceCard(surface: surface, model: model)
      DisclosureGroup("Data") { ChatPre(text: surface["message"]["createSurface"]["dataModel"].pretty, maxHeight: 360) }
      DisclosureGroup("Components") {
        ChatPre(text: surface["message"]["createSurface"]["components"].pretty, maxHeight: 360)
      }
    } else {
      ForEach(surfaces, key: "surfaceId") { surface in
        ObjectRow(
          systemImage: "rectangle.3.group", title: surface["title"].text.isEmpty ? "Surface" : surface["title"].text,
          subtitle: "Revision \(Int(surface["revision"].numeric)) · \(surface["state"].text.displayName)"
        ) {
          Image(systemName: "chevron.right").foregroundStyle(Ink.support)
        }
        .contentShape(Rectangle())
        .onTapGesture { surfaceID = surface["surfaceId"].text }
        .accessibilityElement(children: .combine).accessibilityAddTraits(.isButton)
        .accessibilityAction { surfaceID = surface["surfaceId"].text }
      }
    }
  }

  // MARK: Session

  @ViewBuilder private func sessionView(runs: [ChatRun]) -> some View {
    if let view = model.conversation {
      let session = view.session
      let info = view.sessionInfo
      let title: (String) -> String = { id in model.chats.first { $0.id == id }?.name ?? "another chat" }
      Grid(alignment: .leading, horizontalSpacing: 12, verticalSpacing: 6) {
        ChatFact(label: "Session", value: session.id)
        ChatFact(label: "Agent", value: model.agents.first { $0.id == session.agentId }.map { "\($0.name) (\($0.id))" } ?? session.agentId)
        ChatFact(label: "Origin", value: session.origin.displayName)
        ChatFact(label: "Profile", value: (session.profile ?? "standard").displayName)
        ChatFact(label: "Taint", value: info["taint"].list.isEmpty ? "none" : info["taint"].list.map(\.text).joined(separator: ", "))
        ChatFact(label: "Depth", value: "\(Int(info["depth"].numeric))")
        if let created = session.createdAt { ChatFact(label: "Created", value: Format.dateTime(created)) }
        ChatFact(label: "Runs", value: "\(runs.count)\(room.traceNext != nil ? "+" : "")")
      }
      .font(.callout).card(padding: 12)
      SessionTokenUsage(model: model, id: id, runCount: runs.count)
      if let from = session.forkedFrom, from != .null {
        Button("Forked from \(title(from["sessionId"].text))") {
          model.openChat(from["sessionId"].text)
          if !from["onAnotherVersion"].flag { model.targetMessage = from["messageId"].text }
        }.buttonStyle(.link)
      }
      if let parent = session.parentSessionId {
        Button("Started by \(title(parent))") { model.openChat(parent) }.buttonStyle(.link)
      }
      let forks = model.chats.filter { $0.forkedFrom?["sessionId"].text == session.id }
      let spawned = model.chats.filter { $0.parentSessionId == session.id }
      if !forks.isEmpty || !spawned.isEmpty {
        Text("Related chats").font(.headline).padding(.top, 4)
        ForEach(forks) { chat in Button("Fork: " + chat.name) { model.openChat(chat.id) }.buttonStyle(.link) }
        ForEach(spawned) { chat in Button("Worker: " + chat.name) { model.openChat(chat.id) }.buttonStyle(.link) }
      }
      Divider().padding(.vertical, 4)
      Text("Compact").font(.headline)
      Text("Summarize older messages so future replies have more room. The transcript stays as it is.")
        .font(.callout).foregroundStyle(Ink.support)
      TextField("Optional guidance", text: $guidance, axis: .vertical).textFieldStyle(.roundedBorder).lineLimit(1...4)
      Button(compacting ? "Compacting…" : "Compact Chat") {
        compacting = true
        var body: Value = ["requestId": .string(UUID().uuidString)]
        if !guidance.isEmpty { body["instructions"] = .string(guidance) }
        Task {
          if await model.perform("sessions/\(id.segment)/compact", body: body) != nil { guidance = "" }
          compacting = false
        }
      }
      .disabled(compacting || view.busy)
    }
  }
}

// MARK: - Token usage

/// What the chat used in tokens, from the model calls Rei recorded for it: the totals, then by purpose and by model.
/// It loads when the Session tab opens and again whenever the chat gains a run.
private struct SessionTokenUsage: View {
  let model: Workspace
  let id: String
  let runCount: Int
  @State private var usage: Value?
  @State private var failed = false

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      Text("Token usage").font(.headline).padding(.top, 4)
      if failed {
        Text("Could not load token usage.").font(.callout).foregroundStyle(Ink.support)
      } else if let usage {
        content(usage)
      } else {
        ProgressView().frame(maxWidth: .infinity)
      }
    }
    .task(id: "\(id)|\(runCount)") { await load() }
  }

  @ViewBuilder private func content(_ usage: Value) -> some View {
    let summary = usage["summary"]
    let tokens = summary["tokens"]
    if summary["modelCalls"].numeric == 0 {
      Text("No model calls recorded for this chat yet.").font(.callout).foregroundStyle(Ink.support)
    } else {
      Grid(alignment: .leading, horizontalSpacing: 12, verticalSpacing: 6) {
        ChatFact(label: "Input", value: UsageText.tokens(tokens["inputTotal"]))
        ChatFact(label: "Cached input", value: UsageText.tokens(tokens["inputCached"]))
        ChatFact(label: "Uncached input", value: UsageText.tokens(tokens["inputUncached"]))
        ChatFact(label: "Output", value: UsageText.tokens(tokens["outputTotal"]))
        ChatFact(label: "Total processed", value: UsageText.tokens(tokens["totalProcessed"]))
        ChatFact(label: "Cache hit", value: UsageText.cacheHit(summary["cacheHitPercent"]))
        ChatFact(label: "Model calls", value: UsageText.count(summary["modelCalls"]))
      }
      .font(.callout).card(padding: 12)
      if summary["callsUnreported"].numeric > 0 {
        Text(
          "\(UsageText.count(summary["callsUnreported"])) calls without a reliable token report; totals count only the reliable ones."
        ).font(.caption).foregroundStyle(Ink.support)
      }
      let purposes = usage["byPurpose"].list
      if purposes.count > 1 {
        Text("By purpose").font(.subheadline.weight(.semibold)).padding(.top, 2)
        ForEach(purposes.indices, id: \.self) { index in
          line(UsageText.purposes[purposes[index]["purpose"].text] ?? purposes[index]["purpose"].text.displayName, purposes[index]["usage"])
        }
      }
      Text("By model").font(.subheadline.weight(.semibold)).padding(.top, 2)
      let models = usage["byModel"].list
      ForEach(models.indices, id: \.self) { index in
        line("\(models[index]["providerName"].text) / \(models[index]["model"].text)", models[index]["usage"])
      }
      Text("Counted from this chat’s recorded model calls, so it stops growing if the chat is deleted.")
        .font(.caption).foregroundStyle(Ink.support)
    }
  }

  private func line(_ label: String, _ usage: Value) -> some View {
    let tokens = usage["tokens"]
    let calls = Int(usage["modelCalls"].numeric)
    return VStack(alignment: .leading, spacing: 2) {
      Text(label).font(.callout).textSelection(.enabled)
      Text(
        "\(UsageText.tokens(tokens["inputTotal"])) in · \(UsageText.tokens(tokens["inputCached"])) cached · \(UsageText.tokens(tokens["outputTotal"])) out · \(calls) \(calls == 1 ? "call" : "calls")"
      ).font(.caption.monospacedDigit()).foregroundStyle(Ink.support)
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .accessibilityElement(children: .combine)
  }

  private func load() async {
    failed = false
    do {
      usage = try await model.api.call("sessions/\(id.segment)/usage")
    } catch {
      if !Task.isCancelled { failed = true }
    }
  }
}

// MARK: - Step detail

private struct InspectorStepDetail: View {
  let model: Workspace
  let step: ChatStep
  let outcomes: [String: String]
  let openStep: (String) -> Void
  @State private var detail: Value?
  @State private var error: String?
  @State private var tab = "context"

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      Text(step.label).font(.headline).textSelection(.enabled)
      InlineError(message: error)
      if detail == nil && error == nil { ProgressView().frame(maxWidth: .infinity) }
      if step.type == "llm.call" {
        if detail?["llm"]["error"] != nil, let message = detail?["llm"]["error"]["message"].text, !message.isEmpty {
          Label(message, systemImage: "exclamationmark.triangle").foregroundStyle(Ink.error)
        }
        Picker("Model call", selection: $tab) {
          Text("Context").tag("context")
          Text("Response").tag("response")
          Text("Raw").tag("raw")
          Text("Stats").tag("stats")
        }.pickerStyle(.segmented).labelsHidden()
        if detail?["truncated"].flag == true {
          Text("Some long text was cut to 200,000 characters.").font(.caption).foregroundStyle(Ink.support)
        }
        switch tab {
        case "stats": stats
        case "raw": if let llm = detail?["llm"] { ChatPre(text: llm.pretty, maxHeight: 600) }
        case "response": if let llm = detail?["llm"] { InspectorResponse(response: llm["response"]) }
        default: if let llm = detail?["llm"] { InspectorRequest(request: llm["request"]) }
        }
      } else {
        toolDetail
      }
    }
    .task(id: step.id + step.status) {
      do {
        detail = try await model.api.call("steps/\(step.id.segment)")
        error = nil
      } catch { if !Task.isCancelled { self.error = error.localizedDescription } }
    }
  }

  private var stats: some View {
    let v = step.value
    let t = v["tokens"]
    let n: (Value) -> String = { $0 == .null ? "–" : Format.number($0.numeric) }
    return Grid(alignment: .leading, horizontalSpacing: 12, verticalSpacing: 6) {
      ChatFact(label: "Model", value: v["model"].text.isEmpty ? "–" : v["model"].text)
      ChatFact(label: "Provider", value: v["providerName"].text.isEmpty ? "–" : v["providerName"].text)
      ChatFact(label: "Status", value: step.statusWord(outcomes, waiting: false, parked: []))
      ChatFact(label: "Started", value: Format.dateTime(v["startedAt"].numeric))
      ChatFact(label: "Input tokens", value: n(t["input"]))
      ChatFact(label: "Output tokens", value: n(t["output"]))
      ChatFact(label: "Cached tokens", value: n(t["cached"]))
      ChatFact(label: "Reasoning tokens", value: n(t["reasoning"]))
      ChatFact(label: "Total tokens", value: n(t["total"]))
      ChatFact(label: "First byte", value: v["firstByteMs"] == .null ? "–" : Format.duration(ms: v["firstByteMs"].numeric))
      ChatFact(label: "Latency", value: step.latency.map { Format.duration(ms: $0) } ?? "–")
      if let bytes = detail?["payloadBytes"], bytes != .null {
        ChatFact(label: "Recorded size", value: Format.bytes(bytes.numeric) + (detail?["truncated"].flag == true ? " (cut)" : ""))
      }
    }.font(.callout).card(padding: 12)
  }

  @ViewBuilder private var toolDetail: some View {
    let v = step.value
    Grid(alignment: .leading, horizontalSpacing: 12, verticalSpacing: 6) {
      if !step.tool.isEmpty { ChatFact(label: "Tool", value: step.tool) }
      if !v["actionClass"].text.isEmpty { ChatFact(label: "Class", value: v["actionClass"].text.displayName) }
      if !step.decision.isEmpty { ChatFact(label: "Decision", value: step.decision.displayName) }
      ChatFact(label: "Status", value: step.statusWord(outcomes, waiting: false, parked: []))
      if !v["summary"].text.isEmpty { ChatFact(label: "Summary", value: v["summary"].text) }
      ChatFact(label: "Started", value: Format.dateTime(v["startedAt"].numeric))
      ChatFact(label: "Time", value: step.latency.map { Format.duration(ms: $0) } ?? "–")
      if step.sideEffect { ChatFact(label: "Effect", value: "Acted outside the box") }
    }.font(.callout).card(padding: 12)
    if !step.approvalID.isEmpty, let message = model.messages.first(where: { $0.approval?.id == step.approvalID }) {
      Button("Show the approval in the chat") { model.targetMessage = message.id }.buttonStyle(.link)
    }
    if let tool = detail?["tool"], tool != .null {
      if tool["isError"].flag {
        Label("The tool reported an error.", systemImage: "exclamationmark.triangle").foregroundStyle(Ink.error)
      }
      if tool["input"] != .null {
        Text("Input").font(.headline)
        ChatPre(text: tool["input"].pretty, maxHeight: 320)
      }
      let calls = tool["script"]["calls"].list
      if !calls.isEmpty {
        Text("Calls · \(calls.count)").font(.headline)
        ForEach(Array(calls.enumerated()), id: \.offset) { _, call in
          Button {
            if !call["stepId"].text.isEmpty { openStep(call["stepId"].text) }
          } label: {
            HStack {
              Text(call["tool"].text.isEmpty ? call["name"].text : call["tool"].text).font(.system(.callout, design: .monospaced))
              Spacer()
              Text(call["status"].text.displayName).font(.caption).foregroundStyle(Ink.support)
            }
          }.buttonStyle(.plain).disabled(call["stepId"].text.isEmpty)
        }
      }
      Text("Output").font(.headline)
      let output = tool["output"].list
      if output.isEmpty { Text("No output.").foregroundStyle(Ink.support) }
      ForEach(Array(output.enumerated()), id: \.offset) { _, item in
        if item["type"] == "image" {
          InspectorStepImage(model: model, step: step.id, index: Int(item["index"].numeric))
        } else {
          ChatPre(text: item["text"].text.isEmpty ? item.pretty : item["text"].text, maxHeight: 420)
        }
      }
    } else if let detail, detail != .null, step.type != "tool.call" {
      ChatPre(text: detail.pretty, maxHeight: 600)
    }
  }
}

private struct InspectorStepImage: View {
  let model: Workspace
  let step: String
  let index: Int
  @State private var image: NSImage?
  var body: some View {
    Group {
      if let image {
        Image(nsImage: image).resizable().scaledToFit().frame(maxHeight: 320)
          .clipShape(RoundedRectangle(cornerRadius: 8))
      } else {
        ProgressView().frame(maxWidth: .infinity, minHeight: 80)
      }
    }
    .task {
      if let data = try? await model.api.bytes("steps/\(step.segment)/images/\(index)").data {
        image = NSImage(data: data)
      }
    }
  }
}

// MARK: - Model request and response, read for people

/// One message in a model request or response.
private struct TraceMessage {
  var role: String
  var text: String
  var calls: [String]
  var other: Int
  var reasoning = ""
  var update = false
}

private enum TraceText {
  static func content(_ c: Value) -> (text: String, other: Int, calls: [String], reasoning: String) {
    if case .string(let s) = c { return (s, 0, [], "") }
    var text: [String] = []
    var calls: [String] = []
    var reasoning: [String] = []
    var other = 0
    for p in c.list {
      if p["type"] == "thinking", case .string(let t) = p["thinking"] {
        reasoning.append(t)
      } else if case .string(let t) = p["text"] {
        text.append(t)
      } else if case .string(let t) = p["content"] {
        text.append(t)
      } else if ["tool_use", "toolCall", "function_call"].contains(p["type"].text), !p["name"].text.isEmpty {
        let args = p["input"] != .null ? p["input"] : p["arguments"]
        calls.append("\(p["name"].text)(\(args == .null ? "{}" : args.compact))")
      } else if p["type"] == "tool_result", p["content"].isArray {
        text.append(content(p["content"]).text)
      } else {
        other += 1
      }
    }
    return (text.joined(separator: "\n"), other, calls, reasoning.joined(separator: "\n"))
  }

  static func message(_ m: Value) -> TraceMessage? {
    guard !m.fields.isEmpty else { return nil }
    if m["type"] == "reasoning" {
      let summary = m["summary"].list.map(\.text).filter { !$0.isEmpty }
      let readable = (summary + [content(m["content"]).text]).filter { !$0.isEmpty }.joined(separator: "\n")
      return TraceMessage(
        role: "reasoning",
        text: readable.isEmpty && m["encrypted_content"] != .null ? "Encrypted reasoning (not readable here)." : readable,
        calls: [], other: 0)
    }
    let role = !m["role"].text.isEmpty ? m["role"].text : !m["type"].text.isEmpty ? m["type"].text : "message"
    let body = m["content"] != .null ? m["content"] : m["output"] != .null ? m["output"] : m["text"]
    let c = content(body)
    var calls = c.calls
    for t in m["tool_calls"].list where !t["function"]["name"].text.isEmpty {
      let args = t["function"]["arguments"]
      calls.append("\(t["function"]["name"].text)(\(args.isString ? args.text : args.compact))")
    }
    if m["type"] == "function_call", !m["name"].text.isEmpty {
      calls.append("\(m["name"].text)(\(m["arguments"].isString ? m["arguments"].text : m["arguments"].compact))")
    }
    if m["type"] == "function_call_output", case .string(let out) = m["output"] {
      return TraceMessage(role: "tool", text: out, calls: calls, other: c.other)
    }
    return TraceMessage(role: role, text: c.text, calls: calls, other: c.other, reasoning: c.reasoning)
  }
}

private struct InspectorRequest: View {
  let request: Value

  var body: some View {
    let view = describe()
    VStack(alignment: .leading, spacing: 10) {
      if view.system == nil && view.messages.isEmpty && view.tools.isEmpty {
        Text("This request has a shape the Inspector can’t lay out. The Raw tab shows it as recorded.")
          .foregroundStyle(Ink.support)
      }
      if let system = view.system {
        Text("System prompt").font(.headline)
        InspectorItem(title: "System prompt", role: nil) { ChatPre(text: system, maxHeight: 420) }
      }
      if !view.messages.isEmpty {
        Text("Messages · \(view.messages.count)").font(.headline)
        ForEach(Array(view.messages.enumerated()), id: \.offset) { _, m in
          InspectorItem(
            title: (m.text.isEmpty ? m.calls.first ?? "" : m.text).replacingOccurrences(of: "\n", with: " "),
            role: m.update ? "prompt update" : m.role
          ) {
            if !m.reasoning.isEmpty {
              Text("Reasoning").font(.caption).foregroundStyle(Ink.support)
              ChatPre(text: m.reasoning)
            }
            if !m.text.isEmpty { ChatPre(text: m.text, maxHeight: 360) }
            ForEach(m.calls, id: \.self) { ChatPre(text: "→ " + $0) }
            if m.other > 0 {
              Text("\(m.other) attachment\(m.other == 1 ? "" : "s") not shown here (see Raw).")
                .font(.caption).foregroundStyle(Ink.support)
            }
          }
        }
      }
      if !view.tools.isEmpty {
        Text("Tools · \(view.tools.count)").font(.headline)
        ForEach(view.tools, id: \.name) { tool in
          InspectorItem(title: tool.name, role: nil, mono: true) {
            if !tool.description.isEmpty { Text(tool.description).font(.callout).textSelection(.enabled) }
            if tool.schema != .null { ChatPre(text: tool.schema.pretty) }
          }
        }
      }
    }
  }

  private func describe() -> (system: String?, messages: [TraceMessage], tools: [(name: String, description: String, schema: Value)]) {
    var system: String?
    if case .string(let s) = request["system"] {
      system = s
    } else if request["system"].isArray {
      system = TraceText.content(request["system"]).text
    } else if case .string(let s) = request["instructions"] {
      system = s
    }
    var list = request["messages"].isArray ? request["messages"].list : request["input"].list
    if case .string(let s) = request["input"] { list = [["role": "user", "content": .string(s)]] }
    var messages: [TraceMessage] = []
    for item in list {
      guard var m = TraceText.message(item) else { continue }
      let isSystem = m.role == "system" || m.role == "developer"
      if isSystem && messages.isEmpty {
        system = system.map { $0 + "\n\n" + m.text } ?? m.text
      } else {
        if isSystem {
          m.role = "system"
          m.update = true
        }
        messages.append(m)
      }
    }
    let tools = request["tools"].list.compactMap { t -> (name: String, description: String, schema: Value)? in
      let f = t["function"].fields.isEmpty ? t : t["function"]
      guard case .string(let name) = f["name"] else { return nil }
      let schema = f["parameters"] != .null ? f["parameters"] : f["input_schema"] != .null ? f["input_schema"] : f["schema"]
      return (name, f["description"].text, schema)
    }
    return (system, messages, tools)
  }
}

private struct InspectorResponse: View {
  let response: Value

  var body: some View {
    let (text, reasoning, calls) = describe()
    VStack(alignment: .leading, spacing: 10) {
      if text.isEmpty && reasoning.isEmpty && calls.isEmpty {
        Text("No readable answer was recorded. The Raw tab shows what was.").foregroundStyle(Ink.support)
      }
      if !reasoning.isEmpty {
        Text("Reasoning").font(.headline)
        ChatPre(text: reasoning, maxHeight: 360)
      }
      if !text.isEmpty { ChatPre(text: text, maxHeight: 480) }
      if !calls.isEmpty {
        Text("Tool calls").font(.headline)
        ForEach(calls, id: \.self) { ChatPre(text: $0) }
      }
    }
  }

  private func describe() -> (String, String, [String]) {
    if case .string(let s) = response { return (s, "", []) }
    var texts: [String] = []
    var reasoning: [String] = []
    var calls: [String] = []
    func take(_ m: Value) {
      guard let cm = TraceText.message(m) else { return }
      if cm.role == "reasoning" {
        if !cm.text.isEmpty { reasoning.append(cm.text) }
        return
      }
      if !cm.text.isEmpty { texts.append(cm.text) }
      if !cm.reasoning.isEmpty { reasoning.append(cm.reasoning) }
      calls += cm.calls
    }
    for c in response["choices"].list { take(c["message"]) }
    if response["content"].isArray { take(["role": "assistant", "content": response["content"]]) }
    for o in response["output"].list { take(o) }
    if case .string(let t) = response["output_text"], texts.isEmpty { texts.append(t) }
    if !response["message"].fields.isEmpty { take(response["message"]) }
    if case .string(let t) = response["text"], texts.isEmpty { texts.append(t) }
    return (texts.joined(separator: "\n\n"), reasoning.joined(separator: "\n\n"), calls)
  }
}

private struct InspectorItem<Content: View>: View {
  let title: String
  let role: String?
  var mono = false
  @ViewBuilder let content: Content
  @State private var open = false

  var body: some View {
    DisclosureGroup(isExpanded: $open) {
      VStack(alignment: .leading, spacing: 6) { content }.padding(.top, 4)
    } label: {
      HStack(spacing: 8) {
        if let role {
          Text(role.uppercased()).font(.system(size: 10, weight: .semibold)).padding(.horizontal, 6).padding(.vertical, 2)
            .background(Ink.inset, in: Capsule())
        }
        Text(title.prefix(90)).font(mono ? .system(.callout, design: .monospaced) : .callout)
          .foregroundStyle(role == nil ? Ink.primary : Ink.support).lineLimit(1)
      }
    }
    .padding(.horizontal, 10).padding(.vertical, 6)
    .background(Ink.card, in: RoundedRectangle(cornerRadius: 12))
    .overlay { RoundedRectangle(cornerRadius: 12).strokeBorder(Ink.divider) }
  }
}
