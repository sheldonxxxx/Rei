import SwiftUI
import UniformTypeIdentifiers

struct Area: Identifiable {
  let id, name, icon, path, key: String
  var group: String {
    switch id {
    case "history": "memory"
    case "agents": "agents"
    case "approvals": "chat"
    case "activity": "operations"
    case "account": "auth"
    case "grants": "approvals"
    default: id
    }
  }
  init(_ id: String, _ name: String, _ icon: String, _ path: String = "", _ key: String = "") {
    self.id = id
    self.name = name
    self.icon = icon
    self.path = path.isEmpty ? id : path
    self.key = key.isEmpty ? id : key
  }
  static let main = [
    Area("history", "Search history", "magnifyingglass", "history/search", "hits"),
    Area("approvals", "Approvals", "hand.raised"),
    Area("library", "Library", "folder", "files", "files"),
    Area("knowledge", "Knowledge", "book", "knowledge/tree", "pages"),
    Area("spaces", "Spaces", "square.grid.2x2"),
    Area("triggers", "Triggers", "clock.arrow.circlepath"),
    Area("memory", "Memory", "brain"),
    Area("activity", "Activity", "waveform.path.ecg", "background", "jobs"),
  ]
  static let preferences = [
    Area("agents", "Agents", "person.2"), Area("models", "Models", "cpu"),
    Area("providers", "Providers", "cloud", "providers", "connections"),
    Area("connectors", "Connectors", "cable.connector"), Area("skills", "Skills", "wand.and.stars"),
    Area("plugins", "Plugins", "puzzlepiece.extension"), Area("settings", "Runtime", "gearshape", "settings/behavior"),
    Area("embedding", "Embeddings", "point.3.connected.trianglepath.dotted", "embedding/setup"),
    Area("usage", "Usage", "chart.bar"), Area("devices", "Devices", "laptopcomputer.and.iphone"),
    Area("account", "Account", "person.crop.circle", "auth/passkeys", "passkeys"),
    Area("notifications", "Notifications", "bell"), Area("grants", "Permissions", "lock.shield"),
    Area("imports", "Imports", "square.and.arrow.down"), Area("advanced", "All tools", "slider.horizontal.3"),
  ]
  static let all = main + preferences
  var create: String {
    switch id {
    case "library": "files"
    case "knowledge": "knowledge/pages"
    case "memory": "memory/lines"
    case "providers", "agents", "skills", "plugins", "connectors", "triggers", "spaces": path
    default: ""
    }
  }
  var itemPath: String {
    switch id {
    case "knowledge": "knowledge/pages"
    case "memory": "memory/lines"
    case "account": "auth/passkeys"
    default: path
    }
  }
}

struct Library: View {
  let area: Area
  let model: Workspace
  @State private var content: Value?
  @State private var query = ""
  @State private var error: String?
  @State private var selected: Operation?
  @State private var record: Value = [:]
  @State private var reload = UUID()
  @State private var choosing = false
  @State private var page: Value?
  @State private var spaceID: String?
  @State private var loading = false
  @State private var period = "30d"
  @State private var folder = "All"

  private var records: [Value] {
    guard let content else { return [] }
    if area.id == "memory" {
      return content["profile"].list
        + content["agents"].list.filter { $0["agentId"].text == model.agentID }.flatMap { $0["lines"].list }
    }
    return content[area.key].list
  }

