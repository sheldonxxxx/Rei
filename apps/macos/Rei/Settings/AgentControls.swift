import SwiftUI

// Rows and pickers for the agent editor. Each row says in plain words what the current choice does.

struct AgentSwitchRow: View {
  let label, help: String
  @Binding var isOn: Bool
  var body: some View {
    Toggle(isOn: $isOn) {
      VStack(alignment: .leading, spacing: 2) {
        Text(label)
        Text(help).font(.callout).foregroundStyle(Ink.support).fixedSize(horizontal: false, vertical: true)
      }
    }
    .toggleStyle(.switch)
  }
}

struct AgentChoiceRow: View {
  let label, help: String
  let options: [String]
  let title: (String) -> String
  @Binding var selection: String
  var body: some View {
    Picker(selection: $selection) {
      ForEach(options, id: \.self) { Text(title($0)).tag($0) }
    } label: {
      VStack(alignment: .leading, spacing: 2) {
        Text(label)
        Text(help).font(.callout).foregroundStyle(Ink.support).fixedSize(horizontal: false, vertical: true)
      }
    }
  }
}

/// "All …" (nil, includes what is added later) or "Selected …" (a list, possibly empty).
struct AgentScopeRow: View {
  let label, all, some, help: String
  @Binding var selection: [String]?
  var body: some View {
    Picker(selection: Binding(get: { selection == nil ? "all" : "selected" }, set: { selection = $0 == "all" ? nil : [] })) {
      Text(all).tag("all")
      Text(some).tag("selected")
    } label: {
      VStack(alignment: .leading, spacing: 2) {
        Text(label)
        Text(help).font(.callout).foregroundStyle(Ink.support).fixedSize(horizontal: false, vertical: true)
      }
    }
  }
}

/// The model this agent thinks with, the model of its home chat ("" is the same as the agent's model), and its
/// thinking effort (GET /api/models).
struct AgentModelSection: View {
  let model: Workspace
  let agentName: String
  @Binding var choice: String
  @Binding var homeChoice: String
  @Binding var thinking: String
  @State private var catalog: APIModels.ModelCatalog?
  @State private var failed = false

  private var options: [String] { catalog?.models ?? [] }
  private func label(_ id: String) -> String {
    let text = catalog?.labels?[id] ?? ""
    return text.isEmpty ? id : text
  }
  private var efforts: [String] {
    // Unknown until the catalog loads; a model the catalog lists no levels for supports none.
    let supported = catalog.map { $0.thinkingLevels?[choice] ?? [] }
    return AgentWords.efforts.filter {
      $0 == "off" || $0 == thinking || supported == nil || supported?.contains($0) == true
    }
  }

  var body: some View {
    Section {
      Picker("Model", selection: $choice) {
        if catalog == nil && !failed {
          Text("Loading models…").tag(choice)
        } else if options.isEmpty {
          Text("No models available").tag(choice)
        }
        if !choice.isEmpty && !options.contains(choice) && !options.isEmpty {
          Text("Current model unavailable").tag(choice)
        }
        ForEach(options, id: \.self) { Text(label($0)).tag($0) }
      }
      .disabled(options.isEmpty)
      Text(
        failed
          ? "The model list could not be loaded."
          : catalog != nil && options.isEmpty
            ? "Configure a provider in Settings → Providers."
            : "Applies to all chats with \(agentName), from the next reply."
      ).font(.callout).foregroundStyle(failed ? Ink.error : Ink.support)
      if failed { Button("Try Again") { Task { await load() } } }
      Picker(selection: $homeChoice) {
        Text("Same as agent model").tag("")
        if !homeChoice.isEmpty && !options.contains(homeChoice) {
          Text(options.isEmpty ? label(homeChoice) : "Current model unavailable").tag(homeChoice)
        }
        ForEach(options, id: \.self) { Text(label($0)).tag($0) }
      } label: {
        VStack(alignment: .leading, spacing: 2) {
          Text("Home chat model")
          Text("The model of this agent’s home chat, which answers you and hands work to workers. A fast model keeps it quick.")
            .font(.callout).foregroundStyle(Ink.support).fixedSize(horizontal: false, vertical: true)
        }
      }
      .disabled(options.isEmpty)
      Picker(selection: $thinking) {
        ForEach(efforts, id: \.self) { Text(AgentWords.effort($0)).tag($0) }
      } label: {
        VStack(alignment: .leading, spacing: 2) {
          Text("Thinking effort")
          Text(AgentWords.effortHelp).font(.callout).foregroundStyle(Ink.support)
            .fixedSize(horizontal: false, vertical: true)
        }
      }
    }
    .task { await load() }
  }

  private func load() async {
    failed = false
    do { catalog = try await model.api.call("models").decoded(APIModels.ModelCatalog.self) } catch { failed = true }
  }
}

/// Which connectors the agent may use (GET /api/connectors).
struct AgentConnectorsSection: View {
  let model: Workspace
  @Binding var selected: [String]?
  @State private var connectors: [Value]?
  @State private var failed = false

