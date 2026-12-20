import SwiftUI
import UniformTypeIdentifiers

// Settings → Capabilities → Plugins: optional packages of skills and MCP connections. List, import with a review of
// what the plugin can reach, enable per agent, update, retry setup, revisions, edit and remove.

struct PluginItem: Decodable, Identifiable, Hashable {
  let id, name, description: String
  let revision: Int
  let enabled: Bool
  let agents: [String]?
  let builtIn: Bool
  let skillCount, connectionCount: Int

  /// Read with the generated contract model (`APIModels.PluginSummary`); a plugin's detail carries the same fields.
  init(from decoder: Decoder) throws {
    let plugin = try APIModels.PluginSummary(from: decoder)
    id = plugin.id
    name = plugin.name
    description = plugin.description
    revision = plugin.revision
    enabled = plugin.enabled
    agents = plugin.agents
    builtIn = plugin.builtIn
    skillCount = plugin.skillCount
    connectionCount = plugin.connectionCount
  }

  var kind: String {
    skillCount > 0 && connectionCount > 0 ? "Skills + MCP" : skillCount > 0 ? "Skills" : "MCP"
  }
}

struct PluginRevisionItem: Decodable, Hashable {
  let revision: Int
  let author: String
  let sessionId: String?
  let createdAt: Double
}

struct PluginConnectionState: Decodable, Hashable {
  let name: String
  let connectorId: String?
  let status: String
  let error: String?

  var label: String {
    switch status {
    case "ready": "Connected"
    case "needs_auth": "Needs sign-in"
    case "error": "Error"
    default: "Pending"
    }
  }
  var tone: Tone { status == "ready" ? .success : status == "error" ? .error : .attention }
}

/// A plugin package as the editor holds it. Other files of each skill are kept as they are.
struct PluginPackageDraft: Equatable {
  struct Skill: Identifiable, Equatable {
    let id = UUID()
    var name: String
    var skillMd: String
    var files: [Value]
  }
  struct Connection: Identifiable, Equatable {
    let id = UUID()
    var name: String
    var url: String
    var auth: String
    var skills: [String]
  }
  var name = ""
  var description = ""
  var skills: [Skill] = []
  var mcp: [Connection] = []

  init() {}
  init(_ value: Value) {
    name = value["name"].text
    description = value["description"].text
    skills = value["skills"].list.map { skill in
      let files = skill["files"].list
      return Skill(name: skill["name"].text,
                   skillMd: files.first { $0["path"].text == "SKILL.md" }?["content"].text ?? "", files: files)
    }
    mcp = value["mcp"].list.map {
      Connection(name: $0["name"].text, url: $0["url"].text, auth: $0["auth"].text.isEmpty ? "none" : $0["auth"].text,
                 skills: $0["skills"].list.map(\.text))
    }
  }

  var value: Value {
    [
      "formatVersion": .number(1),
      "name": .string(name.trimmingCharacters(in: .whitespaces)),
      "description": .string(description.trimmingCharacters(in: .whitespacesAndNewlines)),
      "skills": .array(skills.map { skill in
        var files = skill.files.filter { $0["path"].text != "SKILL.md" }
        files.insert(["path": "SKILL.md", "encoding": "text", "content": .string(skill.skillMd)], at: 0)
        return ["name": .string(skill.name), "files": .array(files)]
      }),
      "mcp": .array(mcp.map {
        ["name": .string($0.name), "url": .string($0.url.trimmingCharacters(in: .whitespaces)),
         "auth": .string($0.auth), "skills": .array($0.skills.map(Value.string))]
      }),
    ]
  }
}

enum PluginAuth {
  static func label(_ auth: String) -> String {
    switch auth {
    case "oauth": "Sign in with OAuth"
    case "token": "API token"
    default: "No sign-in"
    }
  }
}

struct PluginSettings: View {
  let model: Workspace
  @Binding var open: String?
  let navigate: CapabilityNavigate

