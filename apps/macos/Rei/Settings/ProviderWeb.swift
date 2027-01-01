import SwiftUI

/// Settings → Providers → Web search: the providers Rei tries in order until one returns results.
struct ProviderSearchTab: View {
  let model: Workspace

  static let ids = ["codex-subscription", "exa", "exa-api", "brave", "tavily", "searxng", "tinyfish"]
  static let names = [
    "codex-subscription": "ChatGPT / Codex", "exa": "Exa (keyless)", "exa-api": "Exa (API key)", "brave": "Brave",
    "tavily": "Tavily", "searxng": "SearXNG", "tinyfish": "TinyFish",
  ]
  static let defaultModel = "gpt-6-luna"

  @State private var settings: Value?
  @State private var loadError: String?
  @State private var order: [String] = []
  @State private var enabled: [String] = []
  @State private var searxngURL = ""
  @State private var codexModel = ProviderSearchTab.defaultModel
  @State private var keys: [String: String] = [:]
  @State private var expanded: String?
  @State private var busy = false
  @State private var dirty = false
  @State private var phase: SaveStatus.Phase = .idle
  @State private var notice: String?
  @State private var attempt = 0

  var body: some View {
    ProviderForm {
      if let settings {
        Section {
          ProviderOrderList(
            rows: rows(settings), firstReady: firstReady(settings), busy: busy,
            move: { id, destination in
              let next = order.providerMoving(id, to: destination)
              guard next != order else { return }
              order = next
              changed()
              notice = "\(Self.names[id] ?? id) moved. Save changes to apply."
            },
            setEnabled: { id, on in
              enabled = on ? Array(Set(enabled + [id])) : enabled.filter { $0 != id }
              changed()
            },
            expanded: $expanded
          ) { id in configuration(id) }
        } header: {
          VStack(alignment: .leading, spacing: 2) {
            Text("Search order").font(.headline).foregroundStyle(Ink.primary)
            Text("Try enabled providers from top to bottom. Stop when one returns results. Drag to reorder.")
              .foregroundStyle(Ink.support)
          }
        } footer: {
          Text("Queries may go to each enabled provider until one succeeds. Providers that need setup or are rate limited are skipped. Turn every provider off to turn search off.")
            .foregroundStyle(Ink.support).fixedSize(horizontal: false, vertical: true)
        }
        Section {
          ProviderNotice(text: notice)
          HStack {
            ProviderSaveLine(dirty: dirty, phase: phase)
            Spacer()
            Button("Save Changes") { Task { await save() } }.buttonStyle(.borderedProminent).disabled(busy || !dirty)
          }
        }
      } else if let loadError {
        Section { FailureState(message: loadError) { attempt += 1 } }
      } else {
        Section { ProgressView("Loading search providers…").frame(maxWidth: .infinity, minHeight: 80) }
      }
    }
    // The answer to a save fills the fields again, so nothing is typed meanwhile.
    .disabled(busy)
    .task(id: attempt) { await load() }
  }

  @ViewBuilder private func configuration(_ id: String) -> some View {
    if id == "codex-subscription" {
      TextField("Search model", text: Binding(get: { codexModel }, set: { codexModel = $0; changed() }))
      HStack(spacing: 4) {
        Text("Uses your OpenAI connection signed in with ChatGPT. The model must support web search on your account.")
          .font(.callout).foregroundStyle(Ink.support).fixedSize(horizontal: false, vertical: true)
      }
    }
    if id == "searxng" {
      TextField("SearXNG URL", text: Binding(get: { searxngURL }, set: { searxngURL = $0; changed() }),
                prompt: Text("https://search.example.com"))
    }
    if let keyID = keyID(id) {
      SecureField(
        id == "searxng" ? "Authentication (optional)" : "\(id == "exa-api" ? "Exa" : Self.names[id] ?? id) API key",
        text: Binding(get: { keys[keyID] ?? "" }, set: { keys[keyID] = $0; changed() }),
        prompt: Text("Leave blank to keep a saved credential"))
    }
    Text("Setting this up doesn’t turn the provider on. Credentials stay in the gateway.")
      .font(.callout).foregroundStyle(Ink.support)
  }

  private func keyID(_ id: String) -> String? {
    switch id {
    case "codex-subscription", "exa": nil
    case "exa-api": "exa"
    default: id
    }
  }

  private func readiness(_ settings: Value, _ id: String) -> Value {
    settings["providerStatus"].list.first { $0["id"].text == id } ?? .null
  }

  private func limited(_ value: Value) -> Bool {
    guard let until = value["limitedUntil"].number else { return false }
    return until > Date.now.timeIntervalSince1970 * 1000
  }

  private func rows(_ settings: Value) -> [ProviderOrderRow] {
    order.map { id in
      let ready = readiness(settings, id)
      let configured = id == "exa" || ready["configured"].flag || (id == "exa-api" && !(keys["exa"] ?? "").isEmpty)
      let status =
        !configured ? "Needs setup"
        : limited(ready) ? "Rate limited until " + Format.dateTime(ready["limitedUntil"].numeric)
        : !ready["lastError"].text.isEmpty ? "Last attempt failed: " + ready["lastError"].text
        : "Configured"
      return ProviderOrderRow(
        id: id, name: Self.names[id] ?? id, enabled: enabled.contains(id), configured: configured, status: status,
        configurable: id != "exa")
    }
  }

  private func firstReady(_ settings: Value) -> String? {
    order.first { id in
      let ready = readiness(settings, id)
      return enabled.contains(id) && ready["configured"].flag && !limited(ready)
    }
  }

  private func changed() {
    dirty = true
    if phase != .saving { phase = .idle }
    notice = nil
  }

