import SwiftUI

/// Settings → Providers → Chat: the model providers Rei can chat with, and a guided editor to connect one.
struct ProviderChatTab: View {
  let model: Workspace
  /// A provider id to open in the editor (from the Images tab).
  @Binding var editRequest: String?
  @State private var rows: [ProviderConnection]?
  @State private var loadError: String?
  @State private var editing: ProviderChatEditor.Target?
  @State private var removing: ProviderConnection?
  @State private var busy = false
  @State private var error: String?
  @State private var notice: String?
  @State private var oauth: ProviderOpenAISignIn

  init(model: Workspace, editRequest: Binding<String?>) {
    self.model = model
    _editRequest = editRequest
    _oauth = State(initialValue: ProviderOpenAISignIn(model: model))
  }

  var body: some View {
    ProviderForm {
      Section {
        HStack(alignment: .firstTextBaseline) {
          Text("Connect a provider, then choose models in Settings → Models.").foregroundStyle(Ink.support)
          Spacer()
          Button("Add Provider…", systemImage: "plus") { editing = .add }
            .buttonStyle(.borderedProminent).disabled(rows == nil || busy)
        }
      }
      if oauth.pending && editing == nil {
        Section("ChatGPT sign-in") { ProviderOAuthPanel(oauth: oauth) }
      }
      if oauth.connected && editing == nil {
        Section {
          HStack {
            Label("Signed in to ChatGPT. OpenAI is connected.", systemImage: "checkmark.circle")
            Spacer()
            Button("Choose Models") { AppModel.shared.settings = .models }
            IconButton("Dismiss", systemImage: "xmark") { oauth.connected = false }
          }
        }
      }
      if let notice {
        Section {
          HStack(alignment: .top) {
            Label(notice, systemImage: "info.circle").fixedSize(horizontal: false, vertical: true)
            Spacer()
            Button("Choose Models") { AppModel.shared.settings = .models }
            IconButton("Dismiss", systemImage: "xmark") { self.notice = nil }
          }
        }
      }
      Section("Connected providers") {
        if let rows {
          if rows.isEmpty {
            EmptyState(
              title: "No providers connected yet", systemImage: "key",
              message: "Add OpenAI, OpenCode Go, Gemini or your own OpenAI-compatible endpoint.")
          }
          ForEach(rows) { row in
            HStack(spacing: 12) {
              Image(systemName: icon(row)).foregroundStyle(Ink.accent).frame(width: 20)
              VStack(alignment: .leading, spacing: 2) {
                Text(row.name).font(.body.weight(.medium)).lineLimit(1)
                Text(row.summary).font(.callout).foregroundStyle(Ink.support).lineLimit(1).truncationMode(.middle)
              }
              Spacer(minLength: 8)
              Badge(
                text: row.connected ? "Connected" : "Needs setup", tone: row.connected ? .success : .attention,
                systemImage: row.connected ? "checkmark" : "exclamationmark.circle")
              IconButton("Edit \(row.name)", systemImage: "pencil") { editing = .edit(row) }.disabled(busy)
              IconButton("Remove \(row.name)", systemImage: "trash", role: .destructive) { removing = row }
                .disabled(busy)
            }
            .padding(.vertical, 2)
            .contextMenu {
              Button("Edit…") { editing = .edit(row) }
              Button("Remove…", role: .destructive) { removing = row }
            }
          }
        } else if let loadError {
          FailureState(message: loadError) { Task { await reload() } }
        } else {
          ProgressView("Loading providers…").frame(maxWidth: .infinity, minHeight: 80)
        }
        InlineError(message: error)
      }
    }
    .sheet(item: $editing) { target in
      ProviderChatEditor(model: model, target: target, oauth: oauth) { saved in
        editing = nil
        if let saved {
          if let replaced = saved.replacedModels, let to = replaced.first?.to, !replaced.isEmpty {
            let from = replaced.map(\.from).joined(separator: ", ")
            notice =
              "\(from) \(replaced.count == 1 ? "was" : "were") removed from the list, so agents and defaults that used \(replaced.count == 1 ? "it" : "them") now use \(to)."
          } else {
            notice = "Saved \(saved.name). Choose which of its models Rei uses in Settings → Models."
          }
          Task { await reload() }
        }
      }
    }
    .confirmDestructive(
      $removing, title: { "Remove \($0.name)?" },
      message: { _ in
        "Rei stops using this provider’s models and its saved credentials are removed. Agents and defaults that use them need another model."
      }, action: "Remove"
    ) { row in Task { await remove(row) } }
    .task {
      oauth.settled = { await reload() }
      oauth.attach()
      await reload()
    }
    .onDisappear { oauth.detach() }
    .onChange(of: rows) { openRequested() }
    .onChange(of: editRequest) { openRequested() }
  }

