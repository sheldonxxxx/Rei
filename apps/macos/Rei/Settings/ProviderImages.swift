import AppKit
import SwiftUI

/// Settings → Providers → Images: the image providers (Codex Images and Gemini), then which model agents use and its
/// default options.
struct ProviderImagesTab: View {
  let model: Workspace
  /// Opens a chat provider's editor under the Chat tab.
  let editProvider: (String) -> Void

  var body: some View {
    ProviderForm {
      ProviderCodexImages(model: model)
      ProviderGeminiImages(model: model, editProvider: editProvider)
      ProviderImageModels(model: model)
    }
  }
}

/// Codex Images: a separate ChatGPT sign-in with a device code. The gateway holds the attempt; a sheet shows the code
/// and waits for approval.
private struct ProviderCodexImages: View {
  let model: Workspace
  @State private var status: Value?
  @State private var busy = false
  @State private var error: String?
  /// What the last look at the status said. The next look that works clears it.
  @State private var statusError: String?
  @State private var signingOut = false
  @State private var attempt = 0

  var body: some View {
    Section {
      if let status {
        if !status["enabled"].flag {
          Text("Codex Images needs the gateway, which this installation doesn’t have connected.")
            .foregroundStyle(Ink.support)
        } else {
          HStack {
            Text("ChatGPT account for images")
            Spacer()
            Badge(
              text: status["signedIn"].flag ? "Signed in" : "Needs sign-in",
              tone: status["signedIn"].flag ? .success : .attention,
              systemImage: status["signedIn"].flag ? "checkmark" : nil)
          }
          HStack {
            if status["signedIn"].flag {
              Button("Sign In Again") { Task { await run { try await start() } } }
              Button("Sign Out…", role: .destructive) { signingOut = true }
            } else {
              Button("Sign In to Codex Images") { Task { await run { try await start() } } }
                .buttonStyle(.borderedProminent)
            }
            if busy { ProgressView().controlSize(.small) }
          }
          .disabled(busy || status["pending"].flag)
          Text("Your ChatGPT account must allow device-code sign-in (ChatGPT → Settings → Security).")
            .font(.callout).foregroundStyle(Ink.support)
        }
      } else if problem == nil {
        ProgressView("Loading Codex Images…").frame(maxWidth: .infinity, minHeight: 60)
      }
      InlineError(message: problem)
      if status == nil, problem != nil { Button("Try Again") { attempt += 1 } }
    } header: {
      VStack(alignment: .leading, spacing: 2) {
        Text("OpenAI").font(.headline).foregroundStyle(Ink.primary)
        Text("Codex Images makes and edits images with gpt-image-2 through a separate ChatGPT sign-in. It counts toward your Codex usage. Chat and search keep using the OpenAI connection.")
          .foregroundStyle(Ink.support).fixedSize(horizontal: false, vertical: true)
      }
    }
    .task(id: attempt) { await refresh() }
    .task(id: status?["pending"].flag == true) {
      guard status?["pending"].flag == true else { return }
      while !Task.isCancelled {
        try? await Task.sleep(for: .seconds(2))
        if Task.isCancelled { return }
        await refresh()
      }
    }
    .sheet(isPresented: Binding(
      get: { status?["pending"].flag == true && !(status?["userCode"].text ?? "").isEmpty }, set: { _ in })
    ) {
      ProviderDeviceCodeSheet(
        code: status?["userCode"].text ?? "", page: status?["verificationUrl"].text ?? "", busy: busy, error: problem
      ) {
        Task { await run { try await model.api.call("providers/codex-images/signin", method: "DELETE") } }
      }
    }
    .confirmDestructive(
      Binding(get: { signingOut ? true : nil }, set: { signingOut = $0 ?? false }),
      title: { _ in "Sign out of Codex Images?" },
      message: { _ in "Agents can’t make images with Codex until you sign in again. The OpenAI chat connection is not affected." },
      action: "Sign Out"
    ) { _ in
      Task { await run { try await model.api.call("providers/codex-images/credential", method: "DELETE") } }
    }
  }

  private var problem: String? { error ?? statusError }

  private func start() async throws {
    try await model.api.call("providers/codex-images/signin", method: "POST", body: [:])
  }

  private func run(_ action: () async throws -> Void) async {
    busy = true
    error = nil
    defer { busy = false }
    do {
      try await action()
      await refresh()
    } catch { self.error = error.localizedDescription }
  }

  private func refresh() async {
    do {
      let next = try await model.api.call("providers/codex-images")
      status = next
      statusError = next["error"].text.isEmpty ? nil : next["error"].text
    } catch {
      if Task.isCancelled { return }
      if case ClientError.expired = error { model.report(error) }
      statusError = error.localizedDescription
    }
  }
}

private struct ProviderDeviceCodeSheet: View {
  let code: String
  let page: String
  let busy: Bool
  let error: String?
  let cancel: () -> Void
  @State private var copied = false

