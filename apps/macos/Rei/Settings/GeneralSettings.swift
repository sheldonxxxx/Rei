import SwiftUI

/// Settings → General: appearance on this Mac, the assistant's companion, time zone and chat titles, and the account.
struct GeneralSettings: View {
  let model: Workspace
  @State private var tab: GeneralTab = .appearance

  var body: some View {
    GeneralTabbedPage(
      title: "General", tabs: GeneralTab.allCases.map { ($0, $0.title) }, selection: $tab
    ) { tab in
      switch tab {
      case .appearance: GeneralAppearance()
      case .assistant: GeneralAssistant(model: model)
      case .buddy: BuddySettingsView()
      case .account: AccountSettings(model: model)
      }
    }
    .generalOpensItem($tab) { GeneralTab(rawValue: $0) }
  }
}

enum GeneralTab: String, CaseIterable, Hashable {
  case appearance, assistant, buddy, account
  var title: String {
    switch self {
    case .appearance: "Appearance"
    case .assistant: "Assistant"
    case .buddy: "Buddy"
    case .account: "Account"
    }
  }
}

/// Mode and details, kept on this Mac. Both apply at once.
private struct GeneralAppearance: View {
  @AppStorage("appearance") private var appearance = "System"
  @AppStorage("showDetails") private var details = false

  var body: some View {
    Form {
      Section {
        Picker(selection: $appearance) {
          Text("System").tag("System")
          Text("Light").tag("Light")
          Text("Dark").tag("Dark")
        } label: {
          GeneralLabel("Mode", help: "System follows your Mac.")
        }
        .pickerStyle(.segmented)
        Toggle(isOn: $details) {
          GeneralLabel("Show details", help: "Opens Inspect beside each chat, with its steps, context and summary.")
        }
        .toggleStyle(.switch)
      } footer: {
        Text("Kept on this Mac.").font(.callout).foregroundStyle(Ink.support)
      }
    }
    .generalForm()
  }
}

/// The companion agent, the time zone and how chats get their titles. Each saves as soon as it is picked.
private struct GeneralAssistant: View {
  let model: Workspace

  var body: some View {
    Form {
      Section {
        GeneralCompanion(model: model)
      }
      Section {
        GeneralTimeZone(model: model)
      }
      Section {
        GeneralTitles(model: model)
      }
    }
    .generalForm()
  }
}

private struct GeneralCompanion: View {
  let model: Workspace
  @State private var agentID: String?
  @State private var busy = false
  @State private var error: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      Picker(
        selection: Binding(get: { agentID ?? "" }, set: { change($0) })
      ) {
        if agentID == nil { Text("Loading…").tag("") }
        ForEach(model.agents) { agent in Text(agent.name).tag(agent.id) }
      } label: {
        GeneralLabel("Companion", help: "The agent that widgets and quick messages from other devices go to.")
      }
      .disabled(agentID == nil || busy || model.agents.isEmpty)
      InlineError(message: error)
    }
    .task {
      do {
        agentID = try await model.api.call("agents")["companion"]["agentId"].text
      } catch { self.error = model.generalMessage(error) }
    }
  }

  private func change(_ id: String) {
    guard !busy, !id.isEmpty, id != agentID else { return }
    let previous = agentID
    agentID = id
    busy = true
    error = nil
    Task {
      defer { busy = false }
      do {
        let reply = try await model.api.call("settings/companion", method: "PUT", body: ["agentId": .string(id)])
        let next = reply["companion"]["agentId"].text
        agentID = next
        if !next.isEmpty { model.companionAgentID = next }
      } catch {
        agentID = previous
        self.error = model.generalMessage(error)
      }
    }
  }
}

private struct GeneralTimeZone: View {
  let model: Workspace
  @State private var zone: String?
  @State private var loaded = false
  @State private var busy = false
  @State private var error: String?
  private let here = TimeZone.current.identifier

  var body: some View {
    let current = zone ?? ""
    let zones = Set(TimeZone.knownTimeZoneIdentifiers + ["UTC", here] + (current.isEmpty ? [] : [current])).sorted()
    VStack(alignment: .leading, spacing: 6) {
      Picker(selection: Binding(get: { current }, set: { change($0) })) {
        if current.isEmpty { Text(loaded ? "Not set" : "Loading…").tag("") }
        ForEach(zones, id: \.self) { Text($0).tag($0) }
      } label: {
        GeneralLabel("Time zone", help: "Sets today’s date and clock times for the assistant.")
      }
      .disabled(!loaded || busy)
      if loaded, current != here {
        Button("Use This Mac’s Time Zone (\(here))") { change(here) }.disabled(busy)
      }
      InlineError(message: error)
    }
    .task {
      do {
        let reply = try await model.api.call("settings/time-zone")
        zone = reply["timeZone"].text.isEmpty ? nil : reply["timeZone"].text
        loaded = true
      } catch { self.error = model.generalMessage(error) }
    }
  }

  private func change(_ next: String) {
    guard !busy, !next.isEmpty, next != zone else { return }
    busy = true
    error = nil
    Task {
      defer { busy = false }
      do {
        let reply = try await model.api.call("settings/time-zone", method: "PUT", body: ["timeZone": .string(next)])
        zone = reply["timeZone"].text
      } catch { self.error = model.generalMessage(error) }
    }
  }
}

/// Who writes the title of a chat you start: nobody (the first message), the default model, or a chosen model.
private struct GeneralTitles: View {
  let model: Workspace
  @State private var settings: Value?
  @State private var models: [String] = []
  @State private var labels: [String: String] = [:]
  @State private var busy = false
  @State private var error: String?
  private static let off = "\u{0}off"

  var body: some View {
    let selection: String =
      settings.map { !$0["enabled"].flag ? Self.off : $0["model"].text } ?? ""
    let fallback = settings?["default"].text ?? ""
    let defaultUsable = models.contains(fallback)
    VStack(alignment: .leading, spacing: 6) {
      Picker(selection: Binding(get: { selection }, set: { change($0) })) {
        Text("Off: use the first message").tag(Self.off)
        Text(defaultUsable ? "Default (\(name(fallback)))" : "Default unavailable").tag("")
        if let chosen = settings?["model"].text, !chosen.isEmpty, !models.contains(chosen) {
          Text("Current model unavailable").tag(chosen)
        }
        ForEach(models, id: \.self) { Text(name($0)).tag($0) }
      } label: {
        GeneralLabel(
          "Chat titles", help: "After the first reply, a short model call can write a better title for a new chat.")
      }
      .disabled(settings == nil || busy)
      InlineError(message: error)
    }
    .task {
      do {
        async let titles = model.api.call("settings/titles")
        let catalog = try? await model.api.call("models").decoded(APIModels.ModelCatalog.self)
        settings = try await titles
        models = catalog?.models ?? []
        labels = catalog?.labels ?? [:]
      } catch { self.error = model.generalMessage(error) }
    }
  }

  private func name(_ id: String) -> String {
    let text = labels[id] ?? ""
    return text.isEmpty ? id : text
  }

  private func change(_ next: String) {
    guard !busy, settings != nil else { return }
    let body: Value =
      next == Self.off
      ? ["enabled": .bool(false)] : ["enabled": .bool(true), "model": next.isEmpty ? .null : .string(next)]
    busy = true
    error = nil
    Task {
      defer { busy = false }
      do {
        settings = try await model.api.call("settings/titles", method: "PUT", body: body)
      } catch { self.error = model.generalMessage(error) }
    }
  }
}