  private func icon(_ row: ProviderConnection) -> String {
    switch row.kind {
    case "openai": "sparkles"
    case "gemini": "diamond"
    default: row.isOpenCodeGo ? "chevron.left.forwardslash.chevron.right" : "server.rack"
    }
  }

  private func openRequested() {
    guard let id = editRequest, let row = rows?.first(where: { $0.id == id }) else { return }
    editRequest = nil
    editing = .edit(row)
  }

  private func reload() async {
    do {
      rows = try await model.providerConnections().filter(\.isChat)
      loadError = nil
    } catch {
      if case ClientError.expired = error { model.report(error) }
      if rows == nil { loadError = error.localizedDescription } else { self.error = error.localizedDescription }
    }
  }

  private func remove(_ row: ProviderConnection) async {
    busy = true
    error = nil
    defer { busy = false }
    do {
      try await model.api.call("providers/" + row.id.segment, method: "DELETE")
      notice = nil
      await reload()
    } catch { self.error = "Couldn’t remove \(row.name): \(error.localizedDescription)" }
  }
}

/// The guided editor: choose a provider, connect the account, find its models, save.
struct ProviderChatEditor: View {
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

  enum Choice: String, CaseIterable, Identifiable {
    case openai, openCodeGo = "opencode-go", gemini, custom = "openai-compatible"
    var id: String { rawValue }
    var title: String {
      switch self {
      case .openai: "OpenAI"
      case .openCodeGo: "OpenCode Go"
      case .gemini: "Gemini"
      case .custom: "Custom endpoint"
      }
    }
    var detail: String {
      switch self {
      case .openai: "Your ChatGPT subscription or an OpenAI API key."
      case .openCodeGo: "OpenCode Go’s coding models with an OpenCode Go key."
      case .gemini: "One Google AI Studio key for chat, audio input and images."
      case .custom: "Any OpenAI-compatible server, such as a local model."
      }
    }
    var icon: String {
      switch self {
      case .openai: "sparkles"
      case .openCodeGo: "chevron.left.forwardslash.chevron.right"
      case .gemini: "diamond"
      case .custom: "server.rack"
      }
    }
    var kind: String { self == .openCodeGo ? "openai-compatible" : rawValue }
    var defaultName: String { self == .custom ? "My endpoint" : title }
  }

  let model: Workspace
  let target: Target
  let oauth: ProviderOpenAISignIn
  let done: (ProviderConnection?) -> Void

  @State private var choice: Choice = .openai
  @State private var name = "OpenAI"
  @State private var auth = "oauth"
  @State private var baseURL = ""
  @State private var endpointAPI = "chat"
  @State private var apiKey = ""
  @State private var models: [String] = []
  @State private var found: [String] = []
  @State private var imageModels: [String] = []
  @State private var foundImages: [String] = []
  @State private var otherModels: [String] = []
  @State private var modelInfo: Value = .null
  @State private var scanResult: String?
  @State private var busy = false
  @State private var error: String?
  @State private var loaded = false

  private var editing: ProviderConnection? {
    if case .edit(let row) = target { return row }
    return nil
  }
  private var kind: String { choice.kind }
  private var usesOAuth: Bool { kind == "openai" && auth == "oauth" }
  private var keyRequired: Bool {
    (kind != "openai-compatible" || choice == .openCodeGo) && (editing == nil || editing?.auth != "api_key")
  }