  var body: some View {
    Section {
      AgentScopeRow(
        label: "Usable connectors", all: "All connectors", some: "Selected connectors",
        help: selected == nil
          ? "Includes connectors added in the future."
          : "Only checked connectors can be used. Leave all unchecked to disable connectors.",
        selection: $selected)
      if let ids = selected {
        if failed {
          HStack {
            InlineError(message: "Could not load connectors.")
            Button("Try Again") { Task { await load() } }
          }
        } else if let connectors {
          if connectors.isEmpty {
            Text("No connectors configured. Add one in Settings → Capabilities → Connectors.")
              .foregroundStyle(Ink.support)
          }
          ForEach(connectors, id: \.self) { connector in
            let id = connector["id"].text
            Toggle(isOn: Binding(
              get: { ids.contains(id) },
              set: { on in selected = on ? (selected ?? []) + [id] : (selected ?? []).filter { $0 != id } })
            ) {
              HStack(spacing: 6) {
                Text(connector["name"].text)
                if connector["status"].text != "connected" {
                  Text("Unavailable").font(.caption).foregroundStyle(Ink.support)
                }
              }
            }
            .toggleStyle(.checkbox)
          }
        } else {
          HStack(spacing: 6) { ProgressView().controlSize(.small); Text("Loading connectors…") }
            .foregroundStyle(Ink.support)
        }
      }
    }
    .task(id: selected == nil) { if selected != nil && connectors == nil { await load() } }
  }

  private func load() async {
    failed = false
    do { connectors = try await model.api.call("connectors")["connectors"].list } catch { failed = true }
  }
}

/// Which Spaces the agent may use (GET /api/spaces?status=all).
struct AgentSpacesPicker: View {
  let model: Workspace
  @Binding var selected: [String]?
  @State private var spaces: [Value]?
  @State private var error: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      if let error {
        HStack {
          InlineError(message: error)
          Button("Try Again") { Task { await load() } }
        }
      } else if let spaces {
        if spaces.isEmpty {
          Text("No Spaces exist yet.").font(.callout).foregroundStyle(Ink.support)
        } else {
          if selected?.isEmpty == true {
            Text("No allowed Spaces selected — this agent cannot access any Spaces.")
              .font(.callout).foregroundStyle(Ink.attention)
          }
          Scroller {
            VStack(alignment: .leading, spacing: 4) {
              ForEach(spaces, id: \.self) { space in
                let id = space["id"].text
                Toggle(space["title"].text.isEmpty ? "Untitled Space" : space["title"].text, isOn: Binding(
                  get: { selected?.contains(id) == true },
                  set: { on in selected = on ? (selected ?? []) + [id] : (selected ?? []).filter { $0 != id } })
                ).toggleStyle(.checkbox)
              }
            }.frame(maxWidth: .infinity, alignment: .leading).padding(8)
          }
          .frame(maxHeight: 200)
          .overlay { RoundedRectangle(cornerRadius: 8).strokeBorder(Ink.divider) }
        }
      } else {
        HStack(spacing: 6) { ProgressView().controlSize(.small); Text("Loading Spaces…") }.foregroundStyle(Ink.support)
      }
    }
    .task { if spaces == nil { await load() } }
  }

  private func load() async {
    error = nil
    do {
      spaces = try await model.api.call("spaces", query: ["status": "all"])["spaces"].list
    } catch {
      self.error = error.localizedDescription
    }
  }
}

/// Knowledge folders the agent may use. Checking a folder includes its subpages; a checked folder covers what is
/// below it (GET /api/knowledge/tree).
struct AgentKnowledgePicker: View {
  let model: Workspace
  @Binding var selected: [String]?
  @State private var nodes: [Value]?
  @State private var error: String?
  @State private var expanded: Set<String> = []
  @State private var search = ""

  private struct Tree {
    var byID: [String: Value] = [:]
    var children: [String: [Value]] = [:]
    init(_ nodes: [Value]) {
      for node in nodes { byID[node["id"].text] = node }
      for node in nodes {
        let parent = node["parentId"].text
        children[byID[parent] == nil ? "" : parent, default: []].append(node)
      }
      let top = children[""] ?? []
      children[""] = top.filter { $0["inbox"].flag } + top.filter { !$0["inbox"].flag }
    }
    func ancestors(_ id: String) -> [String] {
      var out: [String] = []
      var seen: Set<String> = [id]
      var at = byID[id]?["parentId"].text ?? ""
      while !at.isEmpty, byID[at] != nil, seen.insert(at).inserted {
        out.insert(at, at: 0)
        at = byID[at]?["parentId"].text ?? ""
      }
      return out
    }
    func descendants(_ id: String) -> [String] {
      var out: [String] = []
      var seen: Set<String> = [id]
      var stack = children[id] ?? []
      while let next = stack.popLast() {
        let nid = next["id"].text
        guard seen.insert(nid).inserted else { continue }
        out.append(nid)
        stack.append(contentsOf: children[nid] ?? [])
      }
      return out
    }
    func path(_ id: String) -> String {
      (ancestors(id) + [id]).map { byID[$0]?["title"].text ?? $0 }.joined(separator: " › ")
    }
  }

