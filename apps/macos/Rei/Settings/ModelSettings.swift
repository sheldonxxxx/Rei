import SwiftUI

/// Settings → Models: the default models for agent chats and background tasks, per-model limits, and which chat models
/// take audio input.
struct ModelSettings: View {
  enum Tab: String, CaseIterable {
    case defaults, limits, audio
    var title: String {
      switch self {
      case .defaults: "Defaults"
      case .limits: "Limits"
      case .audio: "Audio input"
      }
    }
  }

  let model: Workspace
  @State private var tab: Tab = .defaults
  @State private var store: ModelSettingsStore

  init(model: Workspace) {
    self.model = model
    _store = State(initialValue: ModelSettingsStore(model: model))
  }

  var body: some View {
    VStack(spacing: 0) {
      ProviderTabsPage(
        title: "Models", lead: "Choose the defaults Rei uses for agent chats and background tasks.",
        tabs: Tab.allCases.map { ($0, $0.title) }, selection: $tab
      ) { tab in
        switch tab {
        case .defaults: ModelDefaultsTab(store: store)
        case .limits: ModelLimitsTab(store: store)
        case .audio: ModelAudioTab(model: model)
        }
      }
      if tab != .audio, store.settings != nil {
        Divider()
        HStack {
          ProviderSaveLine(dirty: store.dirty, phase: store.phase)
          Spacer()
          Button("Save Settings") { Task { await store.save() } }
            .buttonStyle(.borderedProminent).keyboardShortcut("s")
            .disabled(store.phase == .saving || !store.dirty || !store.canSave)
        }
        .padding(.horizontal, 20).padding(.vertical, 12).background(Ink.canvas)
      }
    }
    .task { await store.load() }
  }
}

/// One draft shared by the Defaults and Limits tabs, so switching tabs keeps unsaved edits.
@MainActor @Observable
final class ModelSettingsStore {
  struct LimitDraft: Equatable {
    var contextWindow: String?
    var maxTokens: String?
  }

  let model: Workspace
  var settings: APIModels.ModelSettings?
  var catalog: APIModels.ModelCatalog?
  var loadError: String?
  var standard = ""
  var fast = ""
  var drafts: [String: LimitDraft] = [:]
  var limitModel: String?
  /// Custom endpoint and Gemini connection ids: only those can be scanned for limits.
  var scannable: Set<String> = []
  var phase: SaveStatus.Phase = .idle
  var busy = false
  var scanning = false
  var scanStatus: String?

  init(model: Workspace) { self.model = model }

  var options: [String] { catalog?.models ?? [] }
  var dirty: Bool {
    guard let settings else { return false }
    return standard != settings.standard.model || fast != settings.fast.model
      || drafts.values.contains { $0 != LimitDraft() }
  }
  var canSave: Bool { options.contains(standard) && options.contains(fast) }

  func label(_ id: String) -> String {
    let text = catalog?.labels?[id] ?? ""
    return text.isEmpty ? id : text
  }

  func capability(_ id: String) -> APIModels.ModelCapability? {
    settings?.capabilities.first { $0.id == id }
  }

  /// "Context 128K · Output 16K · Thinking: low, medium, high"
  func capabilityLine(_ id: String) -> String? {
    let item = capability(id)
    var parts: [String] = []
    if let limits = ProviderFormat.limits(
      context: item?.contextWindow.value.map { Double($0) }, output: item?.maxTokens.value.map { Double($0) })
    {
      parts.append(limits)
    }
    let levels = (catalog?.thinkingLevels?[id] ?? []).filter { $0 != "off" }
    if !levels.isEmpty { parts.append("Thinking: " + levels.map(ModelSettingsStore.effort).joined(separator: ", ")) }
    return parts.isEmpty ? nil : parts.joined(separator: " · ")
  }

  static func effort(_ level: String) -> String {
    level == "xhigh" ? "extra high" : level
  }

  func load() async {
    loadError = nil
    do {
      async let settings = model.api.call("settings/models")
      async let catalog = model.api.call("models")
      async let providers = model.providerConnections()
      let (next, models, connections) = try await (settings, catalog, providers)
      self.catalog = try models.decoded(APIModels.ModelCatalog.self)
      scannable = Set(connections.filter { $0.kind == "openai-compatible" || $0.kind == "gemini" }.map(\.id))
      apply(try next.decoded(APIModels.ModelSettings.self))
      drafts = [:]
    } catch {
      if case ClientError.expired = error { model.report(error) }
      loadError = error.localizedDescription
    }
  }