  var body: some View {
    VStack(spacing: 0) {
      HStack {
        Text(editing.map { "Edit \($0.name)" } ?? "Add a provider").font(.title3.bold())
        Spacer()
      }.padding(.horizontal, 20).padding(.top, 16).padding(.bottom, 4)
      Form {
        Section {
          if editing == nil {
            VStack(spacing: 6) {
              ForEach(Choice.allCases) { option in
                ObjectRow(
                  systemImage: option.icon, title: option.title, subtitle: option.detail, selected: option == choice,
                  action: { if !busy { choose(option) } }
                ) {
                  if option == choice { Image(systemName: "checkmark").foregroundStyle(Ink.accent) }
                }
                .accessibilityAddTraits(option == choice ? .isSelected : [])
              }
            }
          } else {
            LabeledContent("Provider", value: choice.title)
          }
          TextField("Name", text: $name).disabled(busy)
        } header: {
          ProviderStepHeader(number: 1, title: "Choose a provider")
        }
        Section {
          connect
        } header: {
          ProviderStepHeader(number: 2, title: "Connect your account")
        }
        if kind == "openai-compatible" || kind == "gemini" {
          Section {
            findModels
          } header: {
            ProviderStepHeader(number: 3, title: "Find your models")
          } footer: {
            if kind == "openai-compatible" {
              Text("Requests use \(endpointAPI == "responses" ? "Responses" : "Chat Completions").")
                .foregroundStyle(Ink.support)
            }
          }
        }
      }
      .formStyle(.grouped).scrollContentBackground(.hidden)
      Divider()
      HStack {
        InlineError(message: error)
        Spacer()
        if busy { ProgressView().controlSize(.small) }
        Button(usesOAuth ? "Close" : "Cancel") { done(nil) }.keyboardShortcut(.cancelAction)
        if !usesOAuth {
          Button(editing == nil ? "Save Connection" : "Save Changes") { Task { await save() } }
            .buttonStyle(.borderedProminent).keyboardShortcut(.defaultAction).disabled(busy || !canSave)
        }
      }.padding(16)
    }
    .frame(minWidth: 540, idealWidth: 620, minHeight: 480, idealHeight: 640)
    .background(Ink.canvas)
    .interactiveDismissDisabled(busy)
    .onAppear(perform: load)
  }

  // MARK: Steps

  @ViewBuilder private var connect: some View {
    Text(connectHelp).foregroundStyle(Ink.support).fixedSize(horizontal: false, vertical: true)
    if kind == "openai" {
      Picker("Sign-in method", selection: $auth) {
        Text("ChatGPT subscription").tag("oauth")
        Text("OpenAI API key").tag("api_key")
      }.pickerStyle(.segmented).disabled(busy)
    }
    if usesOAuth {
      if oauth.pending {
        ProviderOAuthPanel(oauth: oauth)
      } else if oauth.connected {
        Label("Signed in. OpenAI is connected; close this and choose models in Settings → Models.",
              systemImage: "checkmark.circle")
          .fixedSize(horizontal: false, vertical: true)
      } else {
        VStack(alignment: .leading, spacing: 10) {
          ProviderNumberedStep(number: 1, title: "Sign in to ChatGPT", text: "Continue opens ChatGPT in your browser. Sign in there.")
          ProviderNumberedStep(
            number: 2, title: "Copy the return address",
            text: "If the last page can’t connect, copy its full address from the address bar, including the question mark and everything after it.")
          ProviderNumberedStep(
            number: 3, title: "Return to Rei",
            text: "Choose Paste Return Address, paste it, then Finish Sign-in. If sign-in returns on its own, Rei finishes connecting in the background.")
          HStack {
            Button("Continue to ChatGPT") { Task { await oauth.start() } }
              .buttonStyle(.borderedProminent).disabled(oauth.busy || busy)
            if oauth.busy { ProgressView().controlSize(.small) }
          }
          InlineError(message: oauth.error)
        }
      }
    }
    if kind == "openai-compatible" {
      VStack(alignment: .leading, spacing: 4) {
        TextField("Base URL", text: $baseURL, prompt: Text("https://api.example.com/v1"))
          .disabled(busy || choice == .openCodeGo)
        Text(choice == .openCodeGo
          ? "OpenCode Go’s fixed endpoint. Requests go to /chat/completions or /responses."
          : "An HTTP or HTTPS address without credentials, query or fragment.")
          .font(.callout).foregroundStyle(Ink.support)
      }
      VStack(alignment: .leading, spacing: 4) {
        Picker("API", selection: $endpointAPI) {
          Text("Chat Completions").tag("chat")
          Text("Responses").tag("responses")
        }.disabled(busy)
        Text(choice == .openCodeGo
          ? "Go’s open models use Chat Completions; its GPT models use Responses."
          : "Most OpenAI-compatible servers use Chat Completions. Choose Responses only if the endpoint supports /responses.")
          .font(.callout).foregroundStyle(Ink.support).fixedSize(horizontal: false, vertical: true)
      }
    }
    if !usesOAuth {
      VStack(alignment: .leading, spacing: 4) {
        SecureField(keyLabel, text: $apiKey, prompt: Text(editing?.auth == "api_key" ? "Saved" : keyRequired ? "Required" : "Optional"))
          .disabled(busy)
        if editing?.auth == "api_key" {
          Text("Leave blank to keep the current key.").font(.callout).foregroundStyle(Ink.support)
        } else if editing?.auth == "oauth" && kind == "openai" {
          Text("Enter an API key to switch from ChatGPT sign-in.").font(.callout).foregroundStyle(Ink.support)
        }
      }
    }
  }

