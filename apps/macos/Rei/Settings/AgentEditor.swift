import SwiftUI

/// One agent's switches, resolved with the server's defaults (protocol `resolveAgentCapabilities`).
struct AgentCapabilities: Equatable {
  var sandbox = true, web = true, browser = true, images = true
  var library = "read_write", knowledge = "read_write", spaces = "read_write", memory = "read_write"
  var chatHistory = "all", triggers = "own", delegation = "all"

  init() {}

  init(_ agent: Agent) {
    let stored = agent.capabilities ?? .null
    func flag(_ key: String, _ fallback: Bool) -> Bool {
      if case .bool(let value) = stored[key] { return value }
      return fallback
    }
    func word(_ key: String, _ fallback: String) -> String { stored[key].text.isEmpty ? fallback : stored[key].text }
    sandbox = flag("sandbox", true)
    web = flag("web", true)
    browser = flag("browser", true)
    images = flag("images", true)
    library = word("library", "read_write")
    knowledge = word("knowledge", "read_write")
    spaces = word("spaces", "read_write")
    memory = word("memory", "read_write")
    chatHistory = word("chatHistory", "all")
    triggers = word("triggers", agent.canCreateTriggersForOtherAgents == true ? "all" : "own")
    // A stored "off" from before every home chat delegated reads as "own".
    let workers = word("delegation", "all")
    delegation = workers == "all" ? "all" : "own"
  }

  /// Only what differs from `base`.
  func patch(from base: AgentCapabilities) -> [String: Value] {
    var out: [String: Value] = [:]
    if sandbox != base.sandbox { out["sandbox"] = .bool(sandbox) }
    if web != base.web { out["web"] = .bool(web) }
    if browser != base.browser { out["browser"] = .bool(browser) }
    if images != base.images { out["images"] = .bool(images) }
    for (key, mine, theirs) in [
      ("library", library, base.library), ("knowledge", knowledge, base.knowledge), ("spaces", spaces, base.spaces),
      ("memory", memory, base.memory), ("chatHistory", chatHistory, base.chatHistory),
      ("triggers", triggers, base.triggers), ("delegation", delegation, base.delegation),
    ] where mine != theirs {
      out[key] = .string(mine)
    }
    return out
  }
}

/// The words Rei web uses for each choice.
enum AgentWords {
  static let readWrite = ["off", "read", "read_write"]
  static let scope = ["off", "own", "all"]
  static let networks = ["block", "whitelist", "any"]
  static let efforts = ["off", "minimal", "low", "medium", "high", "xhigh", "max"]

  static func readWrite(_ value: String) -> String {
    switch value {
    case "off": "Off"
    case "read": "Read-only"
    default: "Read & write"
    }
  }
  static func network(_ value: String) -> String {
    switch value {
    case "block": "Block"
    case "whitelist": "Whitelist"
    default: "Any"
    }
  }
  static func networkHelp(_ value: String) -> String {
    switch value {
    case "block": "Blocks all network access from sandbox commands."
    case "whitelist":
      "Allows only sites on the sandbox whitelist (Settings → Permissions). For a local-network hostname, add both the name and its IP address or network."
    default: "Allows any site on ports 80 and 443, including your local network, without approval."
    }
  }
  static func effort(_ value: String) -> String {
    switch value {
    case "off": "Default"
    case "xhigh": "Extra high"
    case "max": "Maximum"
    default: value.prefix(1).uppercased() + value.dropFirst()
    }
  }
  static let effortHelp =
    "Higher effort can improve complex answers but take longer. The model uses its nearest supported effort."

