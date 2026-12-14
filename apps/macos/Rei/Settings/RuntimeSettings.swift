import SwiftUI

/// Settings > Runtime: context and summaries, run limits and timeouts, and tool behavior. One draft across its tabs,
/// saved together, as in web.
struct RuntimeSettings: View {
  let model: Workspace
  @State private var tab = "context"
  @State private var loaded: RuntimeLoaded?
  @State private var draft: [String: String] = [:]
  @State private var flags: [String: Bool] = [:]
  @State private var delegationModel = ""
  @State private var baseline: RuntimeDraft?
  @State private var phase: SaveStatus.Phase = .idle
  @State private var loadError: String?
  @State private var resetting = false

  private var current: RuntimeDraft { RuntimeDraft(draft: draft, flags: flags, delegationModel: delegationModel) }
  private var dirty: Bool { baseline != nil && baseline != current }

  var body: some View {
    VStack(spacing: 0) {
      if let loaded {
        PaneTabs(tabs: [("context", "Context"), ("runs", "Runs"), ("tools", "Tools")], selection: $tab) { which in
          Form {
            ForEach(RuntimeSection.all(loaded).filter { $0.tab == which }, id: \.title) { section in
              Section {
                ForEach(section.switches, id: \.flag) { item in
                  Toggle(item.label, isOn: Binding(get: { flags[item.flag] ?? false }, set: { flags[item.flag] = $0 }))
                }
                ForEach(section.fields, id: \.key) { field in
                  RuntimeNumberRow(field: field, text: Binding(get: { draft[field.key] ?? "" }, set: { draft[field.key] = $0 }))
                }
              } header: {
                Text(section.title)
              } footer: {
                Text(section.blurb).foregroundStyle(Ink.support)
              }
            }
            if which == "runs" { delegation(loaded) }
          }
          .formStyle(.grouped).scrollContentBackground(.hidden)
        }
        Divider()
        HStack {
          Button("Reset to Defaults…") { resetting = true }
          SaveStatus(phase: phase)
          Spacer()
          if dirty { Text("Unsaved changes").font(.callout).foregroundStyle(Ink.support) }
          Button("Revert") { if let baseline { apply(baseline) } }.disabled(!dirty)
          Button("Save") { Task { await save(loaded) } }.buttonStyle(.borderedProminent)
            .keyboardShortcut("s").disabled(!dirty || phase == .saving)
        }
        .padding(.horizontal, 20).padding(.vertical, 12)
      } else if let loadError {
        FailureState(message: loadError) { Task { await load() } }
      } else {
        ProgressView("Loading runtime settings…").frame(maxWidth: .infinity, maxHeight: .infinity)
      }
    }
    .background(Ink.canvas)
    .task { await load() }
    .alert("Reset runtime settings?", isPresented: $resetting) {
      Button("Cancel", role: .cancel) {}
      Button("Reset", role: .destructive) { Task { await reset() } }
    } message: {
      Text("Context, run limits, timeouts and tool settings go back to their defaults.")
    }
  }

  @ViewBuilder private func delegation(_ loaded: RuntimeLoaded) -> some View {
    let choices = loaded.providers.filter { $0["kind"] == "decision" && $0["connected"].flag }.flatMap { connection in
      connection["models"].list.map { (value: connection["id"].text + "/" + $0.text, label: connection["name"].text + " · " + $0.text) }
    }
    Section {
      Toggle(
        "Suggest delegation before Home replies",
        isOn: Binding(get: { flags["delegationRouting"] ?? false }, set: { flags["delegationRouting"] = $0 }))
      Picker("Decision model", selection: $delegationModel) {
        Text(choices.isEmpty ? "No decision providers connected" : "Auto (first connected decision model)").tag("")
        if !delegationModel.isEmpty && !choices.contains(where: { $0.value == delegationModel }) {
          Text("Current model unavailable (\(delegationModel))").tag(delegationModel)
        }
        ForEach(choices, id: \.value) { Text($0.label).tag($0.value) }
      }
    } header: {
      Text("Delegation routing")
    } footer: {
      Text(
        "Uses a connected decision model in Home chat to add an advisory suggestion before your message. Decision models are set up under Providers."
      ).foregroundStyle(Ink.support)
    }
  }