  @ViewBuilder private var findModels: some View {
    HStack {
      Button("Test and Scan Models", systemImage: "antenna.radiowaves.left.and.right") { Task { await scan() } }
        .disabled(busy || !canScan)
        .help("Connects with these details and lists the models the provider offers. Nothing is saved.")
      if busy { ProgressView().controlSize(.small) }
    }
    ProviderNotice(text: scanResult)
    if kind == "gemini" {
      ProviderModelChecklist(
        title: "Chat models", help: "Used for chat and, where you turn it on, audio input.", selected: $models,
        found: found, info: modelInfo, disabled: busy)
      ProviderModelChecklist(
        title: "Image models", help: "Choose which one agents use in Providers → Images.", selected: $imageModels,
        found: foundImages, info: modelInfo, disabled: busy)
      if !otherModels.isEmpty {
        Text("Also reachable with this key, but not used by Rei: \(otherModels.joined(separator: ", ")). Add an ID above to use it anyway.")
          .font(.callout).foregroundStyle(Ink.support).fixedSize(horizontal: false, vertical: true)
      }
    } else {
      ProviderModelChecklist(
        title: "Models", help: "Scan after entering the address and key, or add model IDs yourself.",
        selected: $models, found: found, info: modelInfo, disabled: busy)
    }
  }

  private var connectHelp: String {
    switch choice {
    case .openai: "Use an OpenAI API key or sign in with your ChatGPT subscription."
    case .openCodeGo: "Paste your OpenCode Go API key, then choose the API your models use."
    case .gemini: "Paste a Google AI Studio API key. One key serves chat, audio input and images."
    case .custom: "Enter your endpoint address and API key, if it needs one."
    }
  }

  private var keyLabel: String {
    switch choice {
    case .openai: "OpenAI API key"
    case .openCodeGo: "OpenCode Go API key"
    case .gemini: "AI Studio API key"
    case .custom: "API key"
    }
  }

  private var canScan: Bool {
    kind == "gemini" ? !apiKey.isEmpty || editing != nil : !baseURL.trimmingCharacters(in: .whitespaces).isEmpty
  }

  private var canSave: Bool {
    let trimmed = name.trimmingCharacters(in: .whitespaces)
    guard !trimmed.isEmpty, trimmed.count <= 80 else { return false }
    if keyRequired && apiKey.isEmpty { return false }
    if kind == "openai-compatible" && baseURL.trimmingCharacters(in: .whitespaces).isEmpty { return false }
    return true
  }

  // MARK: Actions

  private func load() {
    guard !loaded else { return }
    loaded = true
    guard let row = editing else {
      choose(.openai)
      oauth.connected = false
      return
    }
    choice = row.isOpenCodeGo ? .openCodeGo : Choice(rawValue: row.kind) ?? .custom
    name = row.name
    auth = row.auth
    baseURL = row.baseUrl ?? ""
    endpointAPI = row.api ?? "chat"
    models = row.models
    imageModels = row.imageModels ?? []
  }