  var body: some View {
    if open == "new" {
      PluginEditor(model: model, existing: nil, initial: PluginPackageDraft()) { saved in
        open = saved
      }
    } else if let id = open {
      PluginDetail(model: model, id: id, navigate: navigate) { open = $0 }.id(id)
    } else {
      PluginList(model: model) { open = $0 }
    }
  }
}

// MARK: - List

private struct PluginList: View {
  let model: Workspace
  let open: (String) -> Void
  @State private var items: [PluginItem]?
  @State private var error: String?
  @State private var choosing = false
  @State private var review: PluginInstallReview.Pick?

  var body: some View {
    SettingsPage(title: "Plugins", lead: "Add skills, MCP tools, or both. You can also ask an agent to create a plugin.") {
      Section {
        HStack {
          Button("Import…", systemImage: "square.and.arrow.down") { choosing = true }
            .help("Import a plugin from a .zip file")
          Spacer()
          Button("New Plugin", systemImage: "plus") { open("new") }.buttonStyle(.borderedProminent)
        }
      }
      if let error {
        Section { FailureState(message: error) { Task { await load() } } }
      } else if let items {
        if items.isEmpty {
          Section { EmptyState(title: "No plugins yet", systemImage: "puzzlepiece.extension",
                               message: "Import a plugin or create one to add skills and connections.") }
        } else {
          Section {
            ForEach(items) { plugin in
              CapabilityRow(systemImage: "puzzlepiece.extension", title: plugin.name, detail: plugin.description,
                            open: { open(plugin.id) }) {
                Badge(text: plugin.kind)
                if plugin.builtIn {
                  Badge(text: "Built-in")
                } else if !plugin.enabled {
                  Badge(text: "Disabled", tone: .attention)
                }
              }
            }
          }
        }
      } else {
        Section { ProgressView("Loading plugins…").frame(maxWidth: .infinity) }
      }
    }
    .task { await load() }
    .fileImporter(isPresented: $choosing, allowedContentTypes: [.zip]) { result in
      do {
        let url = try result.get()
        review = .init(name: url.lastPathComponent, data: try CapabilityFiles.read(url), update: nil)
      } catch { self.error = error.localizedDescription }
    }
    .sheet(item: $review) { pick in
      PluginInstallReview(model: model, pick: pick, installed: items ?? []) { id in
        review = nil
        open(id)
      }
    }
  }

  private func load() async {
    do {
      items = try await model.api.call("plugins").items("plugins", as: PluginItem.self)
      error = nil
    } catch { self.error = error.localizedDescription }
  }
}

// MARK: - Install review

/// Shows what a plugin file contains and what it can reach before it is installed or updated.
struct PluginInstallReview: View {
  struct Pick: Identifiable {
    let id = UUID()
    let name: String
    let data: Data
    /// Set when updating this plugin from its detail page.
    let update: PluginItem?
  }
  let model: Workspace
  let pick: Pick
  let installed: [PluginItem]
  let done: (String) -> Void
  @Environment(\.dismiss) private var dismiss
  @State private var agents: [String]?
  @State private var busy = false
  @State private var error: String?

  private var manifest: Value? {
    guard let entries = CapabilityZip.entries(pick.data),
      let found = CapabilityZip.file(entries, named: "plugin.json"),
      let value = try? JSONDecoder().decode(Value.self, from: found.entry.data), !value.fields.isEmpty
    else { return nil }
    return value
  }

