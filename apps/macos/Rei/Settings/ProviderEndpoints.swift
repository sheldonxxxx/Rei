import AppKit
import SwiftUI

/// Settings → Providers → Decision and Transcription: endpoints other services call through the gateway. They never
/// appear in Rei's chat model pickers.
struct ProviderEndpointTab: View {
  enum Kind: String {
    case decision, transcription
    var noun: String { self == .decision ? "decision provider" : "transcription provider" }
  }

  let model: Workspace
  let kind: Kind
  @State private var rows: [ProviderConnection]?
  @State private var loadError: String?
  @State private var editing: ProviderEndpointEditor.Target?
  @State private var removing: ProviderConnection?
  @State private var busy = false
  @State private var error: String?
  @State private var notice: String?

  var body: some View {
    ProviderForm {
      Section {
        HStack(alignment: .firstTextBaseline) {
          Text(lead).foregroundStyle(Ink.support).fixedSize(horizontal: false, vertical: true)
          Spacer()
          Button("Add…", systemImage: "plus") { editing = .add }
            .buttonStyle(.borderedProminent).disabled(rows == nil || busy)
            .help("Add a \(kind.noun)")
        }
        ProviderNotice(text: notice)
      }
      Section(kind == .decision ? "Decision providers" : "Transcription providers") {
        if let rows {
          if rows.isEmpty {
            EmptyState(
              title: kind == .decision ? "No decision providers connected" : "No transcription providers connected",
              systemImage: kind == .decision ? "arrow.triangle.branch" : "waveform")
          }
          ForEach(rows) { row in
            HStack(alignment: .top, spacing: 12) {
              VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                  Text(row.name).font(.body.weight(.medium))
                  if kind == .decision {
                    Badge(text: row.decisionApi == "cloudflare" ? "Cloudflare Workers AI" : "System One")
                  }
                  if !row.connected { Badge(text: "Needs setup", tone: .attention) }
                }
                Text(row.models.joined(separator: ", ")).font(.callout).foregroundStyle(Ink.support)
                  .fixedSize(horizontal: false, vertical: true)
                HStack(spacing: 4) {
                  Text("Provider ID").foregroundStyle(Ink.support)
                  Text(row.id).font(.callout.monospaced()).textSelection(.enabled)
                  IconButton("Copy provider ID", systemImage: "doc.on.doc") {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(row.id, forType: .string)
                  }
                }.font(.callout)
              }
              Spacer(minLength: 8)
              IconButton("Edit \(row.name)", systemImage: "pencil") { editing = .edit(row) }.disabled(busy)
              IconButton("Remove \(row.name)", systemImage: "trash", role: .destructive) { removing = row }
                .disabled(busy)
            }
            .padding(.vertical, 2)
          }
        } else if let loadError {
          FailureState(message: loadError) { Task { await reload() } }
        } else {
          ProgressView().frame(maxWidth: .infinity, minHeight: 80)
        }
        InlineError(message: error)
      }
      if kind == .transcription {
        ProviderVoiceSettings(model: model)
      }
    }
    .sheet(item: $editing) { target in
      ProviderEndpointEditor(model: model, kind: kind, target: target, rows: rows ?? []) { saved in
        editing = nil
        if let saved {
          rows = (rows ?? []).filter { $0.id != saved.id } + [saved]
          notice = "Saved \(saved.name)."
        }
      }
    }
    .confirmDestructive(
      $removing, title: { "Remove \($0.name)?" },
      message: { _ in
        "Services that call this \(kind.noun) through the gateway stop working, and its saved key is removed."
      }, action: "Remove"
    ) { row in Task { await remove(row) } }
    .task { await reload() }
  }

  private var lead: String {
    kind == .decision
      ? "Decision models answer short yes-or-no, choice and score questions for other services."
      : "Speech-to-text models with the OpenAI transcriptions API, for other services that call the gateway. For a chat model that takes audio, such as Gemini, turn on audio input in Settings → Models."
  }

  private func reload() async {
    do {
      rows = try await model.providerConnections().filter { $0.kind == kind.rawValue }
      loadError = nil
    } catch {
      if case ClientError.expired = error { model.report(error) }
      if rows == nil { loadError = error.localizedDescription } else { self.error = error.localizedDescription }
    }
  }

  private func remove(_ row: ProviderConnection) async {
    busy = true
    error = nil
    notice = nil
    defer { busy = false }
    do {
      try await model.api.call("providers/" + row.id.segment, method: "DELETE")
      rows?.removeAll { $0.id == row.id }
      notice = "Removed \(row.name)."
    } catch { self.error = "Couldn’t remove \(row.name): \(error.localizedDescription)" }
  }
}