  private func choose(_ next: Choice) {
    choice = next
    auth = next == .openai ? "oauth" : "api_key"
    name = next.defaultName
    apiKey = ""
    baseURL = next == .openCodeGo ? ProviderPreset.openCodeGoURL : next == .gemini ? ProviderPreset.geminiURL : ""
    endpointAPI = "chat"
    models = []
    found = []
    imageModels = []
    foundImages = []
    otherModels = []
    modelInfo = .null
    scanResult = nil
    error = nil
  }

  private func scan() async {
    busy = true
    error = nil
    scanResult = nil
    defer { busy = false }
    var body: Value = ["baseUrl": .string(baseURL.trimmingCharacters(in: .whitespaces))]
    if let id = editing?.id { body["id"] = .string(id) }
    if !apiKey.isEmpty { body["apiKey"] = .string(apiKey) }
    if kind == "gemini" { body["kind"] = "gemini" }
    do {
      let result = try await model.api.call("providers/scan", method: "POST", body: body)
      let chat = result["models"].list.map(\.text)
      found = chat
      models = chat
      modelInfo = result["modelInfo"]
      var count = chat.count
      if kind == "gemini" {
        foundImages = result["imageModels"].list.map(\.text)
        imageModels = foundImages
        otherModels = result["otherModels"].list.map(\.text)
        count += foundImages.count
      }
      scanResult = count > 0
        ? "Connected. Found \(count) model\(count == 1 ? "" : "s"). Uncheck any you don’t want before saving."
        : "Connected, but the provider listed no models. Add model IDs yourself."
    } catch {
      self.error = "Couldn’t connect: \(error.localizedDescription)"
    }
  }

  private func save() async {
    guard canSave else { return }
    busy = true
    error = nil
    defer { busy = false }
    var body: Value = ["name": .string(name.trimmingCharacters(in: .whitespaces)), "kind": .string(kind)]
    if let id = editing?.id { body["id"] = .string(id) }
    if kind == "openai" { body["auth"] = .string(auth) }
    if !apiKey.isEmpty { body["apiKey"] = .string(apiKey) }
    if kind == "openai-compatible" {
      body["baseUrl"] = .string(baseURL.trimmingCharacters(in: .whitespaces))
      body["api"] = .string(endpointAPI)
      body["models"] = .array(models.map(Value.string))
      if modelInfo != .null { body["modelInfo"] = modelInfo }
    }
    if kind == "gemini" {
      body["baseUrl"] = .string(baseURL)
      body["models"] = .array(models.map(Value.string))
      body["imageModels"] = .array(imageModels.map(Value.string))
      if modelInfo != .null { body["modelInfo"] = modelInfo }
    }
    do {
      let saved = try await model.api.call("providers", method: "POST", body: body).decoded(ProviderConnection.self)
      apiKey = ""
      done(saved)
    } catch {
      self.error = error.localizedDescription
    }
  }
}

/// "① Choose a provider": a numbered step title for guided editors.
struct ProviderStepHeader: View {
  let number: Int
  let title: String
  var body: some View {
    HStack(spacing: 8) {
      Text("\(number)").font(.caption.bold()).foregroundStyle(Ink.accent)
        .frame(width: 20, height: 20).background(Ink.accent.opacity(0.14), in: Circle())
      Text(title).font(.headline).foregroundStyle(Ink.primary)
    }
    .accessibilityElement(children: .combine).accessibilityLabel("Step \(number): \(title)")
  }
}

struct ProviderNumberedStep: View {
  let number: Int
  let title: String
  let text: String
  var body: some View {
    HStack(alignment: .top, spacing: 10) {
      Text("\(number)").font(.caption.bold()).foregroundStyle(Ink.accent)
        .frame(width: 20, height: 20).background(Ink.accent.opacity(0.14), in: Circle())
      VStack(alignment: .leading, spacing: 2) {
        Text(title).font(.body.weight(.medium))
        Text(text).font(.callout).foregroundStyle(Ink.support).fixedSize(horizontal: false, vertical: true)
      }
    }
    .accessibilityElement(children: .combine)
  }
}