  var body: some View {
    VStack(spacing: 16) {
      Text("Sign in to Codex Images").font(.title3.bold())
      Text("Open the OpenAI page, then enter this code there. Rei finishes sign-in once you approve it.")
        .multilineTextAlignment(.center).foregroundStyle(Ink.support).fixedSize(horizontal: false, vertical: true)
      HStack(spacing: 10) {
        Text(code).font(.system(.title, design: .monospaced).weight(.semibold)).tracking(4)
          .textSelection(.enabled).padding(.horizontal, 16).padding(.vertical, 10)
          .background(Ink.inset, in: RoundedRectangle(cornerRadius: 12))
          .accessibilityLabel("Device code \(code)")
        IconButton(copied ? "Copied" : "Copy code", systemImage: copied ? "checkmark" : "doc.on.doc") {
          NSPasteboard.general.clearContents()
          NSPasteboard.general.setString(code, forType: .string)
          copied = true
        }
      }
      HStack(spacing: 6) {
        ProgressView().controlSize(.small)
        Text("Waiting for approval…").foregroundStyle(Ink.support)
      }
      InlineError(message: error)
      HStack {
        Button("Cancel Sign-in", action: cancel).keyboardShortcut(.cancelAction).disabled(busy)
        Spacer()
        Button("Open OpenAI Page") { _ = ProviderFormat.open(page) }
          .buttonStyle(.borderedProminent).keyboardShortcut(.defaultAction)
      }
    }
    .padding(24).frame(width: 440).background(Ink.canvas)
  }
}

/// Each Gemini provider's image models, with a real (billed) check that shows the image it made.
private struct ProviderGeminiImages: View {
  let model: Workspace
  let editProvider: (String) -> Void
  @State private var rows: [ProviderConnection]?
  @State private var error: String?
  @State private var checking: String?
  @State private var results: [String: (ok: Bool, message: String, image: NSImage?)] = [:]
  @State private var attempt = 0

  var body: some View {
    Section {
      if let rows {
        if rows.isEmpty {
          HStack {
            Text("No Gemini provider yet.").foregroundStyle(Ink.support)
            Spacer()
            Button("Add One Under Chat") { editProvider("") }
          }
        }
        ForEach(rows) { row in
          VStack(alignment: .leading, spacing: 8) {
            HStack {
              Text(row.name).font(.body.weight(.medium))
              Spacer()
              Button("Edit Provider…") { editProvider(row.id) }
            }
            let images = row.imageModels ?? []
            if images.isEmpty {
              Text("No image models. Scan or add them in the provider editor.").foregroundStyle(Ink.support)
            }
            ForEach(images, id: \.self) { image in
              let key = row.id + "/" + image
              VStack(alignment: .leading, spacing: 6) {
                HStack {
                  Text(image).font(.body.monospaced()).lineLimit(1).truncationMode(.middle)
                  Spacer()
                  if checking == key { ProgressView().controlSize(.small) }
                  Button(checking == key ? "Checking…" : "Check Image") { Task { await check(row, image) } }
                    .disabled(checking != nil)
                    .help("Makes one real 1K image, which Google bills.")
                }
                if let result = results[key] {
                  if result.ok, let picture = result.image {
                    Image(nsImage: picture).resizable().scaledToFill().frame(width: 128, height: 128)
                      .clipShape(RoundedRectangle(cornerRadius: 12))
                      .accessibilityLabel("Check result from \(image)")
                  } else {
                    InlineError(message: result.message)
                  }
                }
              }
            }
          }
          .padding(.vertical, 4)
        }
      } else if let error {
        FailureState(message: error) { attempt += 1 }
      } else {
        ProgressView().frame(maxWidth: .infinity, minHeight: 60)
      }
    } header: {
      VStack(alignment: .leading, spacing: 2) {
        Text("Gemini").font(.headline).foregroundStyle(Ink.primary)
        Text("The image models of each Gemini provider. Add a provider or change its models under Chat.")
          .foregroundStyle(Ink.support)
      }
    } footer: {
      if let rows, !rows.isEmpty {
        Text("Check Image makes one real 1K image, which Google bills.").foregroundStyle(Ink.support)
      }
    }
    .task(id: attempt) {
      error = nil
      do { rows = try await model.providerConnections().filter { $0.kind == "gemini" } } catch {
        self.error = error.localizedDescription
      }
    }
  }

  private func check(_ row: ProviderConnection, _ image: String) async {
    let key = row.id + "/" + image
    checking = key
    defer { checking = nil }
    do {
      let result = try await model.api.call(
        "providers/\(row.id.segment)/image-check", method: "POST", body: ["model": .string(image)], wait: .long)
      let picture = Data(base64Encoded: result["image"].text).flatMap(NSImage.init(data:))
      results[key] = (result["ok"].flag, result["message"].text, picture)
    } catch {
      results[key] = (false, error.localizedDescription, nil)
    }
  }
}

