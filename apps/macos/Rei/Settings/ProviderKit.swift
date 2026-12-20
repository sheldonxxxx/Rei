import AppKit
import SwiftUI

// Shared pieces for Settings → Providers, Models and Runtime: the redacted provider record, small request helpers,
// lazily mounted full-width tabs, a model checklist and a provider order list.

/// A provider connection as the server reports it. Credentials never leave the gateway.
struct ProviderConnection: Decodable, Identifiable, Hashable {
  struct Limits: Decodable, Hashable {
    var contextWindow: Double?
    var maxTokens: Double?
  }
  struct Replaced: Decodable, Hashable {
    let from: String
    let to: String
  }
  let id: String
  let name: String
  let kind: String
  let auth: String
  let connected: Bool
  let baseUrl: String?
  let api: String?
  let decisionApi: String?
  let audioInput: [String]?
  let models: [String]
  let imageModels: [String]?
  let modelInfo: [String: Limits]?
  let replacedModels: [Replaced]?

  /// Decodes the contract's ProviderConnection, so a response that breaks it fails here.
  init(from decoder: Decoder) throws {
    let wire = try APIModels.ProviderConnection(from: decoder)
    id = wire.id
    name = wire.name
    kind = wire.kind
    auth = wire.auth
    connected = wire.connected
    baseUrl = wire.baseUrl
    api = wire.api
    decisionApi = wire.decisionApi
    audioInput = wire.audioInput
    models = wire.models
    imageModels = wire.imageModels
    modelInfo = wire.modelInfo?.mapValues { limits in
      Limits(contextWindow: limits.contextWindow.map { Double($0) }, maxTokens: limits.maxTokens.map { Double($0) })
    }
    replacedModels = wire.replacedModels?.map { Replaced(from: $0.from, to: $0.to) }
  }

  var isChat: Bool { ["openai", "openai-compatible", "gemini"].contains(kind) }
  var isOpenCodeGo: Bool { kind == "openai-compatible" && baseUrl == ProviderPreset.openCodeGoURL }
  /// Any chat provider (OpenAI, Responses, Chat Completions, or Gemini): its models can be flagged for audio input.
  var takesAudioInput: Bool { isChat }

  static let openAIKnownModels = [
    "gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.1-sol", "gpt-6.1-terra",
    "gpt-6-sol", "gpt-6-astra", "gpt-6-luna", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna",
  ]

  /// One line under the name, as web shows it.
  var summary: String {
    if isOpenCodeGo { return "OpenCode Go · opencode.ai · " + (api == "responses" ? "Responses" : "Chat Completions") }
    switch kind {
    case "gemini": return "Gemini · \(models.count) chat, \(imageModels?.count ?? 0) image models"
    case "openai-compatible": return baseUrl ?? "Custom endpoint"
    case "openai": return "OpenAI · " + (auth == "oauth" ? "ChatGPT" : "API key")
    default: return models.joined(separator: ", ")
    }
  }
}

enum ProviderPreset {
  static let openCodeGoURL = "https://opencode.ai/inference/go/openai/v1"
  static let geminiURL = "https://generativelanguage.googleapis.com/v1beta"
}

extension Workspace {
  /// GET /api/providers.
  func providerConnections() async throws -> [ProviderConnection] {
    try await api.call("providers")["connections"].decoded([ProviderConnection].self)
  }
}

extension Value {
  /// An optional number: null when missing.
  var number: Double? {
    if case .number(let n) = self { return n }
    return nil
  }
}

enum ProviderFormat {
  /// "128K" style token counts for capability labels.
  static func tokens(_ value: Double) -> String {
    if value >= 1_000_000 { return Format.number(value / 1_000_000) + "M" }
    if value >= 1000 { return Format.number((value / 1000).rounded()) + "K" }
    return Format.number(value)
  }

  /// "128K context · 16K output", or nil when nothing is known.
  static func limits(context: Double?, output: Double?) -> String? {
    var parts: [String] = []
    if let context { parts.append(tokens(context) + " context") }
    if let output { parts.append(tokens(output) + " output") }
    return parts.isEmpty ? nil : parts.joined(separator: " · ")
  }

  /// Opens a web page in the person's browser, only over HTTPS (or HTTP on this Mac).
  @MainActor static func open(_ address: String) -> Bool {
    guard let url = URL(string: address), let scheme = url.scheme?.lowercased(), url.host != nil,
      scheme == "https" || (scheme == "http" && ["127.0.0.1", "localhost"].contains(url.host ?? ""))
    else { return false }
    return NSWorkspace.shared.open(url)
  }
}