  var body: some View {
    VStack(spacing: 0) {
      HStack(spacing: 12) {
        Image(systemName: "magnifyingglass").foregroundStyle(Ink.support)
        TextField("Search \(area.name.lowercased())", text: $query).textFieldStyle(.plain)
        if !query.isEmpty { Button("Clear", systemImage: "xmark.circle.fill") { query = "" }.labelStyle(.iconOnly) }
        Button("Refresh", systemImage: "arrow.clockwise") { reload = UUID() }.labelStyle(.iconOnly).help("Refresh")
        Button("Tools", systemImage: "slider.horizontal.3") { choosing = true }.help("More tools")
        if let create = Operation.all.first(where: { $0.path == area.create && $0.method == "POST" }) {
          Button(area.id == "library" ? "Upload" : "New", systemImage: "plus") {
            record = [:]
            selected = create
          }.buttonStyle(.borderedProminent).buttonBorderShape(.capsule)
        }
      }.padding(16)
      Divider()
      if area.id == "usage" {
        Picker("Period", selection: $period) {
          ForEach(["today", "7d", "30d", "month", "year", "all"], id: \.self) { Text($0.displayName) }
        }.pickerStyle(.segmented).padding(.horizontal).padding(.top, 8)
          .onChange(of: period) { reload = UUID() }
      }
      if ["library", "knowledge", "spaces"].contains(area.id) {
        Picker("Show", selection: $folder) {
          Text("All").tag("All")
          if area.id == "library" { Text("Favorites").tag("Favorites") }
          if area.id == "spaces" { Text("Archived").tag("Archived") }
          Text("Trash").tag("Trash")
        }.pickerStyle(.segmented).labelsHidden().padding(.horizontal).padding(.top, 8)
          .onChange(of: folder) { reload = UUID() }
      }
      Scroller {
        LazyVStack(alignment: .leading, spacing: 10) {
          if area.id == "notifications" {
            NotificationPreferences()
            DeviceCategories(model: model)
            PushPreferences(model: model)
          }
          if area.id == "account" { RegisterPasskey(model: model) { reload = UUID() } }
          if area.id == "advanced" || area.id == "imports" {
            ToolList(group: area.id == "imports" ? "imports" : nil, filter: query) { selected = $0 }
          } else if let error {
            Text(error).foregroundStyle(Ink.error).textSelection(.enabled)
            Button("Try again") { reload = UUID() }
          } else if let content {
            if area.id == "usage" { UsageChart(data: content) }
            let rows = records.filter { item in
              query.isEmpty || ["history", "library", "spaces"].contains(area.id)
                || item.title.localizedCaseInsensitiveContains(query)
                || item["description"].text.localizedCaseInsensitiveContains(query)
            }
            if area.id == "approvals" {
              if rows.isEmpty { ContentUnavailableView("No pending approvals", systemImage: "checkmark.circle") }
              ForEach(rows, id: \.self) { row in
                if let approval = try? row.decoded(Approval.self) {
                  VStack(alignment: .leading, spacing: 6) {
                    Button(row["sessionTitle"].text, systemImage: "bubble.left") {
                      model.openChat(row["sessionId"].text)
                    }
                    ApprovalView(approval: approval, model: model) { reload = UUID() }
                  }
                }
              }
            } else if !records.isEmpty || content[area.key].isArray || area.id == "memory" {
              if rows.isEmpty { ContentUnavailableView("No results", systemImage: area.icon) }
              ForEach(rows.indices, id: \.self) { index in
                RecordRow(item: rows[index], area: area, model: model) { op in
                  record = rows[index]
                  selected = op
                } openPage: {
                  if area.id == "spaces" { spaceID = rows[index]["id"].text } else { page = rows[index] }
                }
                .id(rows[index]["id"].text + "-\(index)")
              }
              if !content["nextCursor"].text.isEmpty || !content["next"].text.isEmpty {
                Button("Load more") { Task { await load(more: true) } }.disabled(loading)
              }
            } else {
              RecordDetails(value: content).padding(16).paper()
            }
            if Area.preferences.contains(where: { $0.id == area.id }) {
              ToolList(group: area.id == "grants" ? "approvals" : area.group, filter: query) {
                record = [:]
                selected = $0
              }
            }
          } else if !loading && area.id == "history" {
            ContentUnavailableView("Search across conversations", systemImage: "text.magnifyingglass")
          }
          if loading { ProgressView().frame(maxWidth: .infinity) }
        }.padding(20).frame(maxWidth: 920).frame(maxWidth: .infinity)
      }
    }
    .task(id: reload) { await load() }
    .task(id: query) {
      guard ["history", "library", "spaces"].contains(area.id) else { return }
      do { try await Task.sleep(for: .milliseconds(320)) } catch { return }
      reload = UUID()
    }
    .sheet(isPresented: $choosing) {
      ToolPicker(group: area.id == "grants" ? "approvals" : area.group) { op in
        record = [:]
        choosing = false
        selected = op
      }
    }
    .sheet(isPresented: Binding(get: { spaceID != nil }, set: { if !$0 { spaceID = nil } })) {
      if let spaceID { SpaceSheet(id: spaceID, model: model) }
    }
    .sheet(item: $selected) { operation in
      OperationSheet(operation: operation, model: model, record: record) { reload = UUID() }
    }
    .sheet(isPresented: Binding(get: { page != nil }, set: { if !$0 { page = nil } })) {
      if let page { KnowledgeEditor(id: page["id"].text, model: model) { reload = UUID() } }
    }
  }

  private func load(more: Bool = false) async {
    guard !["imports", "advanced"].contains(area.id) else { return }
    error = nil
    if !more { content = nil }
    if area.id == "history" && query.isEmpty { return }
    loading = true
    defer { loading = false }
    var args: [String: String] = [:]
    if ["history", "library", "spaces"].contains(area.id), !query.isEmpty { args["q"] = query }
    var path = area.path
    if area.id == "usage" { args["period"] = period }
    if folder == "Trash" {
      if area.id == "library" {
        args["trash"] = "1"
      } else {
        path = area.id + "/trash"
        args = [:]
      }
    } else if folder == "Archived" {
      args["status"] = "archived"
    } else if folder == "Favorites" {
      args["favorite"] = "1"
    }
    if more, let content {
      if area.id == "library" {
        args["cursor"] = content["nextCursor"].text
      } else {
        args["before"] = content["next"].text
      }
    }
    do {
      var result = try await model.api.call(path, query: args)
      try Task.checkCancellation()
      if more { result[area.key] = .array(records + result[area.key].list) }
      content = result
    } catch {
      if !Task.isCancelled { self.error = error.localizedDescription }
    }
  }
}