/// Which model makes and edits images, and the options agents get unless they ask for others.
private struct ProviderImageModels: View {
  let model: Workspace
  static let ratios = ["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"]
  static let resolutions = ["1K", "2K", "4K"]
  static let formats = [("png", "PNG"), ("jpeg", "JPEG"), ("webp", "WebP")]
  static let backgrounds = [("auto", "Automatic"), ("opaque", "Opaque"), ("transparent", "Transparent")]

  @State private var settings: Value?
  @State private var imageModel = ""
  @State private var editModel = ""
  @State private var defaults: [String: String] = [:]
  @State private var dirty = false
  @State private var phase: SaveStatus.Phase = .idle
  @State private var loadError: String?
  @State private var attempt = 0

  var body: some View {
    Section {
      if let settings {
        let models = settings["models"].list
        let known = Set(models.map { $0["id"].text })
        Picker("Image model", selection: edit($imageModel)) {
          Text("Codex while signed in").tag("")
          if !imageModel.isEmpty && !known.contains(imageModel) { Text("\(imageModel) (not set up)").tag(imageModel) }
          ForEach(models, id: \.self) { item in Text(label(item)).tag(item["id"].text) }
        }
        Picker("Edit model", selection: edit($editModel)) {
          Text("Same as the image model").tag("")
          if !editModel.isEmpty && !known.contains(editModel) { Text("\(editModel) (not set up)").tag(editModel) }
          ForEach(models.filter { $0["edits"].flag }, id: \.self) { item in Text(label(item)).tag(item["id"].text) }
        }
        if (!imageModel.isEmpty && !known.contains(imageModel)) || (!editModel.isEmpty && !known.contains(editModel)) {
          InlineError(message: "A saved model isn’t set up anymore. Choose another, or agents will be told the image model isn’t set up.")
        }
        defaultPicker("Aspect ratio", key: "aspectRatio", options: Self.ratios.map { ($0, $0) })
        defaultPicker("Resolution", key: "resolution", options: Self.resolutions.map { ($0, $0) })
        defaultPicker("Format", key: "format", options: Self.formats)
        defaultPicker("Background", key: "background", options: Self.backgrounds)
        HStack {
          ProviderSaveLine(dirty: dirty, phase: phase)
          Spacer()
          Button("Save") { Task { await save() } }.buttonStyle(.borderedProminent).disabled(phase == .saving || !dirty)
        }
      } else if let loadError {
        FailureState(message: loadError) { attempt += 1 }
      } else {
        ProgressView("Loading image settings…").frame(maxWidth: .infinity, minHeight: 60)
      }
    } header: {
      VStack(alignment: .leading, spacing: 2) {
        Text("Models and defaults").font(.headline).foregroundStyle(Ink.primary)
        Text("Agents use these when they make or edit images. An agent can still ask for other options in a call.")
          .foregroundStyle(Ink.support)
      }
    } footer: {
      Text("A transparent background makes a PNG. Quality is automatic and one image is made, unless the agent asks.")
        .foregroundStyle(Ink.support)
    }
    .disabled(phase == .saving)
    .task(id: attempt) {
      loadError = nil
      do { apply(try await model.api.call("settings/images")) } catch { loadError = error.localizedDescription }
    }
  }

  private func label(_ item: Value) -> String { "\(item["model"].text) · \(item["providerName"].text)" }

  private func defaultPicker(_ title: String, key: String, options: [(String, String)]) -> some View {
    Picker(title, selection: edit(Binding(get: { defaults[key] ?? "" }, set: { defaults[key] = $0.isEmpty ? nil : $0 }))) {
      Text("Provider default").tag("")
      ForEach(options, id: \.0) { option in Text(option.1).tag(option.0) }
    }
  }

  private func edit(_ binding: Binding<String>) -> Binding<String> {
    Binding(get: { binding.wrappedValue }, set: { value in
      guard value != binding.wrappedValue else { return }
      binding.wrappedValue = value
      dirty = true
      if phase != .saving { phase = .idle }
    })
  }

  private func apply(_ value: Value) {
    settings = value
    imageModel = value["imageModel"].text
    editModel = value["editModel"].text
    defaults = value["defaults"].fields.mapValues(\.text).filter { !$0.value.isEmpty }
    dirty = false
  }

  private func save() async {
    phase = .saving
    let body: Value = [
      "imageModel": imageModel.isEmpty ? .null : .string(imageModel),
      "editModel": editModel.isEmpty ? .null : .string(editModel),
      "defaults": .object(defaults.mapValues(Value.string)),
    ]
    do {
      apply(try await model.api.call("settings/images", method: "PUT", body: body))
      phase = .saved
    } catch { phase = .failed(error.localizedDescription) }
  }
}