  // MARK: Loading and saving

  private func load() async {
    do {
      async let context = model.api.call("settings/context")
      async let behavior = model.api.call("settings/behavior")
      async let models = model.api.call("settings/models")
      let providers = (try? await model.api.call("providers"))?["connections"].list ?? []
      take(RuntimeLoaded(context: try await context, behavior: try await behavior, standard: try await models["standard"], providers: providers))
      loadError = nil
    } catch {
      if !Task.isCancelled { loadError = error.localizedDescription }
    }
  }

  private func take(_ next: RuntimeLoaded) {
    loaded = next
    let c = next.context
    let s = next.behavior["settings"]
    var d: [String: String] = [
      "compaction.reserveTokens": c["compaction"]["reserveTokens"].text,
      "compaction.keepRecentTokens": c["compaction"]["keepRecentTokens"].text,
      "compaction.backgroundTokens": c["compaction"]["backgroundTokens"].text,
      "home.idleGapMinutes": c["home"]["idleGapMinutes"].text,
      "home.maxTokens": c["home"]["maxTokens"].text,
      "runLimits.maxModelCalls": s["runLimits"]["maxModelCalls"].text,
      "runLimits.maxRunMinutes": s["runLimits"]["maxRunMinutes"].text,
      "retry.maxRetries": s["retry"]["maxRetries"].text,
      "retry.baseDelaySeconds": s["retry"]["baseDelaySeconds"].text,
      "memory.historyHits": s["memory"]["historyHits"].text,
      "generation.maxOutputTokens": s["generation"]["maxOutputTokens"] == .null ? "" : s["generation"]["maxOutputTokens"].text,
      "discovery.maxConnectorTools": s["discovery"]["maxConnectorTools"].text,
      "discovery.maxSkills": s["discovery"]["maxSkills"].text,
    ]
    for field in RuntimeSection.timeouts {
      d["timeout." + field.0] = String(Int((next.standard[field.0].numeric / 1000).rounded()))
    }
    let f: [String: Bool] = [
      "compactionEnabled": c["compaction"]["enabled"].flag,
      "injectProfile": s["memory"]["injectProfile"].flag,
      "injectRecent": s["memory"]["injectRecent"].flag,
      "nativeSearch": s["search"]["useOpenAiNativeSearch"].flag,
      "codeMode": s["codeMode"]["enabled"].flag,
      "delegationRouting": s["delegationRouting"]["enabled"].flag,
      "steer": (s["chat"]["whenBusy"].text.isEmpty ? "steer" : s["chat"]["whenBusy"].text) == "steer",
    ]
    let saved = RuntimeDraft(draft: d, flags: f, delegationModel: s["delegationRouting"]["model"].text)
    baseline = saved
    apply(saved)
  }

  private func apply(_ value: RuntimeDraft) {
    draft = value.draft
    flags = value.flags
    delegationModel = value.delegationModel
  }