  static func library(_ value: String) -> String {
    switch value {
    case "off": "Hides Library search, reading, publishing, and Library file picking in chat."
    case "read": "Allows searching and reading saved Library files, without publishing new ones."
    default: "Allows searching, reading, and publishing deliverables to the Library."
    }
  }
  static func knowledge(_ value: String) -> String {
    switch value {
    case "off": "Hides Knowledge tools, prompt index, and @page mentions."
    case "read": "Allows browsing, searching, and reading Knowledge pages without editing them."
    default: "Allows reading, creating, editing, moving, and archiving Knowledge pages."
    }
  }
  static func spaces(_ value: String) -> String {
    switch value {
    case "off": "Hides Space tools, prompt index, and @Space mentions."
    case "read": "Allows listing, reading, and searching accessible Spaces without creating or editing them."
    default: "Allows reading and updating accessible Spaces (only unscoped agents can create or trash Spaces)."
    }
  }
  static func memory(_ value: String) -> String {
    switch value {
    case "off": "Omits user profile & agent notes from context and disables memory tools and background review."
    case "read": "Includes user profile & agent notes in context as read-only without saving new lines."
    default: "Includes profile & notes in context and allows saving, updating, and background review."
    }
  }
  static func chatHistory(_ value: String) -> String {
    switch value {
    case "off": "Disables history search, recent activity, read_chat, and @chat mentions."
    case "own": "Restricts history search, read_chat, and @chat mentions to this agent’s chats."
    default: "Allows searching and reading chats across all agents."
    }
  }
  static func chatHistoryLabel(_ value: String) -> String {
    switch value {
    case "off": "Off"
    case "own": "Own chats"
    default: "All chats"
    }
  }
  static func triggers(_ value: String) -> String {
    switch value {
    case "off": "Prevents this agent from listing, creating, changing, or deleting triggers."
    case "own": "Lets this agent manage only its own scheduled and event-driven triggers."
    default: "Lets this agent create, change, pause, and delete triggers for any agent."
    }
  }
  static func triggersLabel(_ value: String) -> String {
    switch value {
    case "off": "Off"
    case "own": "Own triggers"
    default: "All agents"
    }
  }
  /// Every home chat hands work to workers, so delegation has no "off".
  static let delegationScope = ["own", "all"]
  static func delegation(_ value: String) -> String {
    value == "all"
      ? "Home hands every task to background workers using this agent or any other agent."
      : "Home hands every task to background workers using this agent."
  }
  static func delegationLabel(_ value: String) -> String {
    value == "all" ? "Any agent" : "Own workers"
  }
}

/// Edit one agent: General (look, name, description, instructions), Model, Tools, Context & data, Automation and
/// Connectors, as full-width tabs that keep their edits. One Save sends only what changed.
struct AgentEditor: View {
  let model: Workspace
  let isDefault: Bool
  let deleted: () -> Void
  @Environment(\.openWindow) private var openWindow
  @State private var base: Agent
  @State private var tab = AgentTab.general
  @State private var name: String
  @State private var details: String
  @State private var choice: String
  @State private var homeChoice: String
  @State private var thinking: String
  @State private var network: String
  @State private var caps: AgentCapabilities
  @State private var connectors: [String]?
  @State private var knowledgePages: [String]?
  @State private var spaceIDs: [String]?
  @State private var instructions = ""
  @State private var saved: Value?
  @State private var instructionsError: String?
  @State private var phase = SaveStatus.Phase.idle
  @State private var changingLook = false
  @State private var deleting: Agent?
  @State private var busy = false

  init(model: Workspace, agent: Agent, isDefault: Bool, deleted: @escaping () -> Void) {
    self.model = model
    self.isDefault = isDefault
    self.deleted = deleted
    _base = State(initialValue: agent)
    _name = State(initialValue: agent.name)
    _details = State(initialValue: agent.description ?? "")
    _choice = State(initialValue: agent.model ?? "")
    _homeChoice = State(initialValue: agent.homeModel ?? "")
    _thinking = State(initialValue: agent.thinkingLevel ?? "off")
    _network = State(initialValue: agent.networkMode ?? "whitelist")
    _caps = State(initialValue: AgentCapabilities(agent))
    _connectors = State(initialValue: agent.allowedConnectorIds)
    _knowledgePages = State(initialValue: agent.allowedKnowledgePageIds)
    _spaceIDs = State(initialValue: agent.allowedSpaceIds)
  }

  enum AgentTab: Hashable { case general, model, tools, context, automation, connectors }

  // MARK: What changed

  private var trimmedName: String { name.trimmingCharacters(in: .whitespacesAndNewlines) }
  private var trimmedDetails: String { details.trimmingCharacters(in: .whitespacesAndNewlines) }
  private var trimmedInstructions: String { instructions.trimmingCharacters(in: .whitespacesAndNewlines) }
  private var nameBad: Bool { trimmedName.isEmpty || trimmedName.count > 40 }
  private var detailsBad: Bool { trimmedDetails.count > 500 }

  private static func same(_ a: [String]?, _ b: [String]?) -> Bool { a?.sorted() == b?.sorted() }
  private static func list(_ ids: [String]?) -> Value { ids.map { .array($0.map(Value.string)) } ?? .null }