  private func apply(_ value: Value) {
    settings = value
    enabled = value["providers"].list.map(\.text)
    var seen: [String] = []
    for id in (value["providerOrder"].list.isEmpty ? value["providers"].list : value["providerOrder"].list).map(\.text)
      + Self.ids where !seen.contains(id)
    {
      seen.append(id)
    }
    order = seen
    searxngURL = value["searxngUrl"].text
    codexModel = value["codexModel"].text.isEmpty ? Self.defaultModel : value["codexModel"].text
    dirty = false
  }

  private func load() async {
    loadError = nil
    do { apply(try await model.api.call("providers/search-settings")) } catch {
      loadError = error.localizedDescription
    }
  }

  private func save() async {
    busy = true
    phase = .saving
    defer { busy = false }
    var body: Value = [
      "providers": .array(order.filter { enabled.contains($0) }.map(Value.string)),
      "providerOrder": .array(order.map(Value.string)),
      "searxngUrl": .string(searxngURL),
      "codexModel": .string(codexModel.trimmingCharacters(in: .whitespaces)),
    ]
    let filled = keys.filter { !$0.value.isEmpty }
    if !filled.isEmpty { body["apiKeys"] = .object(filled.mapValues(Value.string)) }
    do {
      apply(try await model.api.call("providers/search-settings", method: "POST", body: body))
      keys = [:]
      phase = .saved
    } catch { phase = .failed(error.localizedDescription) }
  }
}

/// Settings → Providers → Web fetch: the readers Rei tries in order until one reads the page.
struct ProviderFetchTab: View {
  let model: Workspace
  static let names = ["reader": "Built-in reader", "tinyfish": "TinyFish"]

  @State private var settings: Value?
  @State private var loadError: String?
  @State private var order: [String] = []
  @State private var enabled: [String] = []
  @State private var key = ""
  @State private var expanded: String?
  @State private var busy = false
  @State private var dirty = false
  @State private var phase: SaveStatus.Phase = .idle
  @State private var notice: String?
  @State private var attempt = 0

  var body: some View {
    ProviderForm {
      if let settings {
        Section {
          ProviderOrderList(
            rows: order.map { id in
              let configured = settings["providerStatus"].list.contains { $0["id"].text == id && $0["configured"].flag }
              return ProviderOrderRow(
                id: id, name: Self.names[id] ?? id, enabled: enabled.contains(id), configured: configured,
                status: configured ? "Configured" : "Needs setup", configurable: id == "tinyfish")
            },
            firstReady: order.first { id in
              enabled.contains(id)
                && settings["providerStatus"].list.contains { $0["id"].text == id && $0["configured"].flag }
            },
            busy: busy,
            move: { id, destination in
              let next = order.providerMoving(id, to: destination)
              guard next != order else { return }
              order = next
              changed()
              notice = "\(Self.names[id] ?? id) moved. Save changes to apply."
            },
            setEnabled: { id, on in
              enabled = on ? Array(Set(enabled + [id])) : enabled.filter { $0 != id }
              changed()
            },
            expanded: $expanded
          ) { _ in
            SecureField("TinyFish API key", text: Binding(get: { key }, set: { key = $0; changed() }),
                        prompt: Text("Leave blank to use a saved key"))
            Text("Without a fetch key, Rei uses your saved TinyFish search key. Credentials stay in the gateway.")
              .font(.callout).foregroundStyle(Ink.support).fixedSize(horizontal: false, vertical: true)
          }
        } header: {
          VStack(alignment: .leading, spacing: 2) {
            Text("Fetch order").font(.headline).foregroundStyle(Ink.primary)
            Text("Try enabled providers from top to bottom until one reads the page. Drag to reorder.")
              .foregroundStyle(Ink.support)
          }
        } footer: {
          Text("TinyFish receives public addresses and follows redirects on its service. Rei uses the built-in reader for local pages and to check redirects to other sites. Turn both off to stop new fetches.")
            .foregroundStyle(Ink.support).fixedSize(horizontal: false, vertical: true)
        }
        Section {
          ProviderNotice(text: notice)
          HStack {
            ProviderSaveLine(dirty: dirty, phase: phase)
            Spacer()
            Button("Save Changes") { Task { await save() } }.buttonStyle(.borderedProminent).disabled(busy || !dirty)
          }
        }
      } else if let loadError {
        Section { FailureState(message: loadError) { attempt += 1 } }
      } else {
        Section { ProgressView("Loading web fetch providers…").frame(maxWidth: .infinity, minHeight: 80) }
      }
    }
    // The answer to a save fills the fields again, so nothing is typed meanwhile.
    .disabled(busy)
    .task(id: attempt) { await load() }
  }

  private func changed() {
    dirty = true
    if phase != .saving { phase = .idle }
    notice = nil
  }

  private func apply(_ value: Value) {
    settings = value
    enabled = value["providers"].list.map(\.text)
    var seen: [String] = []
    for id in value["providerOrder"].list.map(\.text) + ["reader", "tinyfish"] where !seen.contains(id) {
      seen.append(id)
    }
    order = seen
    dirty = false
  }

  private func load() async {
    loadError = nil
    do { apply(try await model.api.call("providers/fetch-settings")) } catch {
      loadError = error.localizedDescription
    }
  }

  private func save() async {
    busy = true
    phase = .saving
    defer { busy = false }
    var body: Value = [
      "providers": .array(order.filter { enabled.contains($0) }.map(Value.string)),
      "providerOrder": .array(order.map(Value.string)),
    ]
    let trimmed = key.trimmingCharacters(in: .whitespacesAndNewlines)
    if !trimmed.isEmpty { body["apiKey"] = .string(trimmed) }
    do {
      apply(try await model.api.call("providers/fetch-settings", method: "POST", body: body))
      key = ""
      phase = .saved
    } catch { phase = .failed(error.localizedDescription) }
  }
}