  var body: some View {
    let manifest = manifest
    let name = manifest?["name"].text ?? ""
    let existing = pick.update ?? installed.first { $0.name == name && !$0.builtIn }
    VStack(alignment: .leading, spacing: 0) {
      Form {
        Section {
          VStack(alignment: .leading, spacing: 4) {
            Text(existing == nil ? "Install plugin?" : "Update \(existing!.name)?").font(.title2.bold())
            Text(pick.name).foregroundStyle(Ink.support)
          }.listRowBackground(Color.clear).listRowInsets(EdgeInsets())
        }
        if let manifest {
          Section("About") {
            LabeledContent("Name", value: name)
            Text(manifest["description"].text).foregroundStyle(Ink.support)
            if let existing {
              Label("Replaces revision \(existing.revision) with a new revision. The old one stays in its history.",
                    systemImage: "arrow.triangle.2.circlepath").foregroundStyle(Ink.attention)
            }
          }
          Section {
            let skills = manifest["skills"].list.map { $0["name"].text }
            if skills.isEmpty {
              Text("No skills").foregroundStyle(Ink.support)
            } else {
              ForEach(skills, id: \.self) { Label($0, systemImage: "wand.and.stars") }
            }
          } header: {
            Text("Skills")
          } footer: {
            Text("Instructions an assistant reads before a task. A skill grants nothing by itself.")
          }
          Section {
            let mcp = manifest["mcp"].list
            if mcp.isEmpty {
              Text("No connections. This plugin can't reach other services.").foregroundStyle(Ink.support)
            } else {
              ForEach(mcp.indices, id: \.self) { i in
                VStack(alignment: .leading, spacing: 3) {
                  Text(mcp[i]["name"].text).font(.body.weight(.medium))
                  Text("Connects to \(CapabilityText.host(mcp[i]["url"].text)) · \(PluginAuth.label(mcp[i]["auth"].text))")
                    .font(.callout).foregroundStyle(Ink.support)
                  Text(mcp[i]["url"].text).font(.caption).foregroundStyle(Ink.support).textSelection(.enabled)
                }
              }
            }
          } header: {
            Text("What it can reach")
          } footer: {
            Text("Each connection's tools follow its MCP permission profile, which starts at Always Ask.")
          }
        } else {
          Section {
            Label("Rei for Mac couldn't read this file's contents. The server checks the package when you install it.",
                  systemImage: "questionmark.folder").foregroundStyle(Ink.attention)
          }
        }
        if existing == nil, model.agents.count > 1 {
          Section("Available to") { CapabilityAgentPicker(agents: model.agents, selection: $agents, disabled: busy) }
        }
        if let error { Section { InlineError(message: error) } }
      }
      .formStyle(.grouped).scrollContentBackground(.hidden)
      Divider()
      HStack {
        if busy { ProgressView().controlSize(.small) }
        Spacer()
        Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction).disabled(busy)
        Button(existing == nil ? "Install" : "Update") { Task { await install(existing) } }
          .keyboardShortcut(.defaultAction).buttonStyle(.borderedProminent).disabled(busy)
      }.padding(16)
    }
    .frame(minWidth: 520, idealWidth: 580, minHeight: 440, idealHeight: 560)
    .background(Ink.canvas)
    .interactiveDismissDisabled(busy)
  }

  private func install(_ existing: PluginItem?) async {
    busy = true
    error = nil
    defer { busy = false }
    do {
      var body: Value = ["zip": .string(pick.data.base64EncodedString())]
      if let existing { body["expectedRevision"] = .number(Double(existing.revision)) }
      let result = try await model.api.call("plugins/import", method: "POST", body: body)
      let id = result["plugin"]["id"].text
      if existing == nil, let agents {
        try await model.api.call("plugins/\(id.segment)/installation", method: "PATCH",
                                 body: ["agents": .array(agents.map(Value.string))])
      }
      done(id)
    } catch { self.error = error.localizedDescription }
  }
}

// MARK: - Detail

private struct PluginDetail: View {
  let model: Workspace
  let id: String
  let navigate: CapabilityNavigate
  let open: (String?) -> Void
  @State private var data: Value?
  @State private var error: String?
  @State private var actionError: String?
  @State private var notice: String?
  @State private var busy = false
  @State private var editing = false
  @State private var removing: String?
  @State private var history: Value?
  @State private var historyRevision = 0
  @State private var choosing = false
  @State private var review: PluginInstallReview.Pick?