  private var patch: [String: Value] {
    var out: [String: Value] = [:]
    if trimmedName != base.name { out["name"] = .string(trimmedName) }
    if trimmedDetails != (base.description ?? "") { out["description"] = .string(trimmedDetails) }
    if let saved, trimmedInstructions != saved["instructions"].text { out["instructions"] = .string(trimmedInstructions) }
    if !choice.isEmpty, choice != base.model { out["model"] = .string(choice) }
    let chosenHome: String? = homeChoice.isEmpty ? nil : homeChoice
    if chosenHome != base.homeModel { out["homeModel"] = chosenHome.map(Value.string) ?? .null }
    if thinking != (base.thinkingLevel ?? "off") { out["thinkingLevel"] = .string(thinking) }
    if network != (base.networkMode ?? "whitelist") { out["networkMode"] = .string(network) }
    let capPatch = caps.patch(from: AgentCapabilities(base))
    if !capPatch.isEmpty { out["capabilities"] = .object(capPatch) }
    if !Self.same(connectors, base.allowedConnectorIds) { out["allowedConnectorIds"] = Self.list(connectors) }
    if !Self.same(knowledgePages, base.allowedKnowledgePageIds) {
      out["allowedKnowledgePageIds"] = Self.list(knowledgePages)
    }
    if !Self.same(spaceIDs, base.allowedSpaceIds) { out["allowedSpaceIds"] = Self.list(spaceIDs) }
    return out
  }

  // MARK: Layout

  var body: some View {
    VStack(spacing: 0) {
      header
      Divider()
      PaneTabs(
        tabs: [
          (.general, "General"), (.model, "Model"), (.tools, "Tools"), (.context, "Context & data"),
          (.automation, "Automation"), (.connectors, "Connectors"),
        ], selection: $tab
      ) { tab in
        Form { section(tab) }.formStyle(.grouped).scrollContentBackground(.hidden)
      }
      Divider()
      saveBar
    }
    .background(Ink.canvas)
    .navigationTitle(base.name)
    .disabled(busy)
    .task { await loadInstructions() }
    .sheet(isPresented: $changingLook) {
      AgentLookSheet(model: model, agent: base) { updated in adopt(updated) }
    }
    .confirmDestructive(
      $deleting, title: { "Delete \($0.name)?" },
      message: { "\($0.name) and all of its chats, triggers, permissions and memory will be removed. This can’t be undone." }
    ) { agent in
      Task { await delete(agent) }
    }
  }

  private var header: some View {
    HStack(spacing: 12) {
      AgentAvatar(value: base.avatar, size: 44, label: "\(base.name)’s look")
      VStack(alignment: .leading, spacing: 2) {
        Text(base.name).font(.title2.bold()).lineLimit(1)
        if isDefault { Text("Default agent").font(.callout).foregroundStyle(Ink.support) }
      }
      Spacer(minLength: 8)
      Button("Change Look…") { changingLook = true }
      IconButton("Open Home Chat", systemImage: "house") {
        model.agentID = base.id
        model.openChat(base.homeSessionId)
        openWindow(id: "main")
      }
      if !isDefault {
        IconButton("Delete Agent…", systemImage: "trash", role: .destructive) { deleting = base }
          .foregroundStyle(Ink.error)
      }
    }
    .padding(.horizontal, 20).padding(.vertical, 12)
  }

  private var saveBar: some View {
    HStack(spacing: 10) {
      if nameBad && tab != .general {
        InlineError(message: "Give the agent a name (General).")
      } else {
        SaveStatus(phase: phase)
      }
      Spacer(minLength: 8)
      if !patch.isEmpty { Text("Unsaved changes").font(.callout).foregroundStyle(Ink.attention) }
      Button("Revert") { reset(to: base) }.disabled(patch.isEmpty)
      Button("Save") { Task { await save() } }
        .keyboardShortcut("s").buttonStyle(.borderedProminent)
        .disabled(patch.isEmpty || nameBad || detailsBad || busy)
    }
    .padding(.horizontal, 20).padding(.vertical, 10)
    .background(.bar)
  }

  @ViewBuilder private func section(_ tab: AgentTab) -> some View {
    switch tab {
    case .general: general
    case .model: AgentModelSection(
        model: model, agentName: base.name, choice: $choice, homeChoice: $homeChoice, thinking: $thinking)
    case .tools: tools
    case .context: context
    case .automation: automation
    case .connectors: AgentConnectorsSection(model: model, selected: $connectors)
    }
  }

  // MARK: Sections

