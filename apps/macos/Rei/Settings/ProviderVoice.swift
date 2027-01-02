import SwiftUI

/// Settings → Providers → Transcription → Voice input: defaults for the microphone button across clients.
struct ProviderVoiceSettings: View {
  let model: Workspace

  @State private var settings: Value?
  @State private var voiceModel = ""
  @State private var mode = "smart"
  @State private var language = ""
  @State private var vocabulary: [String] = []
  @State private var newTerm = ""
  @State private var autoSend = false
  @State private var useLocalOnDevice = LocalVoicePreferences.useOnDevice
  @State private var dirty = false
  @State private var phase: SaveStatus.Phase = .idle
  @State private var loadError: String?
  @State private var attempt = 0

  var body: some View {
    Section {
      let availability = LocalVoiceEngine.availability()
      Toggle("Use on-device Apple Speech on this Mac", isOn: $useLocalOnDevice)
        .disabled(availability != .available && !useLocalOnDevice)
        .onChange(of: useLocalOnDevice) { _, next in
          LocalVoicePreferences.useOnDevice = next
        }
      Text(availability.message)
        .font(.callout).foregroundStyle(Ink.support)
        .fixedSize(horizontal: false, vertical: true)
    } header: {
      VStack(alignment: .leading, spacing: 2) {
        Text("This Mac").font(.headline).foregroundStyle(Ink.primary)
        Text("Optional local speech-to-text that runs entirely on Apple Silicon with zero API calls.")
          .foregroundStyle(Ink.support).fixedSize(horizontal: false, vertical: true)
      }
    }
    Section {
      if let settings {
        let models = settings["models"].list
        let known = Set(models.map { $0["id"].text })
        Picker("Voice model", selection: edit($voiceModel)) {
          Text("Automatic (prefer live streaming)").tag("")
          if !voiceModel.isEmpty && !known.contains(voiceModel) {
            Text("\(voiceModel) (missing)").tag(voiceModel)
          }
          ForEach(models, id: \.self) { item in
            Text(label(item)).tag(item["id"].text)
          }
        }
        if models.isEmpty {
          Text("No voice models are available yet. Connect a Gemini provider under Chat, add a transcription provider above, or turn on Audio input for a chat model.")
            .font(.callout).foregroundStyle(Ink.support)
        }
        Picker("Output style", selection: edit($mode)) {
          Text("Smart (clean fillers and format)").tag("smart")
          Text("Verbatim (exact spoken words)").tag("verbatim")
        }
        TextField("Language hint (optional)", text: edit($language), prompt: Text("Auto-detect (e.g. en-US, ja-JP)"))
        VStack(alignment: .leading, spacing: 6) {
          Text("Personal glossary").font(.callout)
          if !vocabulary.isEmpty {
            FlowChips(items: vocabulary) { term in
              vocabulary.removeAll { $0 == term }
              dirty = true
              if phase != .saving { phase = .idle }
            }
          }
          HStack(spacing: 8) {
            TextField("Add a term", text: $newTerm, prompt: Text("Name, acronym, or technical term"))
              .onSubmit { addTerm() }
            Button("Add") { addTerm() }
              .disabled(newTerm.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
          }
        }
        Toggle("Send automatically after stopping", isOn: editToggle($autoSend))
        HStack {
          ProviderSaveLine(dirty: dirty, phase: phase)
          Spacer()
          Button("Save") { Task { await save() } }
            .buttonStyle(.borderedProminent)
            .disabled(phase == .saving || !dirty)
        }
      } else if let loadError {
        FailureState(message: loadError) { attempt += 1 }
      } else {
        ProgressView("Loading voice settings…").frame(maxWidth: .infinity, minHeight: 60)
      }
    } header: {
      VStack(alignment: .leading, spacing: 2) {
        Text("Voice input").font(.headline).foregroundStyle(Ink.primary)
        Text("Defaults for the microphone button in the composer. Automatic prefers live streaming models (such as Gemini Transcribe Live) and falls back to batch transcription.")
          .foregroundStyle(Ink.support).fixedSize(horizontal: false, vertical: true)
      }
    } footer: {
      Text("Smart removes filler words, resolves self-corrections, and adds punctuation when you stop dictating.")
        .foregroundStyle(Ink.support)
    }
    .disabled(phase == .saving)
    .task(id: attempt) {
      loadError = nil
      do { apply(try await model.api.call("settings/voice")) } catch { loadError = error.localizedDescription }
    }
  }

  private func label(_ item: Value) -> String {
    let kind = item["streaming"].flag ? "Live preview" : "Final text only"
    return "\(item["providerName"].text) · \(item["model"].text) (\(kind))"
  }

  private func addTerm() {
    let trimmed = String(newTerm.trimmingCharacters(in: .whitespacesAndNewlines).prefix(64))
    guard !trimmed.isEmpty else { return }
    newTerm = ""
    guard !vocabulary.contains(where: { $0.caseInsensitiveCompare(trimmed) == .orderedSame }) else { return }
    vocabulary.append(trimmed)
    dirty = true
    if phase != .saving { phase = .idle }
  }

  private func edit(_ binding: Binding<String>) -> Binding<String> {
    Binding(
      get: { binding.wrappedValue },
      set: { value in
        guard value != binding.wrappedValue else { return }
        binding.wrappedValue = value
        dirty = true
        if phase != .saving { phase = .idle }
      }
    )
  }

  private func editToggle(_ binding: Binding<Bool>) -> Binding<Bool> {
    Binding(
      get: { binding.wrappedValue },
      set: { value in
        guard value != binding.wrappedValue else { return }
        binding.wrappedValue = value
        dirty = true
        if phase != .saving { phase = .idle }
      }
    )
  }

  private func apply(_ value: Value) {
    settings = value
    voiceModel = value["voiceModel"].text
    mode = value["mode"].text == "verbatim" ? "verbatim" : "smart"
    language = value["language"].text
    vocabulary = value["vocabulary"].list.map(\.text).filter { !$0.isEmpty }
    autoSend = value["autoSend"].flag
    dirty = false
  }

  private func save() async {
    phase = .saving
    let body: Value = [
      "voiceModel": voiceModel.isEmpty ? .null : .string(voiceModel),
      "mode": .string(mode),
      "language": .string(language.trimmingCharacters(in: .whitespacesAndNewlines)),
      "vocabulary": .array(vocabulary.map(Value.string)),
      "autoSend": .bool(autoSend),
    ]
    do {
      apply(try await model.api.call("settings/voice", method: "PUT", body: body))
      phase = .saved
    } catch {
      phase = .failed(error.localizedDescription)
    }
  }
}

private struct FlowChips: View {
  let items: [String]
  let onRemove: (String) -> Void

  var body: some View {
    ScrollView(.horizontal, showsIndicators: false) {
      HStack(spacing: 6) {
        ForEach(items, id: \.self) { term in
          HStack(spacing: 4) {
            Text(term).font(.callout)
            Button {
              onRemove(term)
            } label: {
              Image(systemName: "xmark").font(.caption2).foregroundStyle(Ink.support)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Remove \(term)")
          }
          .padding(.horizontal, 10).padding(.vertical, 4)
          .background(Ink.inset, in: Capsule())
        }
      }
    }
  }
}