  var body: some View {
    if editing, let plugin = data {
      PluginEditor(model: model, existing: (id, Int(plugin["revision"].numeric)),
                   initial: PluginPackageDraft(plugin["package"])) { saved in
        editing = false
        if saved != nil { Task { await load() } }
      }
    } else {
      page
    }
  }

  private var page: some View {
    let plugin = data
    let item = plugin.flatMap { try? $0.decoded(PluginItem.self) }
    return CapabilityDetailPage(back: "Plugins", title: item?.name ?? "Plugin", subtitle: item?.description,
                                onBack: { open(nil) }) {
      if let item {
        IconButton("Export…", systemImage: "square.and.arrow.up") { Task { await export(item) } }
        if !item.builtIn {
          IconButton("Update from File…", systemImage: "arrow.down.doc") { choosing = true }
          Button("Edit", systemImage: "pencil") { editing = true }
        }
      }
    } content: {
      if let error {
        Section { FailureState(message: error) { Task { await load() } } }
      } else if let plugin, let item {
        Section {
          HStack(spacing: 6) {
            Badge(text: item.kind)
            Badge(text: "Revision \(item.revision)")
            if item.builtIn { Badge(text: "Built-in · Read-only") }
          }
          if let notice { CapabilityNotice(text: notice) }
          if let actionError { InlineError(message: actionError) }
        }
        if !item.builtIn { installation(item) }
        skills(plugin)
        connections(plugin)
        revisions(plugin, item)
        if !item.builtIn {
          Section {
            Button("Remove Plugin…", role: .destructive) { removing = item.name }.disabled(busy)
          } footer: {
            Text("Removes its skills and connections.")
          }
        }
      } else {
        Section { ProgressView("Loading plugin…").frame(maxWidth: .infinity) }
      }
    }
    .task { await load() }
    .confirmDestructive($removing, title: { "Remove \($0)?" },
                        message: { _ in "Its skills and connections are removed. Triggers using its skills will need updating." },
                        action: "Remove Plugin") { _ in Task { await remove() } }
    .fileImporter(isPresented: $choosing, allowedContentTypes: [.zip]) { result in
      do {
        let url = try result.get()
        review = .init(name: url.lastPathComponent, data: try CapabilityFiles.read(url),
                       update: data.flatMap { try? $0.decoded(PluginItem.self) })
      } catch { actionError = error.localizedDescription }
    }
    .sheet(item: $review) { pick in
      PluginInstallReview(model: model, pick: pick, installed: []) { _ in
        review = nil
        notice = "Updated."
        Task { await load() }
      }
    }
  }

  @ViewBuilder private func installation(_ item: PluginItem) -> some View {
    Section("Installation") {
      Toggle("Enabled", isOn: Binding(get: { item.enabled }, set: { on in
        Task { await act { try await install(["enabled": .bool(on)]) } }
      })).disabled(busy)
      Toggle("All agents", isOn: Binding(get: { item.agents == nil }, set: { all in
        Task { await act { try await install(["agents": all ? .null : .array([])]) } }
      })).disabled(busy)
      if let chosen = item.agents {
        ForEach(model.agents) { agent in
          Toggle(agent.name, isOn: Binding(get: { chosen.contains(agent.id) }, set: { on in
            let next = on ? chosen + [agent.id] : chosen.filter { $0 != agent.id }
            Task { await act { try await install(["agents": .array(next.map(Value.string))]) } }
          })).padding(.leading, 16).disabled(busy)
        }
      }
    }
  }