struct ProviderEndpointEditor: View {
  enum Target: Identifiable {
    case add
    case edit(ProviderConnection)
    var id: String {
      switch self {
      case .add: "add"
      case .edit(let row): row.id
      }
    }
  }

  static let cloudflareModels = ["@cf/cloudflare/clef", "@cf/cloudflare/clef-flash", "@cf/cloudflare/clef-omni"]

  let model: Workspace
  let kind: ProviderEndpointTab.Kind
  let target: Target
  let rows: [ProviderConnection]
  let done: (ProviderConnection?) -> Void

  @State private var name = ""
  @State private var baseURL = ""
  @State private var decisionAPI = "systemone"
  @State private var models: [String] = []
  @State private var found: [String] = []
  @State private var apiKey = ""
  @State private var busy = false
  @State private var error: String?
  @State private var notice: String?
  @State private var loaded = false

  private var current: ProviderConnection? {
    if case .edit(let row) = target { return row }
    return nil
  }
  private var cloudflare: Bool { kind == .decision && decisionAPI == "cloudflare" }
  private var keyRequired: Bool {
    cloudflare && !(current?.decisionApi == "cloudflare" && current?.connected == true)
  }
  private var endpointChanged: Bool {
    guard let current else { return false }
    return current.baseUrl != baseURL || (kind == .decision && current.decisionApi != decisionAPI)
  }

  var body: some View {
    VStack(spacing: 0) {
      HStack {
        Text(current.map { "Edit \($0.name)" } ?? "Add a \(kind.noun)").font(.title3.bold())
        Spacer()
      }.padding(.horizontal, 20).padding(.top, 16)
      Form {
        Section {
          if kind == .decision {
            Picker("Provider", selection: $decisionAPI) {
              Text("System One-compatible endpoint").tag("systemone")
              Text("Cloudflare Workers AI").tag("cloudflare")
            }
            .onChange(of: decisionAPI) { _, next in
              guard loaded else { return }
              baseURL = ""
              apiKey = ""
              models = next == "cloudflare" ? [Self.cloudflareModels[1]] : []
              found = next == "cloudflare" ? Self.cloudflareModels : []
              error = nil
            }
          }
          TextField("Name", text: $name)
          VStack(alignment: .leading, spacing: 4) {
            TextField(cloudflare ? "Workers AI account URL" : "Base URL", text: $baseURL)
            Text(urlHelp).font(.callout).foregroundStyle(Ink.support).fixedSize(horizontal: false, vertical: true)
              .textSelection(.enabled)
          }
          VStack(alignment: .leading, spacing: 4) {
            SecureField(cloudflare ? "API token" : "API key", text: $apiKey,
                        prompt: Text(keyRequired ? "Required" : current != nil && !endpointChanged ? "Saved" : "Optional"))
            if current != nil {
              Text(endpointChanged
                ? "Re-enter the key if the connection uses one: a saved key is not sent to a new address."
                : "Leave blank to keep the saved key.")
                .font(.callout).foregroundStyle(Ink.support)
            }
          }
        }
        Section("Models") {
          if kind == .transcription {
            HStack {
              Button("Test and Scan Models", systemImage: "antenna.radiowaves.left.and.right") { Task { await scan() } }
                .disabled(busy || baseURL.trimmingCharacters(in: .whitespaces).isEmpty)
              if busy { ProgressView().controlSize(.small) }
            }
            ProviderNotice(text: notice)
          }
          ProviderModelChecklist(
            title: "Model IDs",
            help: kind == .transcription
              ? "Scan after entering the address and key, or add model IDs yourself. Keep only speech-to-text models."
              : nil,
            selected: $models, found: found, disabled: busy)
        }
      }
      .formStyle(.grouped).scrollContentBackground(.hidden).disabled(busy)
      Divider()
      HStack {
        InlineError(message: error)
        Spacer()
        Button("Cancel") { done(nil) }.keyboardShortcut(.cancelAction)
        Button(current == nil ? "Save" : "Save Changes") { Task { await save() } }
          .buttonStyle(.borderedProminent).keyboardShortcut(.defaultAction).disabled(busy || !canSave)
      }.padding(16)
    }
    .frame(minWidth: 520, idealWidth: 600, minHeight: 440, idealHeight: 560)
    .background(Ink.canvas)
    .interactiveDismissDisabled(busy)
    .onAppear {
      guard !loaded else { return }
      if let row = current {
        name = row.name
        baseURL = row.baseUrl ?? ""
        decisionAPI = row.decisionApi ?? "systemone"
        models = row.models
        if decisionAPI == "cloudflare" { found = Self.cloudflareModels }
      }
      DispatchQueue.main.async { loaded = true }
    }
  }