// MARK: - Tabs

/// Full-width tabs for a settings pane: a title, then a tab rail that falls back to a menu when the window is narrow.
/// A tab mounts on first visit and stays mounted, so its unsaved edits survive switching.
struct ProviderTabsPage<Tab: Hashable, Content: View>: View {
  let title: String
  var lead: String? = nil
  let tabs: [(Tab, String)]
  @Binding var selection: Tab
  @ViewBuilder var content: (Tab) -> Content
  @State private var visited: [Tab] = []

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      VStack(alignment: .leading, spacing: 4) {
        Text(title).font(.title2.bold())
        if let lead { Text(lead).foregroundStyle(Ink.support) }
      }.padding(.horizontal, 20).padding(.top, 16)
      ViewThatFits(in: .horizontal) {
        picker.pickerStyle(.segmented).fixedSize()
        picker.pickerStyle(.menu).fixedSize()
      }
      .labelsHidden().padding(.horizontal, 20).padding(.vertical, 10)
      .frame(maxWidth: .infinity, alignment: .leading)
      Divider()
      ZStack {
        ForEach(tabs, id: \.0) { tab in
          if visited.contains(tab.0) || tab.0 == selection {
            content(tab.0).opacity(tab.0 == selection ? 1 : 0).allowsHitTesting(tab.0 == selection)
              .accessibilityHidden(tab.0 != selection)
          }
        }
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
    .background(Ink.canvas)
    .onChange(of: selection, initial: true) {
      if !visited.contains(selection) { visited.append(selection) }
    }
  }

  private var picker: some View {
    Picker(title, selection: $selection) {
      ForEach(tabs, id: \.0) { tab in Text(tab.1).tag(tab.0) }
    }
  }
}

/// A grouped form for one tab's content.
struct ProviderForm<Content: View>: View {
  @ViewBuilder var content: () -> Content
  var body: some View {
    Form { content() }.formStyle(.grouped).scrollContentBackground(.hidden).background(Ink.canvas)
  }
}

/// A plain-language status line ("Saved", "Found 12 models") or an error.
struct ProviderNotice: View {
  let text: String?
  var body: some View {
    if let text, !text.isEmpty {
      Text(text).foregroundStyle(Ink.support).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
    }
  }
}

/// "Unsaved changes" next to a save button, or the Kit save status.
struct ProviderSaveLine: View {
  let dirty: Bool
  let phase: SaveStatus.Phase
  var body: some View {
    if case .failed = phase {
      SaveStatus(phase: phase)
    } else if dirty, phase != .saving {
      Label("Unsaved changes", systemImage: "circle.fill").labelStyle(.titleAndIcon).font(.callout)
        .foregroundStyle(Ink.attention)
    } else {
      SaveStatus(phase: phase)
    }
  }
}

// MARK: - Model lists

/// Model IDs as a checklist: everything found by a scan plus anything typed, with the chosen ones checked.
/// Capability labels show the limits the provider reported.
struct ProviderModelChecklist: View {
  let title: String
  var help: String? = nil
  @Binding var selected: [String]
  var found: [String] = []
  var info: Value = .null
  var disabled = false
  @State private var entry = ""
  @State private var filter = ""

  var body: some View {
    let all = (selected + found.filter { !selected.contains($0) })
    let shown = filter.isEmpty ? all : all.filter { $0.localizedCaseInsensitiveContains(filter) }
    VStack(alignment: .leading, spacing: 8) {
      HStack {
        Text(title).font(.headline)
        Spacer()
        if !all.isEmpty {
          Text("\(selected.count) of \(all.count) chosen").font(.callout).foregroundStyle(Ink.support)
        }
      }
      if let help { Text(help).font(.callout).foregroundStyle(Ink.support).fixedSize(horizontal: false, vertical: true) }
      if all.count > 8 { SearchField(prompt: "Filter models", text: $filter) }
      if all.isEmpty {
        Text("No models yet.").foregroundStyle(Ink.support)
      } else {
        VStack(alignment: .leading, spacing: 0) {
          ForEach(shown, id: \.self) { model in
            HStack(spacing: 8) {
              Toggle(isOn: Binding(
                get: { selected.contains(model) },
                set: { on in
                  if on { if !selected.contains(model) { selected.append(model) } } else { selected.removeAll { $0 == model } }
                })
              ) {
                Text(model).font(.body.monospaced()).lineLimit(1).truncationMode(.middle)
              }
              .toggleStyle(.checkbox)
              Spacer(minLength: 6)
              if let label = ProviderFormat.limits(
                context: info[model]["contextWindow"].number, output: info[model]["maxTokens"].number)
              {
                Badge(text: label)
              }
            }
            .padding(.vertical, 4)
          }
        }
        .padding(.horizontal, 10).padding(.vertical, 4)
        .background(Ink.inset, in: RoundedRectangle(cornerRadius: 8))
      }
      HStack {
        TextField("Add a model ID", text: $entry).onSubmit(add)
        Button("Add", action: add).disabled(entry.trimmingCharacters(in: .whitespaces).isEmpty)
      }
    }
    .disabled(disabled)
  }