  @ViewBuilder private func skills(_ plugin: Value) -> some View {
    let skills = plugin["package"]["skills"].list
    if !skills.isEmpty {
      Section("Skills") {
        ForEach(skills.indices, id: \.self) { i in
          let name = skills[i]["name"].text
          let files = skills[i]["files"].list
          let skillID = plugin["skills"].list.first { $0["name"].text == name }?["id"].text
          DisclosureGroup {
            Reading(text: CapabilitySkillMarkdown.split(
              files.first { $0["path"].text == "SKILL.md" }?["content"].text ?? "").body, model: model)
              .padding(.vertical, 6)
          } label: {
            HStack {
              Text(name).font(.body.weight(.medium))
              Text("\(files.count) \(files.count == 1 ? "file" : "files")").font(.caption).foregroundStyle(Ink.support)
              Spacer()
              if let skillID, !skillID.isEmpty {
                Button("Open Skill") { navigate(.skills, skillID) }.buttonStyle(.link)
              }
            }
          }
        }
      }
    }
  }

  @ViewBuilder private func connections(_ plugin: Value) -> some View {
    let mcp = plugin["package"]["mcp"].list
    if !mcp.isEmpty {
      let states = plugin.items("connections", as: PluginConnectionState.self)
      Section("Connections") {
        ForEach(mcp.indices, id: \.self) { i in
          let connection = mcp[i]
          let state = states.first { $0.name == connection["name"].text }
          VStack(alignment: .leading, spacing: 6) {
            HStack {
              Text(connection["name"].text).font(.body.weight(.medium))
              Spacer()
              Badge(text: state?.label ?? "Pending", tone: state?.tone ?? .attention)
            }
            Text("\(connection["url"].text) · \(PluginAuth.label(connection["auth"].text))")
              .font(.callout).foregroundStyle(Ink.support).textSelection(.enabled)
            let first = connection["skills"].list.map(\.text)
            if !first.isEmpty { Text("Read first: \(first.joined(separator: ", "))").font(.callout) }
            InlineError(message: state?.error)
            HStack {
              if let connector = state?.connectorId {
                Button("Connection Settings…") { navigate(.connectors, connector) }
              }
              Button("Retry Setup") {
                Task { await act { try await model.api.call("plugins/\(id.segment)/retry", method: "POST", body: [:]) } }
              }.disabled(busy)
            }
          }.padding(.vertical, 2)
        }
      }
    }
  }

  @ViewBuilder private func revisions(_ plugin: Value, _ item: PluginItem) -> some View {
    let revisions = plugin.items("revisions", as: PluginRevisionItem.self)
    if !revisions.isEmpty {
      Section("Revision history") {
        Picker("Revision", selection: Binding(get: { historyRevision }, set: { value in
          historyRevision = value
          Task { await showRevision(value) }
        })) {
          Text("Choose a revision").tag(0)
          ForEach(revisions, id: \.revision) { r in
            Text("Revision \(r.revision) · \(r.author == "agent" ? "by an assistant" : "by you") · \(Format.dateTime(r.createdAt))")
              .tag(r.revision)
          }
        }
        if let revision = revisions.first(where: { $0.revision == historyRevision }), let session = revision.sessionId {
          Button("Open the Chat That Saved It") { openChat(session) }.buttonStyle(.link)
        }
        if let history, historyRevision != 0 {
          let pkg = history["package"]
          LabeledContent("Description", value: pkg["description"].text)
          LabeledContent("Skills", value: pkg["skills"].list.map { $0["name"].text }.joined(separator: ", ").ifEmpty("None"))
          LabeledContent("Connections", value: pkg["mcp"].list.map {
            "\($0["name"].text) (\(CapabilityText.host($0["url"].text)))"
          }.joined(separator: ", ").ifEmpty("None"))
          if !item.builtIn && historyRevision != item.revision {
            Button("Restore as New Revision") {
              Task {
                await act {
                  try await model.api.call("plugins/\(id.segment)", method: "PATCH",
                                           body: ["package": pkg, "expectedRevision": .number(Double(item.revision))])
                  historyRevision = 0
                  self.history = nil
                  notice = "Restored revision as a new revision."
                }
              }
            }.disabled(busy)
          }
        }
      }
    }
  }