struct RecordRow: View {
  let item: Value
  let area: Area
  let model: Workspace
  let select: (Operation) -> Void
  let openPage: () -> Void
  @State private var expanded = false
  @State private var detail: Value?
  @State private var preview = false
  var body: some View {
    let prefix = area.itemPath + "/{id}"
    let operations = Operation.all.filter { $0.path == prefix || $0.path.hasPrefix(prefix + "/") }
    VStack(alignment: .leading, spacing: 12) {
      HStack(spacing: 12) {
        Image(systemName: area.icon).foregroundStyle(Ink.accent)
        Button {
          switch area.id {
          case "approvals": model.openChat(item["sessionId"].text)
          case "history": model.openChat(item["sessionId"].text, message: item["messageId"].text)
          case "library": preview = true
          case "knowledge", "spaces": openPage()
          default: expanded.toggle()
          }
        } label: {
          VStack(alignment: .leading, spacing: 5) {
            Text(item["sessionTitle"].text.isEmpty ? item.title : item["sessionTitle"].text)
              .font(.headline).lineLimit(2)
            let subtitle = ["snippet", "startText", "summary", "description", "status", "kind", "model", "doc"].map {
              item[$0].text
            }.first { !$0.isEmpty }
            if let subtitle { Text(subtitle).foregroundStyle(Ink.support).lineLimit(3) }
          }.frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
        }.buttonStyle(.plain)
        if area.id == "triggers", let op = operations.first(where: { $0.path.hasSuffix("/run") }) {
          Button("Run now", systemImage: "play.circle") { select(op) }.labelStyle(.iconOnly).help("Run now")
        }
        if area.id == "library" {
          Button("Save As", systemImage: "arrow.down.circle") {
            saveFile(model, path: "files/\(item["id"].text)/content", name: item["name"].text)
          }.labelStyle(.iconOnly).help("Save As")
        }
        if !operations.isEmpty {
          Menu("Actions", systemImage: "ellipsis.circle") {
            ForEach(operations) { op in Button(op.title) { select(op) } }
          }.menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize().labelStyle(.iconOnly).help("Actions")
        }
        Button("Details", systemImage: expanded ? "chevron.up" : "chevron.down") { expanded.toggle() }
          .labelStyle(.iconOnly).buttonStyle(.borderless).help("Details")
      }
      if expanded {
        Divider()
        if area.id == "spaces", let detail, let space = try? SpaceDetailData(detail["space"]) {
          SpaceContent(detail: space, model: model) {
            Task {
              do { self.detail = try await model.api.call("spaces/" + item["id"].text) } catch { model.report(error) }
            }
          }
        }
        RecordDetails(value: detail ?? item)
          .task {
            if operations.contains(where: { $0.reading && $0.path == prefix }), !item["id"].text.isEmpty {
              do { detail = try await model.api.call(area.itemPath + "/" + item["id"].text) } catch {
                model.report(error)
              }
            }
          }
      }
    }.padding(16).paper()
      .sheet(isPresented: $preview) {
        DocumentPreview(
          item: PreviewItem(path: "files/" + item["id"].text + "/content", name: item["name"].text), model: model)
      }
  }
}

struct RecordDetails: View {
  let value: Value
  var body: some View {
    VStack(alignment: .leading, spacing: 9) {
      switch value {
      case .array(let values):
        if values.isEmpty { Text("None").foregroundStyle(Ink.support) }
        ForEach(values.indices, id: \.self) { i in
          if values[i].fields.isEmpty && !values[i].isArray {
            Text(values[i].text).textSelection(.enabled)
          } else {
            DisclosureGroup(values[i].title.isEmpty ? "Item \(i+1)" : values[i].title) {
              AnyView(RecordDetails(value: values[i])).padding(.leading, 10)
            }
          }
        }
      case .object(let fields):
        ForEach(fields.keys.sorted(), id: \.self) { key in
          let entry = value[key]
          if entry.isArray || !entry.fields.isEmpty {
            DisclosureGroup(key.displayName + (entry.isArray ? " (\(entry.list.count))" : "")) {
              AnyView(RecordDetails(value: entry)).padding(.leading, 10)
            }
          } else if entry != .null {
            LabeledContent(key.displayName) {
              if let url = URL(string: entry.text), url.scheme == "https", url.host != nil {
                Link(entry.text, destination: url)
              } else if key.hasSuffix("At"), entry.numeric > 1_000_000_000_000 {
                Text(Date(timeIntervalSince1970: entry.numeric / 1000), format: .dateTime)
              } else {
                Text(entry.text).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
              }
            }
          }
        }
      default: Text(value.text).textSelection(.enabled)
      }
    }.frame(maxWidth: .infinity, alignment: .leading)
  }
}

@MainActor
func saveFile(_ model: Workspace, path: String, query: [String: String] = [:], name: String) {
  let panel = NSSavePanel()
  panel.nameFieldStringValue = (name as NSString).lastPathComponent
  guard panel.runModal() == .OK, let url = panel.url else { return }
  Task {
    do { try await model.api.download(path, to: url, query: query) } catch { model.report(error) }
  }
}