  private struct Row: Identifiable {
    let node: Value
    let depth: Int
    let hasChildren: Bool
    let open: Bool
    var id: String { node["id"].text }
  }

  private func rows(_ tree: Tree) -> [Row] {
    let query = search.trimmingCharacters(in: .whitespaces).lowercased()
    var visible: Set<String>?
    if !query.isEmpty {
      var set = Set<String>()
      for (id, node) in tree.byID
      where node["title"].text.lowercased().contains(query) || tree.path(id).lowercased().contains(query) {
        set.insert(id)
        set.formUnion(tree.ancestors(id))
      }
      visible = set
    }
    var out: [Row] = []
    func walk(_ parent: String, depth: Int, seen: Set<String>) {
      for node in tree.children[parent] ?? [] {
        let id = node["id"].text
        guard !seen.contains(id), visible?.contains(id) ?? true else { continue }
        let kids = (tree.children[id] ?? []).filter { visible?.contains($0["id"].text) ?? true }
        let open = visible != nil || expanded.contains(id)
        out.append(Row(node: node, depth: depth, hasChildren: !kids.isEmpty, open: open))
        if open { walk(id, depth: depth + 1, seen: seen.union([id])) }
      }
    }
    walk("", depth: 0, seen: [])
    return out
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      if let error {
        HStack {
          InlineError(message: error)
          Button("Try Again") { Task { await load() } }
        }
      } else if let nodes {
        let tree = Tree(nodes)
        let chosen = Set(selected ?? [])
        if chosen.isEmpty {
          Text("No allowed folders selected — this agent cannot access any Knowledge pages.")
            .font(.callout).foregroundStyle(Ink.attention)
        }
        if nodes.isEmpty {
          Text("Knowledge has no pages yet.").font(.callout).foregroundStyle(Ink.support)
        } else {
          SearchField(prompt: "Filter folders", text: $search)
          Scroller {
            LazyVStack(alignment: .leading, spacing: 2) {
              ForEach(rows(tree)) { row in line(row, tree: tree, chosen: chosen) }
            }.padding(6)
          }
          .frame(maxHeight: 260)
          .overlay { RoundedRectangle(cornerRadius: 8).strokeBorder(Ink.divider) }
        }
      } else {
        HStack(spacing: 6) { ProgressView().controlSize(.small); Text("Loading Knowledge…") }
          .foregroundStyle(Ink.support)
      }
    }
    .task { if nodes == nil { await load() } }
  }

  private func line(_ row: Row, tree: Tree, chosen: Set<String>) -> some View {
    let id = row.id
    let direct = chosen.contains(id)
    let inherited = tree.ancestors(id).contains { chosen.contains($0) }
    let below = chosen.filter { tree.ancestors($0).contains(id) }.count
    return HStack(spacing: 4) {
      if row.hasChildren {
        Button(row.open ? "Collapse" : "Expand", systemImage: row.open ? "chevron.down" : "chevron.right") {
          if expanded.contains(id) { expanded.remove(id) } else { expanded.insert(id) }
        }
        .labelStyle(.iconOnly).buttonStyle(.borderless).frame(width: 18)
        .accessibilityLabel((row.open ? "Collapse " : "Expand ") + row.node["title"].text)
      } else {
        Color.clear.frame(width: 18, height: 1)
      }
      Toggle(isOn: Binding(
        get: { direct || inherited },
        set: { on in
          var next = selected ?? []
          if on {
            let below = Set(tree.descendants(id))
            next = next.filter { $0 != id && !below.contains($0) } + [id]
          } else {
            next.removeAll { $0 == id }
          }
          selected = next
        })
      ) {
        Label(
          row.node["title"].text.isEmpty ? "Untitled" : row.node["title"].text,
          systemImage: row.node["inbox"].flag ? "tray" : row.hasChildren ? "folder" : "doc.text")
          .fontWeight(direct ? .medium : .regular).lineLimit(1)
      }
      .toggleStyle(.checkbox).disabled(inherited && !direct)
      if row.node["locked"].flag { Image(systemName: "lock").font(.caption).foregroundStyle(Ink.support) }
      Spacer(minLength: 4)
      if inherited {
        Text(direct ? "Covered" : "Included").font(.caption).foregroundStyle(Ink.support)
      } else if !direct && below > 0 {
        Text("\(below) selected").font(.caption).foregroundStyle(Ink.accent)
      }
    }
    .padding(.leading, CGFloat(row.depth) * 16)
  }

  private func load() async {
    error = nil
    do {
      let all = try await model.api.call("knowledge/tree")["pages"].list
      nodes = all
      let tree = Tree(all)
      var open = Set<String>()
      for id in selected ?? [] { open.formUnion(tree.ancestors(id)) }
      if all.count <= 50 {
        for node in tree.children[""] ?? [] where !(tree.children[node["id"].text] ?? []).isEmpty {
          open.insert(node["id"].text)
        }
      }
      expanded = open
    } catch {
      self.error = error.localizedDescription
    }
  }
}