  @Environment(\.openWindow) private var openWindow
  private func openChat(_ session: String) {
    model.openChat(session)
    openWindow(id: "main")
  }

  private func load() async {
    do {
      data = try await model.api.call("plugins/\(id.segment)")["plugin"]
      error = nil
    } catch { self.error = error.localizedDescription }
  }

  private func install(_ body: Value) async throws {
    data = try await model.api.call("plugins/\(id.segment)/installation", method: "PATCH", body: body)["plugin"]
  }

  private func act(_ work: () async throws -> Void) async {
    busy = true
    actionError = nil
    notice = nil
    defer { busy = false }
    do {
      try await work()
      await load()
    } catch { actionError = error.localizedDescription }
  }

  private func showRevision(_ revision: Int) async {
    guard revision != 0 else { history = nil; return }
    do {
      history = try await model.api.call("plugins/\(id.segment)", query: ["revision": String(revision)])["plugin"]
    } catch { actionError = error.localizedDescription }
  }

  private func export(_ item: PluginItem) async {
    do {
      if try await CapabilityFiles.export(model, path: "plugins/\(id.segment)/export", name: item.name + ".zip") {
        notice = "Exported \(item.name).zip."
      }
    } catch { actionError = error.localizedDescription }
  }

  private func remove() async {
    busy = true
    defer { busy = false }
    do {
      try await model.api.call("plugins/\(id.segment)", method: "DELETE")
      open(nil)
    } catch { actionError = error.localizedDescription }
  }
}

extension String {
  fileprivate func ifEmpty(_ fallback: String) -> String { isEmpty ? fallback : self }
}

// MARK: - Editor

/// Creates a plugin or saves a new revision. Three tabs keep the parts apart; edits survive switching tabs and a
/// failed save.
struct PluginEditor: View {
  let model: Workspace
  /// The plugin's id and current revision when editing.
  let existing: (id: String, revision: Int)?
  @State private var draft: PluginPackageDraft
  @State private var tab = 0
  @State private var busy = false
  @State private var error: String?
  let done: (String?) -> Void

  init(model: Workspace, existing: (id: String, revision: Int)?, initial: PluginPackageDraft,
       done: @escaping (String?) -> Void) {
    self.model = model
    self.existing = existing
    self.done = done
    _draft = State(initialValue: initial)
  }