  private var urlHelp: String {
    switch (kind, cloudflare) {
    case (.decision, true): "Use https://api.cloudflare.com/client/v4/accounts/<account_id>/ai."
    case (.decision, false): "The address before /systemone, for example https://api.example.com/v1."
    default: "The address before /audio/transcriptions, for example https://api.openai.com/v1."
    }
  }

  private var canSave: Bool {
    let trimmed = name.trimmingCharacters(in: .whitespaces)
    return !trimmed.isEmpty && trimmed.count <= 80 && !baseURL.trimmingCharacters(in: .whitespaces).isEmpty
      && !(keyRequired && apiKey.isEmpty)
  }

  private func scan() async {
    busy = true
    error = nil
    notice = nil
    defer { busy = false }
    var body: Value = ["baseUrl": .string(baseURL.trimmingCharacters(in: .whitespaces))]
    if let id = current?.id { body["id"] = .string(id) }
    if !apiKey.isEmpty { body["apiKey"] = .string(apiKey) }
    do {
      let result = try await model.api.call("providers/scan", method: "POST", body: body)
      found = result["models"].list.map(\.text)
      models = found
      notice = found.isEmpty
        ? "Connected, but no models were listed."
        : "Connected. Found \(found.count) models. Keep only the speech-to-text models before saving."
    } catch { self.error = "Couldn’t connect: \(error.localizedDescription)" }
  }

  private func save() async {
    guard !models.isEmpty else {
      error = "Add at least one model ID."
      return
    }
    busy = true
    error = nil
    defer { busy = false }
    var body: Value = [
      "name": .string(name.trimmingCharacters(in: .whitespaces)), "kind": .string(kind.rawValue),
      "baseUrl": .string(baseURL.trimmingCharacters(in: .whitespaces)), "models": .array(models.map(Value.string)),
    ]
    if kind == .decision { body["decisionApi"] = .string(decisionAPI) }
    if let id = current?.id { body["id"] = .string(id) }
    if !apiKey.isEmpty { body["apiKey"] = .string(apiKey) }
    do {
      let saved = try await model.api.call("providers", method: "POST", body: body).decoded(ProviderConnection.self)
      done(saved)
    } catch { self.error = error.localizedDescription }
  }
}