  @ViewBuilder private var general: some View {
    Section {
      TextField("Name", text: $name)
        .onChange(of: name) { if name.count > 40 { name = String(name.prefix(40)) } }
      if nameBad { InlineError(message: "A name is 1 to 40 characters.") }
      VStack(alignment: .leading, spacing: 6) {
        Text("Description")
        TextEditor(text: $details).font(.body).frame(minHeight: 60, maxHeight: 90)
          .scrollContentBackground(.hidden).padding(4)
          .background(Ink.card, in: RoundedRectangle(cornerRadius: 6))
          .overlay { RoundedRectangle(cornerRadius: 6).strokeBorder(detailsBad ? Ink.error : Ink.divider) }
          .accessibilityLabel("Description")
        Text("Short summary of what this agent specializes in. Home uses it to choose an agent for a worker when worker delegation allows any agent.")
          .font(.callout).foregroundStyle(Ink.support)
        if detailsBad { InlineError(message: "At most 500 characters (\(trimmedDetails.count) now).") }
      }
    }
    Section("Instructions") {
      VStack(alignment: .leading, spacing: 6) {
        TextEditor(text: $instructions).font(.body).frame(minHeight: 180)
          .scrollContentBackground(.hidden).padding(4)
          .background(Ink.card, in: RoundedRectangle(cornerRadius: 6))
          .overlay { RoundedRectangle(cornerRadius: 6).strokeBorder(Ink.divider) }
          .disabled(saved == nil).accessibilityLabel("Instructions")
          .onChange(of: instructions) {
            let max = Int(saved?["maxLength"].numeric ?? 0)
            if max > 0 && instructions.count > max { instructions = String(instructions.prefix(max)) }
          }
        HStack {
          Text("What this agent is told about its role and how to work. Applies from its next reply in every chat; each change is kept so you can restore an earlier version.")
            .font(.callout).foregroundStyle(Ink.support)
          Spacer(minLength: 8)
          if let max = saved?["maxLength"].numeric, max > 0 {
            Text("\(instructions.count) / \(Int(max))").font(.caption).monospacedDigit().foregroundStyle(Ink.support)
          }
        }
        if saved == nil && instructionsError == nil {
          HStack(spacing: 6) { ProgressView().controlSize(.small); Text("Loading instructions…") }
            .foregroundStyle(Ink.support)
        }
        if let instructionsError {
          HStack {
            InlineError(message: instructionsError)
            Button("Try Again") { Task { await loadInstructions() } }
          }
        }
      }
      let history = saved?["history"].list ?? []
      if !history.isEmpty {
        DisclosureGroup("Earlier versions (\(history.count))") {
          ForEach(history.indices, id: \.self) { index in
            let entry = history[index]
            HStack(alignment: .top, spacing: 12) {
              VStack(alignment: .leading, spacing: 2) {
                Text(Format.dateTime(entry["at"].numeric) + " · " + (entry["author"] == "agent" ? "agent" : "you"))
                  .font(.caption).foregroundStyle(Ink.support)
                let text = entry["text"].text
                Text(text.isEmpty ? "(empty)" : text.count > 160 ? String(text.prefix(160)) + "…" : text)
                  .font(.callout).lineLimit(4)
              }
              Spacer(minLength: 8)
              Button("Restore") { instructions = entry["text"].text }
            }
            .padding(.vertical, 2)
          }
        }
      }
    }
  }

  @ViewBuilder private var tools: some View {
    Section {
      AgentSwitchRow(
        label: "Sandbox",
        help: caps.sandbox
          ? "Allows bash commands and workspace file tools."
          : "Disables bash and workspace tools. Chat uploads accept text, image, audio and video files only.",
        isOn: $caps.sandbox)
      if caps.sandbox {
        AgentChoiceRow(
          label: "Sandbox network", help: AgentWords.networkHelp(network), options: AgentWords.networks,
          title: AgentWords.network, selection: $network
        ).padding(.leading, 16)
      }
      AgentSwitchRow(label: "Web search & fetch", help: "Allows searching the web and reading web pages.", isOn: $caps.web)
      AgentSwitchRow(
        label: "Browser", help: "Allows opening and interacting with sites in the built-in browser.", isOn: $caps.browser)
      AgentChoiceRow(
        label: "File Library", help: AgentWords.library(caps.library), options: AgentWords.readWrite,
        title: AgentWords.readWrite, selection: $caps.library)
      AgentSwitchRow(
        label: "Image generation", help: "Allows generating and editing images when configured on the server.",
        isOn: $caps.images)
    }
  }