  private func apply(_ next: APIModels.ModelSettings) {
    settings = next
    standard = next.standard.model
    fast = next.fast.model
  }

  /// Parses a limit box: empty clears the override (null), a whole number above 0 sets it, anything else is invalid.
  private static func parse(_ text: String) -> Value? {
    let trimmed = text.trimmingCharacters(in: .whitespaces)
    if trimmed.isEmpty { return .null }
    guard let value = Int(trimmed), value > 0 else { return nil }
    return .number(Double(value))
  }

  func save() async {
    guard settings != nil else { return }
    var capabilities: [String: Value] = [:]
    for (id, draft) in drafts where draft != LimitDraft() {
      var patch: Value = [:]
      if let text = draft.contextWindow {
        guard let value = Self.parse(text) else {
          phase = .failed("Context window for \(label(id)) must be a whole number above 0.")
          return
        }
        patch["contextWindow"] = value
      }
      if let text = draft.maxTokens {
        guard let value = Self.parse(text) else {
          phase = .failed("Max output tokens for \(label(id)) must be a whole number above 0.")
          return
        }
        patch["maxTokens"] = value
      }
      capabilities[id] = patch
    }
    var body: Value = ["fast": ["model": .string(fast)], "standard": ["model": .string(standard)]]
    if !capabilities.isEmpty { body["capabilities"] = .object(capabilities) }
    await put(body) { self.drafts = [:] }
  }

  /// Removes the limits entered for one model and saves now, so it uses the reported or built-in values again.
  func clearLimits(_ id: String) async {
    guard let settings else { return }
    let body: Value = [
      "fast": ["model": .string(settings.fast.model)], "standard": ["model": .string(settings.standard.model)],
      "capabilities": .object([id: ["contextWindow": .null, "maxTokens": .null]]),
    ]
    let keepStandard = standard
    let keepFast = fast
    await put(body) {
      self.drafts[id] = nil
      self.standard = keepStandard
      self.fast = keepFast
    }
  }

  private func put(_ body: Value, after: () -> Void) async {
    busy = true
    phase = .saving
    defer { busy = false }
    do {
      apply(try await model.api.call("settings/models", method: "PUT", body: body).decoded(APIModels.ModelSettings.self))
      after()
      phase = .saved
    } catch {
      if case ClientError.expired = error { model.report(error) }
      phase = .failed(error.localizedDescription)
    }
  }

  /// Reads the limits a custom endpoint reports. Unsaved default-model edits are kept.
  func scanLimits(connection: String) async {
    scanning = true
    scanStatus = nil
    defer { scanning = false }
    do {
      let result = try await model.api.call("providers/\(connection.segment)/limits/scan", method: "POST", body: [:])
      // Only the saved settings refresh; unsaved default-model edits stay in standard and fast.
      settings = try await model.api.call("settings/models").decoded(APIModels.ModelSettings.self)
      let reported = result["modelInfo"].fields.count
      scanStatus = reported > 0
        ? "The endpoint reported limits for \(reported) model\(reported == 1 ? "" : "s")."
        : "The endpoint reports no context or output limits."
    } catch {
      scanStatus = "Couldn’t scan: \(error.localizedDescription)"
    }
  }
}

private struct ModelDefaultsTab: View {
  @Bindable var store: ModelSettingsStore

  var body: some View {
    ProviderForm {
      if store.settings != nil {
        Section {
          if store.options.isEmpty {
            HStack {
              Text("Connect a provider to choose models.").foregroundStyle(Ink.support)
              Spacer()
              Button("Open Providers") { AppModel.shared.settings = .providers }
            }
          }
          picker("Agent chats", help: "The model new agents use unless you choose another for an agent.",
                 selection: $store.standard)
          picker("Background tasks", help: "Used for agent design and as the default chat title model.",
                 selection: $store.fast)
        } header: {
          Text("Default models").font(.headline)
        }
      } else if let error = store.loadError {
        Section { FailureState(message: error) { Task { await store.load() } } }
      } else {
        Section { ProgressView("Loading model settings…").frame(maxWidth: .infinity, minHeight: 80) }
      }
    }
    .disabled(store.busy)
  }

