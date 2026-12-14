import SwiftUI
import UniformTypeIdentifiers

/// The built-in bots, an emoji or a few letters, or your own picture: the same choices for a new agent and a new look.
struct AgentLookChoices: View {
  @Binding var choice: String
  var disabled = false
  @State private var importing = false
  @State private var error: String?

  private var text: String { choice.hasPrefix("bot:") || choice.hasPrefix("data:") ? "" : choice }

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      Text("Pick a bot").font(.caption.weight(.medium)).foregroundStyle(Ink.support)
      LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 8), count: 3), spacing: 8) {
        ForEach(AgentBot.all) { bot in
          let selected = choice.hasPrefix("bot:") && AgentBot.of(choice) == bot
          Button {
            choice = bot.value
          } label: {
            VStack(spacing: 6) {
              AgentAvatar(value: bot.value, size: 44)
              Text(bot.name).font(.caption).foregroundStyle(selected ? Ink.primary : Ink.support)
            }
            .frame(maxWidth: .infinity).padding(.vertical, 8)
            .background(selected ? Ink.selected : Ink.card, in: RoundedRectangle(cornerRadius: 12))
            .overlay {
              RoundedRectangle(cornerRadius: 12).strokeBorder(selected ? Ink.accent.opacity(0.7) : Ink.divider)
            }
            .overlay(alignment: .topTrailing) {
              if selected { Image(systemName: "checkmark").font(.caption.bold()).foregroundStyle(Ink.accent).padding(6) }
            }
            .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .accessibilityLabel(bot.name)
          .accessibilityAddTraits(selected ? .isSelected : [])
        }
      }
      HStack(alignment: .bottom, spacing: 12) {
        VStack(alignment: .leading, spacing: 4) {
          Text("Or an emoji or a few letters").font(.caption.weight(.medium)).foregroundStyle(Ink.support)
          TextField("🙂", text: Binding(get: { text }, set: { choice = String($0.prefix(8)) }))
            .textFieldStyle(.roundedBorder).frame(maxWidth: 180)
            .accessibilityLabel("Emoji or letters")
        }
        Button("Upload a Picture…", systemImage: "square.and.arrow.up") { importing = true }
        if choice.hasPrefix("data:") {
          Label("Your picture", systemImage: "photo").font(.callout).foregroundStyle(Ink.support)
        }
      }
      InlineError(message: error)
    }
    .disabled(disabled)
    .fileImporter(isPresented: $importing, allowedContentTypes: [.image]) { result in
      error = nil
      guard case .success(let url) = result else { return }
      if let encoded = AgentAvatar.encode(url) {
        choice = encoded
      } else {
        error = "That file isn’t a picture Rei can use. Try a PNG, JPEG or HEIC image."
      }
    }
  }
}

/// Change an existing agent's look. Saves only the avatar.
struct AgentLookSheet: View {
  let model: Workspace
  let agent: Agent
  let saved: (Agent) -> Void
  @Environment(\.dismiss) private var dismiss
  @State private var choice: String
  @State private var busy = false
  @State private var error: String?

  init(model: Workspace, agent: Agent, saved: @escaping (Agent) -> Void) {
    self.model = model
    self.agent = agent
    self.saved = saved
    _choice = State(initialValue: agent.avatar ?? AgentBot.all[0].value)
  }

  private var changed: Bool {
    let value = choice.trimmingCharacters(in: .whitespaces)
    return !value.isEmpty && value != agent.avatar
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      Text("Change \(agent.name)’s look").font(.title3.bold())
      HStack { Spacer(); AgentAvatar(value: choice.isEmpty ? agent.avatar : choice, size: 72, label: "\(agent.name)’s new look"); Spacer() }
      AgentLookChoices(choice: $choice, disabled: busy)
      InlineError(message: error)
      HStack {
        Spacer()
        Button("Cancel", role: .cancel) { dismiss() }.keyboardShortcut(.cancelAction).disabled(busy)
        Button(busy ? "Saving…" : "Save") { Task { await save() } }
          .keyboardShortcut(.defaultAction).buttonStyle(.borderedProminent).disabled(busy || !changed)
      }
    }
    .padding(22).frame(width: 460)
  }

  private func save() async {
    busy = true
    error = nil
    defer { busy = false }
    do {
      let result = try await model.api.call(
        "agents/" + agent.id.segment, method: "PATCH",
        body: ["avatar": .string(choice.trimmingCharacters(in: .whitespaces))])
      if let updated = try? result["agent"].decoded(Agent.self) { saved(updated) }
      dismiss()
    } catch {
      self.error = error.localizedDescription
    }
  }
}

/// New agent: a name and a look. Creates the agent and its Home chat, then hands back the Home chat's id.
struct AgentCreateSheet: View {
  let model: Workspace
  let created: (String) -> Void
  @Environment(\.dismiss) private var dismiss
  @State private var name = ""
  @State private var avatar = ""
  @State private var busy = false
  @State private var error: String?
  @FocusState private var focused: Bool

  private var ready: Bool {
    let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
    return !trimmed.isEmpty && trimmed.count <= 40 && !avatar.trimmingCharacters(in: .whitespaces).isEmpty
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      Text("New agent").font(.title3.bold())
      VStack(alignment: .leading, spacing: 4) {
        Text("Name").font(.headline)
        TextField("Name", text: $name).textFieldStyle(.roundedBorder).focused($focused)
          .onChange(of: name) { if name.count > 40 { name = String(name.prefix(40)) } }
          .onSubmit { if ready && !busy { Task { await create() } } }
      }
      AgentLookChoices(choice: $avatar, disabled: busy)
      InlineError(message: error)
      HStack {
        Spacer()
        Button("Cancel", role: .cancel) { dismiss() }.keyboardShortcut(.cancelAction).disabled(busy)
        Button(busy ? "Creating…" : "Create") { Task { await create() } }
          .keyboardShortcut(.defaultAction).buttonStyle(.borderedProminent).disabled(busy || !ready)
      }
    }
    .padding(22).frame(width: 460)
    .disabled(busy)
    .onAppear { focused = true }
  }

  private func create() async {
    busy = true
    error = nil
    defer { busy = false }
    do {
      let result = try await model.api.call(
        "agents", method: "POST",
        body: [
          "name": .string(name.trimmingCharacters(in: .whitespacesAndNewlines)),
          "avatar": .string(avatar.trimmingCharacters(in: .whitespaces)),
        ])
      guard let agent = try? result["agent"].decoded(Agent.self) else { throw ClientError.incompatible }
      if !model.agents.contains(where: { $0.id == agent.id }) { model.agents.append(agent) }
      if let session = try? result["session"].decoded(Chat.self), !model.chats.contains(where: { $0.id == session.id }) {
        model.chats.insert(session, at: 0)
      }
      model.agentID = agent.id
      dismiss()
      created(agent.homeSessionId)
    } catch {
      self.error = error.localizedDescription
    }
  }
}
