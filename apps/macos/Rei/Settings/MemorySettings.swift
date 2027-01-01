import SwiftUI

/// Settings → Memory: what every assistant always knows about you and each agent's own notes, memory review, and the
/// search index for past conversations.
struct MemorySettings: View {
  let model: Workspace
  @State private var tab: MemoryTab = .profile

  var body: some View {
    GeneralTabbedPage(
      title: "Memory", tabs: [(.profile, "Profile"), (.review, "Review"), (.search, "Search")], selection: $tab
    ) { tab in
      switch tab {
      case .profile: MemoryProfile(model: model)
      case .review: MemoryReview(model: model)
      case .search: MemorySearchIndex(model: model)
      }
    }
    .generalOpensItem($tab) { MemoryTab(rawValue: $0) }
  }
}

enum MemoryTab: String, Hashable {
  case profile, review, search
}

// MARK: - Profile

private struct MemoryProfile: View {
  let model: Workspace
  @State private var data: APIModels.MemoryOverview?
  @State private var error: String?

  var body: some View {
    Group {
      if let data {
        Form {
          MemoryDocSection(
            model: model, title: "About you", lead: "Shared by every assistant.", doc: "profile",
            lines: data.profile, used: data.userUsedTokens, limit: data.userTokenBudget,
            changed: reload)
          ForEach(data.agents, id: \.agentId) { entry in
            let name = model.agents.first { $0.id == entry.agentId }?.name ?? "Agent"
            MemoryDocSection(
              model: model, title: "\(name)’s notes",
              lead: "How \(name) should work with you. Only \(name) sees these.", doc: "agent",
              agentID: entry.agentId, lines: entry.lines, used: entry.usedTokens,
              limit: entry.tokenBudget, changed: reload)
          }
          if let error { Section { InlineError(message: error) } }
        }
        .generalForm()
      } else if let error {
        FailureState(message: error) { reload() }
      } else {
        ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
      }
    }
    .task { await load() }
  }

  private func reload() { Task { await load() } }

  private func load() async {
    do {
      data = try await model.api.call("memory").decoded(APIModels.MemoryOverview.self)
      error = nil
    } catch { self.error = model.generalMessage(error) }
  }
}

// MARK: - Review

/// Background memory review: off by default, because each review is a model call.
private struct MemoryReview: View {
  let model: Workspace
  @Environment(\.openWindow) private var openWindow
  @State private var settings: APIModels.MemoryExtractionSettings?
  @State private var cadence = 5
  @State private var busy = false
  @State private var error: String?

  var body: some View {
    Form {
      Section {
        Toggle(isOn: Binding(get: { settings?.enabled ?? false }, set: { change(["enabled": .bool($0)]) })) {
          GeneralLabel(
            "Background memory review",
            help:
              "Off by default. Rei privately reviews each chat after the chosen number of completed replies. It uses conversation context to interpret your words and saves only durable information supported by your new messages. A review can finish with no changes, or add, update or remove unprotected memory. Counting starts when enabled; earlier messages are not backfilled. Each review uses the source reply’s model and adds token cost."
          )
        }
        .toggleStyle(.switch).disabled(settings == nil || busy)
        LabeledContent {
          HStack(spacing: 6) {
            TextField("Replies", value: $cadence, format: .number).labelsHidden().frame(width: 56)
              .multilineTextAlignment(.trailing).onSubmit(saveCadence)
            Stepper("Replies", value: $cadence, in: 2...100).labelsHidden()
          }
          .disabled(settings == nil || busy)
        } label: {
          GeneralLabel(
            "Review every N replies",
            help: "Global setting for all agents. Each chat keeps its own count. Default 5; choose 2–100.")
        }
        .task(id: cadence) {
          do { try await Task.sleep(for: .milliseconds(700)) } catch { return }
          saveCadence()
        }
        InlineError(message: error)
      }
      Section {
        Button("View Review History", systemImage: "clock") {
          model.panel = "activity"
          openWindow(id: "main")
        }
        .help("Opens Background Activity in the main window")
      }
    }
    .generalForm()
    .task {
      do {
        let value = try await model.api.call("settings/memory-extraction")
          .decoded(APIModels.MemoryExtractionSettings.self)
        settings = value
        cadence = value.everyNTurns
      } catch { self.error = model.generalMessage(error) }
    }
  }

  private func saveCadence() {
    guard let settings, cadence != settings.everyNTurns else { return }
    guard (2...100).contains(cadence) else {
      error = "Choose a whole number from 2 to 100."
      return
    }
    change(["everyNTurns": .number(Double(cadence))])
  }

  private func change(_ patch: Value) {
    guard settings != nil, !busy else { return }
    busy = true
    error = nil
    Task {
      defer { busy = false }
      do {
        let value = try await model.api.call("settings/memory-extraction", method: "PUT", body: patch)
          .decoded(APIModels.MemoryExtractionSettings.self)
        settings = value
        cadence = value.everyNTurns
      } catch {
        self.error = model.generalMessage(error)
        if let settings { cadence = settings.everyNTurns }
      }
    }
  }
}

// MARK: - Search

/// How past conversations are searched, and the index behind it.
private struct MemorySearchIndex: View {
  let model: Workspace
  @State private var index: APIModels.IndexStatus?
  @State private var indexError: String?
  @State private var confirming = false
  @State private var rebuilding = false
  @State private var poll = 0
  @State private var setup: APIModels.MemorySetupSettings?
  @State private var meaning = false
  @State private var setupBusy = false
  @State private var setupSaved = false
  @State private var setupError: String?