  @ViewBuilder
  private func picker(_ title: String, help: String, selection: Binding<String>) -> some View {
    VStack(alignment: .leading, spacing: 4) {
      Picker(title, selection: selection) {
        if !store.options.contains(selection.wrappedValue) {
          Text(store.options.isEmpty ? "No models available" : "Current model unavailable")
            .tag(selection.wrappedValue)
        }
        ForEach(store.options, id: \.self) { id in Text(store.label(id)).tag(id) }
      }
      .disabled(store.options.isEmpty)
      Text(help).font(.callout).foregroundStyle(Ink.support)
      if store.options.contains(selection.wrappedValue), let line = store.capabilityLine(selection.wrappedValue) {
        Badge(text: line, systemImage: "cpu")
      }
    }
  }
}

private struct ModelLimitsTab: View {
  @Bindable var store: ModelSettingsStore

  private static let sources = [
    "custom": "Set by you",
    "detected": "Reported by the provider",
    "built_in": "Built-in default",
    "unknown": "Not reported. Enter a value if you know it.",
  ]

  var body: some View {
    ProviderForm {
      if let settings = store.settings {
        let current = store.limitModel ?? (settings.standard.model.isEmpty
          ? store.options.first ?? "" : settings.standard.model)
        let capability = store.capability(current)
        Section {
          Picker("Model", selection: Binding(get: { current }, set: { store.limitModel = $0 })) {
            if !store.options.contains(current) { Text(store.label(current)).tag(current) }
            ForEach(store.options, id: \.self) { id in Text(store.label(id)).tag(id) }
          }
          if let capability {
            limitField("Context window", key: "contextWindow", model: current, capability: capability)
            limitField("Max output tokens", key: "maxTokens", model: current, capability: capability)
            HStack {
              Button("Clear Entered Values") { Task { await store.clearLimits(current) } }
                .disabled(store.busy || (capability.contextWindow.source != "custom"
                  && capability.maxTokens.source != "custom"))
                .help("Use the reported or built-in limits again. Saves now.")
              if let connection = connection(of: current), store.scannable.contains(connection) {
                Button(store.scanning ? "Scanning…" : "Scan Endpoint") {
                  Task { await store.scanLimits(connection: connection) }
                }.disabled(store.busy || store.scanning)
              }
            }
            if let connection = connection(of: current), store.scannable.contains(connection) {
              Text(store.scanStatus ?? "Reads the limits this endpoint reports. Values you enter still take precedence.")
                .font(.callout).foregroundStyle(Ink.support)
            }
          } else {
            Text("Limits for this model aren’t available yet. Save to refresh them.").foregroundStyle(Ink.support)
          }
        } header: {
          Text("Model limits").font(.headline)
        } footer: {
          Text("The context window and output limit come from the provider when it reports them. Enter a value to override it; an empty box uses the reported or built-in value.")
            .foregroundStyle(Ink.support).fixedSize(horizontal: false, vertical: true)
        }
      } else if let error = store.loadError {
        Section { FailureState(message: error) { Task { await store.load() } } }
      } else {
        Section { ProgressView().frame(maxWidth: .infinity, minHeight: 80) }
      }
    }
    .disabled(store.busy)
  }

  /// A model choice is `connectionId/model`; bare OpenAI ids have no connection to scan.
  private func connection(of id: String) -> String? {
    guard let slash = id.firstIndex(of: "/") else { return nil }
    return String(id[..<slash])
  }

  private func limitField(_ title: String, key: String, model: String, capability: APIModels.ModelCapability) -> some View {
    let entry = key == "contextWindow" ? capability.contextWindow : capability.maxTokens
    let saved = entry.source == "custom" ? entry.value.map { String($0) } ?? "" : ""
    let text = Binding<String>(
      get: {
        let draft = store.drafts[model]
        return (key == "contextWindow" ? draft?.contextWindow : draft?.maxTokens) ?? saved
      },
      set: { value in
        var draft = store.drafts[model] ?? .init()
        let next: String? = value == saved ? nil : value
        if key == "contextWindow" { draft.contextWindow = next } else { draft.maxTokens = next }
        store.drafts[model] = draft
        if store.phase != .saving { store.phase = .idle }
      })
    return VStack(alignment: .leading, spacing: 4) {
      LabeledContent(title) {
        HStack {
          TextField(title, text: text, prompt: Text(entry.value.map { Format.number(Double($0)) } ?? "Unknown"))
            .labelsHidden().multilineTextAlignment(.trailing).frame(width: 120)
          Text("tokens").foregroundStyle(Ink.support)
        }
      }
      Text(Self.sources[entry.source] ?? "").font(.callout).foregroundStyle(Ink.support)
    }
  }
}