  var body: some View {
    VStack(spacing: 0) {
      HStack {
        Text(existing == nil ? "New Plugin" : "Edit \(draft.name)").font(.title2.bold())
        Spacer()
        if busy { ProgressView().controlSize(.small) }
        Button("Cancel") { done(nil) }.keyboardShortcut(.cancelAction).disabled(busy)
        Button("Save Plugin") { Task { await save() } }
          .buttonStyle(.borderedProminent).keyboardShortcut("s").disabled(busy || problem != nil)
      }.padding(.horizontal, 20).padding(.top, 14)
      if let message = error ?? problem {
        InlineError(message: message).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 20)
          .padding(.top, 6)
      }
      PaneTabs(tabs: [(0, "Details"), (1, "Skills (\(draft.skills.count))"), (2, "Connections (\(draft.mcp.count))")],
               selection: $tab) { part in
        Form {
          switch part {
          case 0: details
          case 1: skills
          default: connections
          }
        }.formStyle(.grouped).scrollContentBackground(.hidden)
      }
    }
    .background(Ink.canvas)
  }

  private var problem: String? {
    let name = draft.name.trimmingCharacters(in: .whitespaces)
    if name.range(of: #"^[a-z0-9]+(-[a-z0-9]+)*$"#, options: .regularExpression) == nil {
      return name.isEmpty ? "Give the plugin a name." : "Use lowercase letters, numbers and single hyphens in the name."
    }
    if draft.description.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return "Describe the plugin." }
    if draft.skills.isEmpty && draft.mcp.isEmpty { return "Add at least one skill or connection." }
    if draft.mcp.contains(where: { !$0.url.lowercased().hasPrefix("http") }) {
      return "Give each connection its server address, starting with https://."
    }
    return nil
  }

  @ViewBuilder private var details: some View {
    Section {
      TextField("Name", text: $draft.name, prompt: Text("weekly-report")).disabled(existing != nil || busy)
      VStack(alignment: .leading, spacing: 6) {
        Text("Description")
        TextEditor(text: $draft.description).frame(minHeight: 80).font(.body)
          .scrollContentBackground(.hidden).padding(6).background(Ink.inset, in: RoundedRectangle(cornerRadius: 8))
      }
    } footer: {
      Text(existing == nil ? "Lowercase letters, numbers and single hyphens. The name can't change later."
           : "The name can't change. Saving makes a new revision.")
    }
  }

  @ViewBuilder private var skills: some View {
    ForEach($draft.skills) { $skill in
      Section {
        TextField("Skill name", text: $skill.name)
        VStack(alignment: .leading, spacing: 6) {
          Text("SKILL.md")
          TextEditor(text: $skill.skillMd).font(.system(.callout, design: .monospaced)).frame(minHeight: 180)
            .scrollContentBackground(.hidden).padding(6).background(Ink.inset, in: RoundedRectangle(cornerRadius: 8))
        }
        Button("Remove Skill", role: .destructive) {
          let name = skill.name
          draft.skills.removeAll { $0.id == skill.id }
          for i in draft.mcp.indices { draft.mcp[i].skills.removeAll { $0 == name } }
        }
      }
    }
    Section {
      Button("Add Skill", systemImage: "plus") {
        let name = "skill-\(draft.skills.count + 1)"
        draft.skills.append(.init(
          name: name,
          skillMd: "---\nname: \(name)\ndescription: Describe when to use this skill.\n---\n\nWrite the instructions here.\n",
          files: []))
      }
    }
  }

  @ViewBuilder private var connections: some View {
    ForEach($draft.mcp) { $connection in
      Section {
        TextField("Connection name", text: $connection.name)
        TextField("Server address", text: $connection.url, prompt: Text("https://example.com/mcp"))
        Picker("Authentication", selection: $connection.auth) {
          Text("None").tag("none")
          Text("Sign in with OAuth").tag("oauth")
          Text("API token").tag("token")
        }
        if !draft.skills.isEmpty {
          VStack(alignment: .leading, spacing: 4) {
            Text("Skills to read first")
            ForEach(draft.skills) { skill in
              Toggle(skill.name, isOn: Binding(get: { connection.skills.contains(skill.name) }, set: { on in
                connection.skills.removeAll { $0 == skill.name }
                if on { connection.skills.append(skill.name) }
              }))
            }
          }
        }
        Button("Remove Connection", role: .destructive) { draft.mcp.removeAll { $0.id == connection.id } }
      }
    }
    Section {
      Button("Add Connection", systemImage: "plus") {
        draft.mcp.append(.init(name: "connection-\(draft.mcp.count + 1)", url: "", auth: "none", skills: []))
      }
    } footer: {
      Text("Credentials never go in a plugin. You sign in or add a token on the connector after saving.")
    }
  }

  private func save() async {
    busy = true
    error = nil
    defer { busy = false }
    do {
      let result: Value
      if let existing {
        result = try await model.api.call(
          "plugins/\(existing.id.segment)", method: "PATCH",
          body: ["package": draft.value, "expectedRevision": .number(Double(existing.revision))])
      } else {
        result = try await model.api.call("plugins", method: "POST", body: ["package": draft.value])
      }
      done(result["plugin"]["id"].text)
    } catch { self.error = error.localizedDescription }
  }
}