  @ViewBuilder private var context: some View {
    Section {
      AgentChoiceRow(
        label: "Knowledge", help: AgentWords.knowledge(caps.knowledge), options: AgentWords.readWrite,
        title: AgentWords.readWrite, selection: $caps.knowledge)
      if caps.knowledge != "off" {
        AgentScopeRow(
          label: "Knowledge scope", all: "All Knowledge", some: "Selected folders",
          help: knowledgePages == nil
            ? "Allows all Knowledge pages, including folders created in the future."
            : "Restricts Knowledge tools, prompt context, and @page mentions to checked folders and their subpages.",
          selection: $knowledgePages
        ).padding(.leading, 16)
        if knowledgePages != nil {
          AgentKnowledgePicker(model: model, selected: $knowledgePages).padding(.leading, 16)
        }
      }
    }
    Section {
      AgentChoiceRow(
        label: "Spaces", help: AgentWords.spaces(caps.spaces), options: AgentWords.readWrite,
        title: AgentWords.readWrite, selection: $caps.spaces)
      if caps.spaces != "off" {
        AgentScopeRow(
          label: "Spaces scope", all: "All Spaces", some: "Selected Spaces",
          help: spaceIDs == nil
            ? "Allows all Spaces, including Spaces created in the future."
            : "Restricts Space tools, prompt index, and @Space mentions to checked Spaces.",
          selection: $spaceIDs
        ).padding(.leading, 16)
        if spaceIDs != nil { AgentSpacesPicker(model: model, selected: $spaceIDs).padding(.leading, 16) }
      }
    }
    Section {
      AgentChoiceRow(
        label: "Memory", help: AgentWords.memory(caps.memory), options: AgentWords.readWrite,
        title: AgentWords.readWrite, selection: $caps.memory)
      AgentChoiceRow(
        label: "Chat history", help: AgentWords.chatHistory(caps.chatHistory), options: AgentWords.scope,
        title: AgentWords.chatHistoryLabel, selection: $caps.chatHistory)
    }
  }

  @ViewBuilder private var automation: some View {
    Section {
      AgentChoiceRow(
        label: "Triggers", help: AgentWords.triggers(caps.triggers), options: AgentWords.scope,
        title: AgentWords.triggersLabel, selection: $caps.triggers)
      AgentChoiceRow(
        label: "Worker delegation", help: AgentWords.delegation(caps.delegation), options: AgentWords.delegationScope,
        title: AgentWords.delegationLabel, selection: $caps.delegation)
    }
  }

  // MARK: Actions

  private func loadInstructions() async {
    instructionsError = nil
    do {
      let result = try await model.api.call("agents/" + base.id.segment + "/instructions")
      saved = result
      instructions = result["instructions"].text
    } catch {
      instructionsError = "Couldn’t load the instructions. " + error.localizedDescription
    }
  }

  private func reset(to agent: Agent) {
    name = agent.name
    details = agent.description ?? ""
    choice = agent.model ?? ""
    homeChoice = agent.homeModel ?? ""
    thinking = agent.thinkingLevel ?? "off"
    network = agent.networkMode ?? "whitelist"
    caps = AgentCapabilities(agent)
    connectors = agent.allowedConnectorIds
    knowledgePages = agent.allowedKnowledgePageIds
    spaceIDs = agent.allowedSpaceIds
    if let saved { instructions = saved["instructions"].text }
    phase = .idle
  }

  private func adopt(_ agent: Agent) {
    base = agent
    if let index = model.agents.firstIndex(where: { $0.id == agent.id }) { model.agents[index] = agent }
  }

  private func save() async {
    let body = patch
    guard !body.isEmpty, !nameBad, !detailsBad else { return }
    busy = true
    phase = .saving
    defer { busy = false }
    do {
      let result = try await model.api.call("agents/" + base.id.segment, method: "PATCH", body: .object(body))
      if body["instructions"] != nil { saved?["instructions"] = body["instructions"] ?? .null }
      if let updated = try? result["agent"].decoded(Agent.self) {
        adopt(updated)
        reset(to: updated)
      }
      if body["instructions"] != nil { await loadInstructions() }
      phase = .saved
    } catch {
      if case ClientError.expired = error { model.expired = true }
      phase = .failed(error.localizedDescription)
    }
  }

  private func delete(_ agent: Agent) async {
    busy = true
    defer { busy = false }
    do {
      try await model.api.call("agents/" + agent.id.segment, method: "DELETE")
      let removed = Set(model.chats.filter { $0.agentId == agent.id }.map(\.id))
      model.agents.removeAll { $0.id == agent.id }
      model.chats.removeAll { removed.contains($0.id) }
      if model.agentID == agent.id || model.selection.map(removed.contains) == true {
        model.agentID = model.agents.first?.id ?? ""
        model.panel = nil
        model.selection = model.agents.first?.homeSessionId
      }
      deleted()
    } catch {
      if case ClientError.expired = error { model.expired = true }
      phase = .failed(error.localizedDescription)
    }
  }
}
