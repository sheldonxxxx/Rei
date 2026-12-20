import SwiftUI
import UniformTypeIdentifiers

// Settings → Capabilities → Skills: every skill, standalone or from a plugin. Create, import, open, edit (a new
// version), restore an old version, choose which agents see it, export and delete.

struct CapabilityOwner: Decodable, Hashable {
  let id, name: String
  let enabled: Bool
}

struct SkillItem: Decodable, Identifiable, Hashable {
  let id, name, description: String
  let version: Int
  let agents: [String]?
  let fileCount: Int
  let author: String
  let builtIn: Bool?
  let plugin: CapabilityOwner?
  let createdAt, updatedAt: Double
  var isBuiltIn: Bool { builtIn == true }

  /// Read with the generated contract model (`APIModels.SkillSummary`).
  init(from decoder: Decoder) throws {
    let skill = try APIModels.SkillSummary(from: decoder)
    id = skill.id
    name = skill.name
    description = skill.description
    version = skill.version
    agents = skill.agents
    fileCount = skill.fileCount
    author = skill.author
    builtIn = skill.builtIn
    plugin = skill.plugin.map { CapabilityOwner(id: $0.id, name: $0.name, enabled: $0.enabled) }
    createdAt = skill.createdAt
    updatedAt = skill.updatedAt
  }
}

struct SkillVersionItem: Decodable, Hashable {
  let version: Int
  let author: String
  let sessionId: String?
  let note: String
  let createdAt: Double
}

/// A SKILL.md split into its frontmatter fields and the instructions below it. The server parses for real.
enum CapabilitySkillMarkdown {
  static func split(_ text: String) -> (fields: [(String, String)], body: String) {
    let pattern = #"^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)"#
    guard let range = text.range(of: pattern, options: .regularExpression) else { return ([], text) }
    let block = String(text[range]).components(separatedBy: .newlines).dropFirst().dropLast(2)
    var fields: [(String, String)] = []
    for line in block {
      if let colon = line.firstIndex(of: ":"),
        line[..<colon].range(of: #"^[A-Za-z][\w-]*$"#, options: .regularExpression) != nil
      {
        let value = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
          .trimmingCharacters(in: CharacterSet(charactersIn: "\"'"))
        fields.append((String(line[..<colon]), value))
      } else if !fields.isEmpty, !line.trimmingCharacters(in: .whitespaces).isEmpty {
        fields[fields.count - 1].1 += " " + line.trimmingCharacters(in: .whitespaces)
      }
    }
    return (fields, String(text[range.upperBound...]))
  }

  /// The SKILL.md a new skill starts from. The description is quoted so any text is valid YAML.
  static func new(name: String, description: String, body: String) -> String {
    let quoted = (try? String(decoding: JSONEncoder().encode(description.trimmingCharacters(in: .whitespacesAndNewlines)),
                              as: UTF8.self)) ?? "\"\""
    return "---\nname: \(name)\ndescription: \(quoted)\n---\n\n\(body.trimmingCharacters(in: .whitespacesAndNewlines))\n"
  }
}

struct SkillSettings: View {
  let model: Workspace
  @Binding var open: String?
  let navigate: CapabilityNavigate

  var body: some View {
    if let id = open {
      SkillDetail(model: model, id: id, navigate: navigate) { open = $0 }.id(id)
    } else {
      SkillList(model: model) { open = $0 }
    }
  }
}

// MARK: - List

private struct SkillList: View {
  let model: Workspace
  let open: (String) -> Void
  @State private var items: [SkillItem]?
  @State private var error: String?
  @State private var importError: String?
  @State private var importing = false
  @State private var choosing = false
  @State private var creating = false

