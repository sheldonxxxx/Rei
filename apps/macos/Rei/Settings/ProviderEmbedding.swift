import SwiftUI

/// Settings → Providers → Embeddings: the service that turns text into vectors for meaning search. Save is allowed only
/// for values that passed Test Connection; any edit clears the check.
struct ProviderEmbeddingTab: View {
  let model: Workspace

  private static let omlxProfile: Value = [
    "id": "mlx-community/embeddinggemma-2-6bit",
    "repository": "mlx-community/embeddinggemma-2-6bit",
    "revision": "a61f0b6dcee35cf68475e91b8b28ed830057d7c4",
    "quant": "affine-6bit-g64-bf16",
    "dims": .number(768),
    "pooling": "mean",
    "docTemplate": .string("title: none | text: ${t}"),
    "queryTemplate": .string("task: search result | query: ${q}"),
    "maxInputTokens": .number(2048),
    "contextTokens": .number(2048),
  ]

  @State private var loaded = false
  @State private var loadError: String?
  @State private var provider = "off"
  @State private var baseURL = ""
  @State private var apiModel = ""
  @State private var profile: Value = .null
  @State private var docTemplate = "${t}"
  @State private var queryTemplate = "${q}"
  @State private var contextTokens = "512"
  @State private var key = ""
  @State private var busy = false
  @State private var error: String?
  @State private var phase: SaveStatus.Phase = .idle
  @State private var verified = false
  @State private var dims: Int?
  @State private var attempt = 0

  var body: some View {
    ProviderForm {
      if !loaded {
        Section {
          if let loadError {
            FailureState(message: loadError) { attempt += 1 }
          } else {
            ProgressView("Loading embedding settings…").frame(maxWidth: .infinity, minHeight: 80)
          }
        }
      } else {
        Section {
          Picker("Embedding provider", selection: edit($provider)) {
            Text("Off · keyword search").tag("off")
            Text("oMLX").tag("omlx")
            Text("OpenAI-compatible API").tag("openai")
          }
          .onChange(of: provider) { _, next in
            if next == "omlx" {
              apiModel = Self.omlxProfile["id"].text
              if baseURL.isEmpty { baseURL = "http://host.docker.internal:18000" }
            }
          }
          if provider != "off" {
            TextField("Embedding URL", text: edit($baseURL), prompt: Text("https://api.example.com"))
            TextField("Embedding model ID", text: edit($apiModel))
            SecureField("Embedding API key", text: edit($key), prompt: Text("Optional. Leave blank to keep the key for this URL"))
          }
        } footer: {
          Text(provider == "off"
            ? "Off, Rei finds knowledge and chats by keywords only."
            : "Rei uses this service to find knowledge and chats by meaning as well as keywords.")
            .foregroundStyle(Ink.support)
        }
        if provider == "openai" {
          Section {
            DisclosureGroup("Advanced") {
              VStack(alignment: .leading, spacing: 10) {
                LabeledContent("Text limit") {
                  HStack {
                    TextField("Text limit", text: edit($contextTokens)).labelsHidden().frame(width: 90)
                      .multilineTextAlignment(.trailing)
                    Text("tokens").foregroundStyle(Ink.support)
                  }
                }
                Text("Conservative default: 512. Increase it if your model supports longer inputs.")
                  .font(.callout).foregroundStyle(Ink.support)
                TextField("Document template", text: edit($docTemplate), axis: .vertical)
                TextField("Search template", text: edit($queryTemplate), axis: .vertical)
                Text("Keep the text placeholders. Change templates only if your model requires them.")
                  .font(.callout).foregroundStyle(Ink.support)
              }.padding(.top, 6)
            }
          }
        }
        Section {
          if verified {
            Label(
              dims.map { "Connection verified · \($0) dimensions detected" } ?? "Connection verified",
              systemImage: "checkmark.circle")
          } else if provider != "off" && error == nil {
            Text("Test the connection with these values before saving.").foregroundStyle(Ink.support)
          }
          InlineError(message: error)
          HStack {
            SaveStatus(phase: phase)
            Spacer()
            if busy { ProgressView().controlSize(.small) }
            if provider != "off" {
              Button("Test Connection") { Task { await test() } }
                .disabled(busy || baseURL.isEmpty || apiModel.trimmingCharacters(in: .whitespaces).isEmpty)
            }
            Button("Save") { Task { await save() } }
              .buttonStyle(.borderedProminent).disabled(busy || (provider != "off" && !verified))
          }
        }
      }
    }
    .disabled(busy && loaded)
    .task(id: attempt) { await load() }
  }

  /// A binding that clears the connection check when the value changes.
  private func edit<T: Equatable>(_ binding: Binding<T>) -> Binding<T> {
    Binding(
      get: { binding.wrappedValue },
      set: { value in
        guard value != binding.wrappedValue else { return }
        binding.wrappedValue = value
        profile = .null
        verified = false
        dims = nil
        if phase != .saving { phase = .idle }
      })
  }

  /// Checks the reply against the contract's EmbeddingSetupSettings, and keeps the profile as sent, to send it back unchanged.
  private func apply(_ value: Value) throws {
    let setup = try value.decoded(APIModels.EmbeddingSetupSettings.self)
    provider = setup.provider.isEmpty ? "off" : setup.provider
    baseURL = setup.baseUrl
    apiModel = setup.apiModel
    profile = value["profile"]
    let doc = setup.profile?.docTemplate ?? ""
    let query = setup.profile?.queryTemplate ?? ""
    docTemplate = doc.isEmpty ? "${t}" : doc
    queryTemplate = query.isEmpty ? "${q}" : query
    contextTokens = setup.profile.map { String($0.contextTokens) } ?? "512"
  }

  private func load() async {
    loadError = nil
    do {
      try apply(try await model.api.call("embedding/setup"))
      loaded = true
    } catch { loadError = error.localizedDescription }
  }

  private func formValues() throws -> Value {
    var body: Value = [
      "provider": .string(provider), "baseUrl": .string(baseURL), "apiModel": .string(apiModel),
      "profile": provider == "off" ? .null : provider == "omlx" ? Self.omlxProfile : profile,
    ]
    if provider == "openai" {
      guard let tokens = Int(contextTokens.trimmingCharacters(in: .whitespaces)), tokens >= 1 else {
        throw ClientError.server("The text limit must be a whole number above 0.")
      }
      body["advanced"] = [
        "docTemplate": .string(docTemplate), "queryTemplate": .string(queryTemplate),
        "contextTokens": .number(Double(tokens)),
      ]
    }
    if !key.isEmpty { body["apiKey"] = .string(key) }
    return body
  }

  private func test() async {
    busy = true
    error = nil
    verified = false
    dims = nil
    defer { busy = false }
    do {
      let result = try await model.api.call("embedding/check", method: "POST", body: try formValues())
      dims = result["dims"] == .null ? nil : Int(result["dims"].numeric)
      verified = true
    } catch { self.error = error.localizedDescription }
  }

  private func save() async {
    guard provider == "off" || verified else { return }
    busy = true
    error = nil
    phase = .saving
    defer { busy = false }
    do {
      let result = try await model.api.call("embedding/setup", method: "POST", body: try formValues())
      try apply(result)
      key = ""
      verified = provider != "off"
      phase = .saved
    } catch {
      phase = .failed(error.localizedDescription)
    }
  }
}