  private func add() {
    let id = entry.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !id.isEmpty else { return }
    if !selected.contains(id) { selected.append(id) }
    entry = ""
  }
}

// MARK: - Order list

/// One row of a provider fallback list.
struct ProviderOrderRow: Identifiable {
  let id: String
  let name: String
  var enabled: Bool
  let configured: Bool
  let status: String
  var configurable = false
}

/// A fallback order: drag a row (or use Move Up and Move Down) to reorder, switch a provider on or off, and open its
/// configuration below the row.
struct ProviderOrderList<Configuration: View>: View {
  let rows: [ProviderOrderRow]
  var firstReady: String?
  var busy = false
  let move: (String, Int) -> Void
  let setEnabled: (String, Bool) -> Void
  @Binding var expanded: String?
  @ViewBuilder var configuration: (String) -> Configuration
  @State private var target: String?

  var body: some View {
    VStack(spacing: 0) {
      ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in
        if index > 0 { Divider() }
        VStack(alignment: .leading, spacing: 8) {
          HStack(spacing: 10) {
            Image(systemName: "line.3.horizontal").foregroundStyle(Ink.support)
              .help("Drag \(row.name) to reorder").accessibilityHidden(true)
            Text("\(index + 1)").font(.callout.monospacedDigit()).foregroundStyle(Ink.support).frame(width: 16)
            VStack(alignment: .leading, spacing: 2) {
              HStack(spacing: 6) {
                Text(row.name).font(.body.weight(.medium))
                  .foregroundStyle(row.configured ? Ink.primary : Ink.support)
                if row.enabled && row.id == firstReady { Badge(text: "First available", tone: .accent) }
              }
              Text(row.status).font(.callout).foregroundStyle(row.status == "Configured" ? Ink.support : Ink.attention)
            }
            Spacer(minLength: 8)
            Toggle("Use \(row.name)", isOn: Binding(get: { row.enabled }, set: { setEnabled(row.id, $0) }))
              .toggleStyle(.switch).labelsHidden().controlSize(.small).help("Use \(row.name)")
            IconButton("Move \(row.name) up", systemImage: "chevron.up") { move(row.id, index - 1) }
              .disabled(busy || index == 0)
            IconButton("Move \(row.name) down", systemImage: "chevron.down") { move(row.id, index + 1) }
              .disabled(busy || index == rows.count - 1)
            if row.configurable {
              IconButton("Configure \(row.name)", systemImage: expanded == row.id ? "gearshape.fill" : "gearshape") {
                expanded = expanded == row.id ? nil : row.id
              }
            } else {
              Color.clear.frame(width: 16, height: 1)
            }
          }
          if expanded == row.id {
            VStack(alignment: .leading, spacing: 8) { configuration(row.id) }
              .padding(.leading, 52).padding(.bottom, 4)
          }
        }
        .padding(.vertical, 8).padding(.horizontal, 6)
        .background(target == row.id ? Ink.selected : Color.clear, in: RoundedRectangle(cornerRadius: 6))
        .contentShape(Rectangle())
        .draggable(row.id)
        .dropDestination(for: String.self) { items, _ in
          guard !busy, let id = items.first, id != row.id, rows.contains(where: { $0.id == id }) else { return false }
          move(id, index)
          return true
        } isTargeted: { over in
          target = over ? row.id : (target == row.id ? nil : target)
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("\(index + 1). \(row.name), \(row.enabled ? "on" : "off"), \(row.status)")
        .accessibilityAction(named: "Move up") { if index > 0 { move(row.id, index - 1) } }
        .accessibilityAction(named: "Move down") { if index < rows.count - 1 { move(row.id, index + 1) } }
      }
    }
  }
}

extension Array where Element: Equatable {
  /// Moves one element to a destination index, as web's fallback lists do.
  func providerMoving(_ element: Element, to destination: Int) -> [Element] {
    guard indices.contains(destination), contains(element) else { return self }
    var next = filter { $0 != element }
    next.insert(element, at: Swift.min(destination, next.count))
    return next
  }
}