  var body: some View {
    SettingsPage(title: "Skills",
                 lead: "Instructions an assistant reads before a task. A skill you add here stands on its own; a plugin’s skills are named plugin/skill.") {
      Section {
        HStack {
          Button(importing ? "Importing…" : "Import a Skill…", systemImage: "square.and.arrow.down") { choosing = true }
            .disabled(importing).help("Import a .zip folder or a single SKILL.md")
          Spacer()
          Button("New Skill", systemImage: "plus") { creating = true }.buttonStyle(.borderedProminent)
        }
        InlineError(message: importError)
      }
      if let error {
        Section { FailureState(message: error) { Task { await load() } } }
      } else if let items {
        if items.isEmpty {
          Section { EmptyState(title: "No skills yet", systemImage: "wand.and.stars",
                               message: "Create a skill, import one, or let an assistant save one from a chat.") }
        } else {
          Section {
            ForEach(items) { skill in
              CapabilityRow(
                systemImage: "wand.and.stars", title: skill.name, detail: skill.description,
                meta: skill.isBuiltIn
                  ? ["Included with Rei", "Read-only"]
                  : [CapabilityText.agents(skill.agents, model.agents), "Updated \(Format.relative(skill.updatedAt))",
                     skill.author == "agent" ? "Saved by an assistant" : "Edited by you"],
                open: { open(skill.id) }
              ) {
                if skill.isBuiltIn {
                  Badge(text: "Built-in")
                } else {
                  Badge(text: skill.plugin.map { "Plugin: \($0.name)" } ?? "Standalone")
                }
                Badge(text: "v\(skill.version)")
                if let plugin = skill.plugin, !plugin.enabled { Badge(text: "Plugin disabled", tone: .attention) }
              }
            }
          }
        }
      } else {
        Section { ProgressView("Loading skills…").frame(maxWidth: .infinity) }
      }
    }
    .task { await load() }
    .fileImporter(isPresented: $choosing,
                  allowedContentTypes: [.zip, UTType(filenameExtension: "md") ?? .plainText, .plainText]) { result in
      Task { await importSkill(result) }
    }
    .sheet(isPresented: $creating) {
      SkillCreateSheet(model: model) { id in
        creating = false
        open(id)
      }
    }
  }

  private func load() async {
    do {
      items = try await model.api.call("skills").items("skills", as: SkillItem.self)
      error = nil
    } catch { self.error = error.localizedDescription }
  }

  private func importSkill(_ result: Result<URL, Error>) async {
    importing = true
    importError = nil
    defer { importing = false }
    do {
      let url = try result.get()
      let data = try CapabilityFiles.read(url)
      let body: Value =
        url.pathExtension.lowercased() == "zip"
        ? ["zip": .string(data.base64EncodedString())]
        : ["files": .array([["path": "SKILL.md", "encoding": "text", "content": .string(String(decoding: data, as: UTF8.self))]])]
      let saved = try await model.api.call("skills", method: "POST", body: body)
      open(saved["skill"]["id"].text)
    } catch { importError = error.localizedDescription }
  }
}

private struct SkillCreateSheet: View {
  let model: Workspace
  let done: (String) -> Void
  @Environment(\.dismiss) private var dismiss
  @State private var name = ""
  @State private var description = ""
  @State private var instructions = ""
  @State private var busy = false
  @State private var error: String?