/// Which chat models accept audio, for Rei chat and services that call the gateway. Changes save at once.
private struct ModelAudioTab: View {
  let model: Workspace
  @State private var rows: [ProviderConnection]?
  @State private var error: String?
  @State private var busy: String?
  @State private var notes: [String: (ok: Bool, text: String)] = [:]
  @State private var attempt = 0

  var body: some View {
    ProviderForm {
      Section {
        Text("Mark the models that accept audio, so Rei can pass audio attachments in chat and outside services can send them speech. Works for OpenAI, Responses, Chat Completions, and Gemini connections. Changes save at once.")
          .foregroundStyle(Ink.support).fixedSize(horizontal: false, vertical: true)
      }
      if let rows {
        if rows.isEmpty {
          Section {
            EmptyState(
              title: "No chat provider connected", systemImage: "waveform",
              message: "Add one in Providers → Chat.")
            Button("Open Providers") { AppModel.shared.settings = .providers }
          }
        }
        ForEach(rows) { connection in
          let models = connection.models.isEmpty && connection.kind == "openai"
            ? ProviderConnection.openAIKnownModels : connection.models
          Section(connection.name) {
            if models.isEmpty { Text("No models.").foregroundStyle(Ink.support) }
            ForEach(models, id: \.self) { item in
              let key = connection.id + "\u{0}" + item
              VStack(alignment: .leading, spacing: 4) {
                HStack {
                  Toggle(isOn: Binding(
                    get: { connection.audioInput?.contains(item) ?? false },
                    set: { on in Task { await toggle(connection, item, on) } })
                  ) {
                    Text(item).font(.body.monospaced()).lineLimit(1).truncationMode(.middle)
                  }
                  .toggleStyle(.checkbox).disabled(busy != nil)
                  Spacer()
                  if busy == key { ProgressView().controlSize(.small) }
                  Button(busy == key ? "Checking…" : "Check Audio") { Task { await check(connection, item) } }
                    .disabled(busy != nil).accessibilityLabel("Check audio for \(item)")
                }
                if let note = notes[key] {
                  if note.ok {
                    Text(note.text).font(.callout).foregroundStyle(Ink.support).textSelection(.enabled)
                  } else {
                    InlineError(message: note.text)
                  }
                }
              }
            }
          }
        }
        if !rows.isEmpty {
          Section {
            Text("Check Audio sends a one-second tone and turns audio input on when the model replies. It’s a smoke check: a model that ignores audio can still reply.")
              .font(.callout).foregroundStyle(Ink.support).fixedSize(horizontal: false, vertical: true)
          }
        }
      } else if let error {
        Section { FailureState(message: error) { attempt += 1 } }
      } else {
        Section { ProgressView("Loading providers…").frame(maxWidth: .infinity, minHeight: 80) }
      }
    }
    .task(id: attempt) {
      error = nil
      do { rows = try await model.providerConnections().filter { $0.connected && $0.takesAudioInput } } catch {
        self.error = error.localizedDescription
      }
    }
  }

  private func replace(_ next: ProviderConnection) {
    rows = rows?.map { $0.id == next.id ? next : $0 }
  }

  private func toggle(_ connection: ProviderConnection, _ item: String, _ on: Bool) async {
    let key = connection.id + "\u{0}" + item
    busy = key
    defer { busy = nil }
    do {
      let next = try await model.api.call(
        "providers/\(connection.id.segment)/audio-input", method: "PUT",
        body: ["model": .string(item), "enabled": .bool(on)])
      replace(try next.decoded(ProviderConnection.self))
      notes[key] = (true, on ? "Audio input on." : "Audio input off.")
    } catch { notes[key] = (false, error.localizedDescription) }
  }

  private func check(_ connection: ProviderConnection, _ item: String) async {
    let key = connection.id + "\u{0}" + item
    busy = key
    notes[key] = (true, "Sending a one-second clip…")
    defer { busy = nil }
    do {
      let result = try await model.api.call(
        "providers/\(connection.id.segment)/audio-input/check", method: "POST", body: ["model": .string(item)])
      if let next = try? result["connection"].decoded(ProviderConnection.self) { replace(next) }
      notes[key] = result["ok"].flag
        ? (true, "Replied: “\(result["message"].text)” Audio input on.")
        : (false, result["message"].text)
    } catch { notes[key] = (false, error.localizedDescription) }
  }
}