  private func save(_ loaded: RuntimeLoaded) async {
    var values: [String: Value] = [:]
    for section in RuntimeSection.all(loaded) {
      for field in section.fields {
        let text = (draft[field.key] ?? "").trimmingCharacters(in: .whitespaces)
        if text.isEmpty && field.allowEmpty {
          values[field.key] = .null
          continue
        }
        // A field that allows -1 means "no limit" by it; 0 is still out of range.
        guard let n = Int(text), n >= field.min, field.max.map({ n <= $0 }) ?? true, field.min >= 0 || n != 0 else {
          tab = section.tab
          let message: String
          if field.min < 0, let max = field.max {
            message =
              "“\(field.label)” must be -1 for no limit, or a whole number from 1 to \(Format.number(Double(max)))."
          } else if let max = field.max {
            message = "“\(field.label)” must be a whole number from \(field.min) to \(Format.number(Double(max)))."
          } else {
            message = "“\(field.label)” must be a whole number, \(field.min) or more."
          }
          phase = .failed(message)
          return
        }
        values[field.key] = .number(Double(n))
      }
    }
    func group(_ name: String) -> Value {
      var out: [String: Value] = [:]
      for (key, value) in values where key.hasPrefix(name + ".") { out[String(key.dropFirst(name.count + 1))] = value }
      return .object(out)
    }
    var compaction = group("compaction")
    compaction["enabled"] = .bool(flags["compactionEnabled"] ?? true)
    var memory = group("memory")
    memory["injectProfile"] = .bool(flags["injectProfile"] ?? true)
    memory["injectRecent"] = .bool(flags["injectRecent"] ?? true)
    let behavior: Value = [
      "runLimits": group("runLimits"), "retry": group("retry"), "memory": memory, "generation": group("generation"),
      "discovery": group("discovery"), "search": ["useOpenAiNativeSearch": .bool(flags["nativeSearch"] ?? false)],
      "codeMode": ["enabled": .bool(flags["codeMode"] ?? false)],
      "delegationRouting": [
        "enabled": .bool(flags["delegationRouting"] ?? false),
        "model": delegationModel.isEmpty ? .null : .string(delegationModel),
      ],
      "chat": ["whenBusy": .string(flags["steer"] ?? true ? "steer" : "queue")],
    ]
    var timeouts: [String: Value] = [:]
    for field in RuntimeSection.timeouts {
      let seconds = values["timeout." + field.0]?.numeric ?? 0
      if seconds != (loaded.standard[field.0].numeric / 1000).rounded() { timeouts[field.0] = .number(seconds * 1000) }
    }
    let contextBody: Value = ["compaction": compaction, "home": group("home")]
    phase = .saving
    do {
      async let context = model.api.call("settings/context", method: "PUT", body: contextBody)
      async let nextBehavior = model.api.call("settings/behavior", method: "PUT", body: behavior)
      var standard = loaded.standard
      if !timeouts.isEmpty {
        standard = try await model.api.call("settings/models", method: "PUT", body: ["standard": .object(timeouts)])["standard"]
      }
      take(RuntimeLoaded(context: try await context, behavior: try await nextBehavior, standard: standard, providers: loaded.providers))
      phase = .saved
    } catch {
      phase = .failed(error.localizedDescription)
    }
  }

  private func reset() async {
    phase = .saving
    do {
      async let context = model.api.call("settings/context", method: "PUT", body: ["compaction": .null, "home": .null])
      async let behavior = model.api.call("settings/behavior", method: "PUT", body: .null)
      async let models = model.api.call(
        "settings/models", method: "PUT",
        body: ["standard": ["firstEventMs": .number(120_000), "idleMs": .number(500_000), "totalMs": .number(600_000)]])
      take(
        RuntimeLoaded(
          context: try await context, behavior: try await behavior, standard: try await models["standard"],
          providers: loaded?.providers ?? []))
      phase = .saved
    } catch {
      phase = .failed(error.localizedDescription)
    }
  }
}

private struct RuntimeDraft: Equatable {
  var draft: [String: String]
  var flags: [String: Bool]
  var delegationModel: String
}

private struct RuntimeLoaded {
  let context: Value
  let behavior: Value
  let standard: Value
  let providers: [Value]
}

private struct RuntimeField {
  let key: String
  let label: String
  let help: String
  let defaultText: String
  let min: Int
  var max: Int? = nil
  var allowEmpty = false
}