  var body: some View {
    Form {
      Section {
        if let setup {
          Picker(selection: $meaning) {
            Text("Keyword search").tag(false)
            Text("Meaning + keyword search").tag(true).disabled(!setup.available)
          } label: {
            GeneralLabel(
              "Search conversations",
              help: setup.available
                ? "Embedding model: \(setup.model ?? "")"
                : "Keyword search is ready. No embedding service is installed.")
          }
          .onChange(of: meaning) { setupSaved = false }
          HStack {
            if setupSaved { Label("Saved", systemImage: "checkmark").foregroundStyle(Ink.support) }
            Spacer()
            Button(setupBusy ? "Saving…" : "Save") { saveSetup() }
              .disabled(setupBusy || meaning == setup.enabled)
          }
        } else if setupError == nil {
          ProgressView().controlSize(.small)
        }
        InlineError(message: setupError)
      } header: {
        Text("Search")
      }
      Section {
        if let index {
          indexStatus(index)
        } else if indexError == nil {
          ProgressView().controlSize(.small)
        }
        InlineError(message: indexError)
      } header: {
        Text("Search index")
      }
    }
    .generalForm()
    .task {
      do {
        let value = try await model.api.call("memory/setup").decoded(APIModels.MemorySetupSettings.self)
        setup = value
        meaning = value.enabled
      } catch { setupError = model.generalMessage(error) }
    }
    .task(id: poll) { await loadIndex() }
    .alert("Rebuild the search index?", isPresented: $confirming) {
      Button("Cancel", role: .cancel) {}
      Button("Rebuild") { rebuild() }
    } message: {
      Text("Search keeps working while it rebuilds; nothing is lost.")
    }
  }

  @ViewBuilder private func indexStatus(_ index: APIModels.IndexStatus) -> some View {
    let state = index.state
    let building = index.building ?? .null
    VStack(alignment: .leading, spacing: 8) {
      Label {
        Text(describe(index))
      } icon: {
        Image(systemName: state == "ready" ? "checkmark.circle" : state == "indexing" ? "arrow.triangle.2.circlepath" : state == "down" ? "exclamationmark.triangle" : "minus.circle")
          .foregroundStyle(state == "down" ? Ink.attention : Ink.support)
      }
      if state == "indexing" {
        let done = building != .null ? building["embedded"].numeric : Double(index.embedded)
        let total = building != .null ? building["total"].numeric : Double(index.entries)
        if total > 0 {
          ProgressView(value: min(done, total), total: total).accessibilityLabel("Indexing")
            .accessibilityValue("\(Int(done)) of \(Int(total))")
        }
      }
      if index.remote {
        Text("The search service is not on your server, so it receives the text of everything indexed.")
          .font(.callout).foregroundStyle(Ink.support).fixedSize(horizontal: false, vertical: true)
      }
      if state == "down", let lastError = index.lastError, !lastError.isEmpty {
        Text(lastError).font(.callout).foregroundStyle(Ink.support).textSelection(.enabled)
      }
      if let pending = index.indexing?["pending"].numeric, pending > 0 {
        Text("\(Int(pending).formatted()) entries waiting to reach the search service.")
          .font(.callout).foregroundStyle(Ink.support)
      }
      HStack {
        Spacer()
        Button(rebuilding ? "Starting…" : "Rebuild…") { confirming = true }
          .disabled(rebuilding || !["ready", "indexing"].contains(state) || building != .null)
      }
    }
  }

  private func describe(_ index: APIModels.IndexStatus) -> String {
    let n = { (x: Double) in Int(x).formatted() }
    switch index.state {
    case "ready":
      let entries = Double(index.entries)
      return (["Ready", "\(n(entries)) \(entries == 1 ? "entry" : "entries")", index.model ?? ""])
        .filter { !$0.isEmpty }.joined(separator: " · ")
    case "indexing":
      let b = index.building ?? .null
      if b != .null {
        return "Rebuilding the index for \(b["model"].text): \(n(b["embedded"].numeric)) of \(n(b["total"].numeric))"
      }
      return "Indexing \(n(Double(index.embedded))) of \(n(Double(index.entries)))"
    case "down": return "Embedder down — keyword search only"
    default: return "Off — keyword search only"
    }
  }

  /// Reads the index, and again every few seconds while it is being built.
  private func loadIndex() async {
    repeat {
      do {
        index = try await model.api.call("memory/index")["index"].decoded(APIModels.IndexStatus.self)
        indexError = nil
      } catch { indexError = model.generalMessage(error) }
      guard index?.state == "indexing" else { return }
      do { try await Task.sleep(for: .seconds(3)) } catch { return }
    } while !Task.isCancelled
  }

  private func rebuild() {
    rebuilding = true
    indexError = nil
    Task {
      defer { rebuilding = false }
      do {
        index = try await model.api.call("memory/index/rebuild", method: "POST", body: [:])["index"]
          .decoded(APIModels.IndexStatus.self)
        poll += 1
      } catch { indexError = model.generalMessage(error) }
    }
  }

  private func saveSetup() {
    setupBusy = true
    setupError = nil
    Task {
      defer { setupBusy = false }
      do {
        let value = try await model.api.call("memory/setup", method: "POST", body: ["enabled": .bool(meaning)])
          .decoded(APIModels.MemorySetupSettings.self)
        setup = value
        meaning = value.enabled
        setupSaved = true
        poll += 1
      } catch { setupError = model.generalMessage(error) }
    }
  }
}