  private var nameOK: Bool { name.range(of: #"^[a-z0-9]+(-[a-z0-9]+)*$"#, options: .regularExpression) != nil }
  private var ready: Bool {
    nameOK && !description.trimmingCharacters(in: .whitespaces).isEmpty
      && !instructions.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  var body: some View {
    VStack(spacing: 0) {
      Form {
        Section {
          Text("New Skill").font(.title2.bold()).listRowBackground(Color.clear).listRowInsets(EdgeInsets())
        }
        Section {
          TextField("Name", text: $name, prompt: Text("weekly-review"))
          if !name.isEmpty && !nameOK {
            InlineError(message: "Use lowercase letters, numbers and single hyphens.")
          }
          TextField("Description", text: $description, prompt: Text("What it does and when to use it"))
        } footer: {
          Text("The name uses lowercase letters, numbers and single hyphens.")
        }
        Section("Instructions") {
          TextEditor(text: $instructions).font(.body).frame(minHeight: 160).scrollContentBackground(.hidden)
        }
        if let error { Section { InlineError(message: error) } }
      }.formStyle(.grouped).scrollContentBackground(.hidden)
      Divider()
      HStack {
        if busy { ProgressView().controlSize(.small) }
        Spacer()
        Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction).disabled(busy)
        Button(busy ? "Creating…" : "Create Skill") { Task { await create() } }
          .buttonStyle(.borderedProminent).keyboardShortcut(.defaultAction).disabled(!ready || busy)
      }.padding(16)
    }
    .frame(minWidth: 520, idealWidth: 560, minHeight: 460)
    .background(Ink.canvas)
  }

  private func create() async {
    busy = true
    error = nil
    defer { busy = false }
    do {
      let content = CapabilitySkillMarkdown.new(name: name, description: description, body: instructions)
      let saved = try await model.api.call(
        "skills", method: "POST", body: ["files": .array([["path": "SKILL.md", "encoding": "text", "content": .string(content)]])])
      done(saved["skill"]["id"].text)
    } catch { self.error = error.localizedDescription }
  }
}

// MARK: - Detail

private struct SkillDetail: View {
  let model: Workspace
  let id: String
  let navigate: CapabilityNavigate
  let open: (String?) -> Void
  @Environment(\.openWindow) private var openWindow
  @State private var data: Value?
  @State private var viewing: Int?
  @State private var error: String?
  @State private var actionError: String?
  @State private var notice: String?
  @State private var busy = false
  @State private var editing = false
  @State private var text = ""
  @State private var deleting: String?
  @State private var agents: [String]?
  @State private var agentsLoaded = false

  var body: some View {
    let skill = data.flatMap { try? $0["skill"].decoded(SkillItem.self) }
    let version = Int(data?["version"].numeric ?? 0)
    let current = skill.map { $0.version == version } ?? true
    CapabilityDetailPage(back: "Skills", title: skill?.name ?? "Skill", subtitle: skill?.description,
                         onBack: { open(nil) }) {
      if let skill {
        if current && !editing && !skill.isBuiltIn {
          Button("Edit", systemImage: "pencil") { startEditing() }
        }
        IconButton("Export…", systemImage: "square.and.arrow.up") { Task { await export(skill, version, current) } }
        if !skill.isBuiltIn {
          IconButton("Delete…", systemImage: "trash", role: .destructive) { deleting = skill.name }
        }
      }
    } content: {
      if let error {
        Section { FailureState(message: error) { Task { await load() } } }
      } else if let data, let skill {
        Section {
          if skill.isBuiltIn {
            Badge(text: "Built-in · Read-only")
          } else if let plugin = skill.plugin {
            HStack {
              Text("Part of the plugin")
              Button(plugin.name + (plugin.enabled ? "" : " (disabled)")) { navigate(.plugins, plugin.id) }
                .buttonStyle(.link)
            }
          } else {
            Text("Standalone: no plugin owns it").foregroundStyle(Ink.support)
          }
          if !current {
            HStack {
              Label("Showing version \(version). The current one is version \(skill.version).",
                    systemImage: "clock.arrow.circlepath").foregroundStyle(Ink.attention)
              Spacer()
              Button("Back to Current") { viewing = nil }
            }
          }
          if let notice { CapabilityNotice(text: notice) }
          InlineError(message: actionError)
        }
        skillMd(data, version: version)
        otherFiles(data)
        if model.agents.count > 1 && current && !skill.isBuiltIn { whoCanUse(skill) }
        versions(data, skill: skill, showing: version)
      } else {
        Section { ProgressView("Loading skill…").frame(maxWidth: .infinity) }
      }
    }
    .task(id: viewing) { await load() }
    .confirmDestructive($deleting, title: { _ in "Delete this skill?" },
                        message: { "“\($0)” and all its versions will be removed. Triggers that use it will fail until you change them. This can’t be undone." }) { _ in
      Task { await delete() }
    }
  }

  @ViewBuilder private func skillMd(_ data: Value, version: Int) -> some View {
    let content = data["files"].list.first { $0["path"].text == "SKILL.md" }?["content"].text
    Section {
      if editing {
        TextEditor(text: $text).font(.system(.callout, design: .monospaced)).frame(minHeight: 280)
          .scrollContentBackground(.hidden).disabled(busy)
        HStack {
          Text("The name can’t change here. Saving makes a new version; the old one stays in the list.")
            .font(.caption).foregroundStyle(Ink.support)
          Spacer()
          Button("Cancel") { editing = false }.disabled(busy)
          Button(busy ? "Saving…" : "Save") { Task { await saveEdit() } }
            .buttonStyle(.borderedProminent).disabled(busy || text == content)
        }
      } else if let content {
        let parts = CapabilitySkillMarkdown.split(content)
        let extra = parts.fields.filter { $0.0 != "name" && $0.0 != "description" }
        ForEach(extra.indices, id: \.self) { i in
          LabeledContent(extra[i].0, value: extra[i].1)
        }
        Reading(text: parts.body, model: model).textSelection(.enabled).padding(.vertical, 4)
      } else {
        Text("This version has no SKILL.md.").foregroundStyle(Ink.support)
      }
    } header: {
      HStack { Text("SKILL.md"); Badge(text: "v\(version)") }
    }
  }

  @ViewBuilder private func otherFiles(_ data: Value) -> some View {
    let others = data["files"].list.filter { $0["path"].text != "SKILL.md" }
    if !others.isEmpty {
      Section("Other files") {
        ForEach(others.indices, id: \.self) { i in
          DisclosureGroup {
            if others[i]["encoding"].text == "text" {
              SidewaysScroll {
                Text(others[i]["content"].text).font(.system(.caption, design: .monospaced)).textSelection(.enabled)
                  .fixedSize().padding(8)
              }.frame(maxHeight: 260).background(Ink.inset, in: RoundedRectangle(cornerRadius: 8))
            } else {
              Text("A binary file; it can’t be shown here.").font(.caption).foregroundStyle(Ink.support)
            }
          } label: {
            Text(others[i]["path"].text).font(.system(.body, design: .monospaced))
          }
        }
      }
    }
  }

  @ViewBuilder private func whoCanUse(_ skill: SkillItem) -> some View {
    Section("Who can use it") {
      CapabilityAgentPicker(agents: model.agents, selection: $agents, disabled: busy)
      let changed = agentsLoaded && Set(agents ?? ["*"]) != Set(skill.agents ?? ["*"])
      HStack {
        Spacer()
        Button("Save") {
          Task {
            await act {
              try await model.api.call("skills/\(id.segment)", method: "PATCH",
                                       body: ["agents": agents.map { .array($0.map(Value.string)) } ?? .null])
              notice = "Saved who can use it."
            }
          }
        }.disabled(!changed || busy)
      }
    }
  }

  @ViewBuilder private func versions(_ data: Value, skill: SkillItem, showing: Int) -> some View {
    let versions = data.items("versions", as: SkillVersionItem.self)
    Section("Versions") {
      ForEach(versions, id: \.version) { v in
        HStack(alignment: .top) {
          VStack(alignment: .leading, spacing: 3) {
            HStack {
              Text("Version \(v.version)").font(.body.weight(.medium))
              if v.version == skill.version { Badge(text: "Current") }
              if v.version == showing && v.version != skill.version { Badge(text: "Showing", tone: .accent) }
            }
            let meta = [
              skill.isBuiltIn ? "Included with Rei" : v.author == "agent" ? "By an assistant" : "By you",
              v.note, skill.isBuiltIn ? "" : Format.dateTime(v.createdAt),
            ].filter { !$0.isEmpty }
            Text(meta.joined(separator: " · ")).font(.caption).foregroundStyle(Ink.support)
          }
          Spacer()
          if let session = v.sessionId {
            Button("Open Chat") {
              model.openChat(session)
              openWindow(id: "main")
            }.buttonStyle(.link)
          }
          if v.version != showing {
            Button("View") { viewing = v.version == skill.version ? nil : v.version }
              .accessibilityLabel("View version \(v.version)")
          }
          if v.version != skill.version && !skill.isBuiltIn {
            Button("Restore", systemImage: "arrow.uturn.backward") {
              Task {
                await act {
                  try await model.api.call("skills/\(id.segment)", method: "PATCH",
                                           body: ["restore": .number(Double(v.version))])
                  viewing = nil
                  notice = "Restored version \(v.version) as a new version."
                }
              }
            }.disabled(busy).accessibilityLabel("Restore version \(v.version)")
          }
        }
      }
    }
  }

  private func startEditing() {
    text = data?["files"].list.first { $0["path"].text == "SKILL.md" }?["content"].text ?? ""
    editing = true
  }

  private func load() async {
    do {
      let query = viewing.map { ["version": String($0)] } ?? [:]
      let result = try await model.api.call("skills/\(id.segment)", query: query)
      data = result
      error = nil
      if !agentsLoaded, let skill = try? result["skill"].decoded(SkillItem.self) {
        agents = skill.agents
        agentsLoaded = true
      }
    } catch { self.error = error.localizedDescription }
  }

  private func act(_ work: () async throws -> Void) async {
    busy = true
    actionError = nil
    notice = nil
    defer { busy = false }
    do {
      try await work()
      agentsLoaded = false
      await load()
    } catch { actionError = error.localizedDescription }
  }

  private func saveEdit() async {
    guard let data else { return }
    let files: [Value] = data["files"].list.map { file in
      guard file["path"].text == "SKILL.md" else { return file }
      var next = file
      next["encoding"] = "text"
      next["content"] = .string(text)
      return next
    }
    await act {
      try await model.api.call("skills/\(id.segment)", method: "PATCH", body: ["files": .array(files)])
      editing = false
      notice = "Saved as a new version."
    }
  }

  private func export(_ skill: SkillItem, _ version: Int, _ current: Bool) async {
    do {
      let query = current ? [:] : ["version": String(version)]
      if try await CapabilityFiles.export(model, path: "skills/\(id.segment)/export", name: skill.name + ".zip",
                                          query: query) {
        notice = "Exported \(skill.name).zip."
      }
    } catch { actionError = error.localizedDescription }
  }

  private func delete() async {
    busy = true
    defer { busy = false }
    do {
      try await model.api.call("skills/\(id.segment)", method: "DELETE")
      open(nil)
    } catch { actionError = error.localizedDescription }
  }
}