private struct RuntimeNumberRow: View {
  let field: RuntimeField
  @Binding var text: String
  var body: some View {
    LabeledContent {
      TextField(field.label, text: $text, prompt: Text(field.allowEmpty ? "None" : field.defaultText))
        .labelsHidden().multilineTextAlignment(.trailing).frame(width: 110).monospacedDigit()
    } label: {
      Text(field.label)
      Text(field.help + " Default: \(field.defaultText).").foregroundStyle(Ink.support)
    }
  }
}

private struct RuntimeSection {
  let tab: String
  let title: String
  let blurb: String
  var switches: [(flag: String, label: String)] = []
  var fields: [RuntimeField] = []

  static let timeouts: [(String, String, String)] = [
    ("firstEventMs", "First response", "Longest wait before the model starts responding."),
    ("idleMs", "Response pause", "Longest wait between response updates."),
    ("totalMs", "Total call", "Longest time for the complete model call."),
  ]

  static func all(_ loaded: RuntimeLoaded) -> [RuntimeSection] {
    let c = loaded.context["defaults"]["compaction"]
    let h = loaded.context["defaults"]["home"]
    let ceilings = loaded.behavior["ceilings"]
    let defaults = loaded.behavior["defaults"]
    let whole: (Value) -> String = { Format.number($0.numeric) }
    let d: (String, String) -> String = { group, key in
      defaults[group][key] == .null ? "none" : whole(defaults[group][key])
    }
    let timeoutDefaults: [String: Double] = ["firstEventMs": 120_000, "idleMs": 500_000, "totalMs": 600_000]
    return [
      RuntimeSection(
        tab: "context", title: "Automatic summaries",
        blurb:
          "When a chat outgrows its model’s window, Rei summarizes its older messages. Off, such a chat fails instead of being summarized.",
        switches: [("compactionEnabled", "Summarize long chats automatically")],
        fields: [
          RuntimeField(
            key: "compaction.reserveTokens", label: "Room kept for the answer (tokens)",
            help: "Rei summarizes once a chat is within this many tokens of the model’s context window.",
            defaultText: whole(c["reserveTokens"]), min: 1),
          RuntimeField(
            key: "compaction.keepRecentTokens", label: "Recent context kept word for word (tokens)",
            help: "About how much of the newest conversation a summary leaves as it is.",
            defaultText: whole(c["keepRecentTokens"]), min: 1),
          RuntimeField(
            key: "compaction.backgroundTokens", label: "Start early in the background (tokens)",
            help: "Summarize this many tokens before the limit, while the chat keeps working. 0 turns early summaries off.",
            defaultText: whole(c["backgroundTokens"]), min: 0),
        ]),
      RuntimeSection(
        tab: "context", title: "Home chat",
        blurb: "Rei summarizes older turns when the chat grows or has been quiet. The full transcript stays in the chat.",
        fields: [
          RuntimeField(
            key: "home.idleGapMinutes", label: "Idle time before summarizing (minutes)",
            help: "After this long without a message from you, Rei checks whether there is enough older context to summarize.",
            defaultText: whole(h["idleGapMinutes"]), min: 1),
          RuntimeField(
            key: "home.maxTokens", label: "Context budget (tokens)",
            help: "Working budget for Home chat. Rei starts summarizing before it reaches this limit.",
            defaultText: whole(h["maxTokens"]), min: 1),
        ]),
      RuntimeSection(
        tab: "context", title: "Memory", blurb: "What agents see from memory at the start of each reply.",
        switches: [
          ("injectProfile", "Put the profile and agent notes in context"),
          ("injectRecent", "Put recent chats in context"),
        ],
        fields: [
          RuntimeField(
            key: "memory.historyHits", label: "Chat history results", help: "How many matches a history search returns.",
            defaultText: d("memory", "historyHits"), min: 1, max: 20)
        ]),
      RuntimeSection(
        tab: "runs", title: "Messages during a reply",
        blurb:
          "On, a message you send while a reply is running joins it after its current step, so the agent can change course. Off, it waits and gets its own reply. The Steer and Queue switch in the message box changes it for one message.",
        switches: [("steer", "Steer the running reply")]),
      RuntimeSection(
        tab: "runs", title: "Run limits",
        blurb:
          "Safety limits that stop a run that loops. Set one to -1 to turn it off; the highest limit allowed is \(whole(ceilings["maxModelCalls"])) calls and \(whole(ceilings["maxRunMinutes"])) minutes.",
        fields: [
          RuntimeField(
            key: "runLimits.maxModelCalls", label: "Model calls per run",
            help: "A run is stopped before its next call after this many. -1 turns this off.",
            defaultText: d("runLimits", "maxModelCalls"), min: -1, max: Int(ceilings["maxModelCalls"].numeric)),
          RuntimeField(
            key: "runLimits.maxRunMinutes", label: "Longest run (minutes)",
            help: "A run over this time is stopped before its next model call. -1 turns this off.",
            defaultText: d("runLimits", "maxRunMinutes"), min: -1, max: Int(ceilings["maxRunMinutes"].numeric)),
        ]),
      RuntimeSection(
        tab: "runs", title: "Agent chat timeouts", blurb: "How long Rei waits during a model call in an agent chat.",
        fields: timeouts.map { field in
          RuntimeField(
            key: "timeout." + field.0, label: field.1 + " (seconds)", help: field.2,
            defaultText: Format.number((timeoutDefaults[field.0] ?? 0) / 1000), min: 1, max: 7200)
        }),
      RuntimeSection(
        tab: "runs", title: "Retries",
        blurb: "When a model call fails for a temporary reason. Only the model call is retried, never a tool’s side effects.",
        fields: [
          RuntimeField(
            key: "retry.maxRetries", label: "Retries per failed call", help: "0 turns retries off.",
            defaultText: d("retry", "maxRetries"), min: 0, max: Int(ceilings["maxRetries"].numeric)),
          RuntimeField(
            key: "retry.baseDelaySeconds", label: "Wait before the first retry (seconds)", help: "Later retries wait longer.",
            defaultText: d("retry", "baseDelaySeconds"), min: 1, max: 60),
        ]),
      RuntimeSection(
        tab: "runs", title: "Output",
        blurb: "Limits how long a single model reply may be. Leave it empty to use each model’s own limit; this never raises it.",
        fields: [
          RuntimeField(
            key: "generation.maxOutputTokens", label: "Reply length cap (tokens)", help: "Empty means no cap.",
            defaultText: d("generation", "maxOutputTokens"), min: 1, max: 10_000_000, allowEmpty: true)
        ]),
      RuntimeSection(
        tab: "tools", title: "Web search",
        blurb:
          "OpenAI models can search with OpenAI’s built-in tool instead of the web_search tool and the providers set up under Providers. Other models keep using web_search.",
        switches: [("nativeSearch", "Use OpenAI’s built-in search with OpenAI models")]),
      RuntimeSection(
        tab: "tools", title: "Code mode",
        blurb:
          "Lets an agent write a short script that calls its tools in a sandbox, so multi-step work takes fewer replies. Every call the script makes follows the same approval rules.",
        switches: [("codeMode", "Let agents run scripts")]),
      RuntimeSection(
        tab: "tools", title: "Capability search", blurb: "How much the search_capabilities tool loads for an agent at once.",
        fields: [
          RuntimeField(
            key: "discovery.maxConnectorTools", label: "Connector tools per search", help: "More tools make the model’s list longer.",
            defaultText: d("discovery", "maxConnectorTools"), min: 1, max: 20),
          RuntimeField(
            key: "discovery.maxSkills", label: "Skills per search", help: "0 stops search from suggesting skills.",
            defaultText: d("discovery", "maxSkills"), min: 0, max: 10),
        ]),
    ]
  }
}
