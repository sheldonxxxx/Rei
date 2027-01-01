import SwiftUI

/// Lets other parts of the app open a Space in the Spaces area.
@MainActor @Observable
final class SpaceRoute {
  static let shared = SpaceRoute()
  var spaceID: String?

  static func open(_ id: String, model: Workspace) {
    shared.spaceID = id
    model.panel = "spaces"
  }
}

struct SpaceSummary: Decodable, Identifiable, Hashable {
  let id, title, description, status, viewKind: String
  let tags: [String]
  let pinned, hasUnreadChanges: Bool
  let revision: Double
  let pairedSessionId: String?
  let updatedAt: Double
  let trashedAt: Double?

  /// Read with the generated contract model (`APIModels.SpaceSummary`), so a field the contract requires must be there.
  init(from decoder: Decoder) throws {
    let space = try APIModels.SpaceSummary(from: decoder)
    id = space.id
    title = space.title
    description = space.description
    status = space.status
    viewKind = space.viewKind
    tags = space.tags
    pinned = space.pinned
    hasUnreadChanges = space.hasUnreadChanges
    revision = Double(space.revision)
    pairedSessionId = space.pairedSessionId
    updatedAt = space.updatedAt
    trashedAt = space.trashedAt
  }
}

/// Spaces: a searchable list beside the open Space, plus Archived and Trash.
struct SpacesArea: View {
  let model: Workspace
  enum Shelf: String, Hashable { case active, archived, trash }
  @State private var shelf: Shelf = .active
  @State private var spaces: [SpaceSummary]?
  @State private var trashedCount = 0
  @State private var error: String?
  @State private var query = ""
  @State private var tag: String?
  @State private var tags: [String] = []
  @State private var open: String?
  @State private var creating = false
  @State private var purging: SpaceSummary?
  @State private var reload = 0

  var body: some View {
    Group {
      if let open {
        SpaceView(id: open, model: model) {
          self.open = nil
          reload += 1
        } changed: {
          reload += 1
        }
        .id(open)
      } else {
        list
      }
    }
    .background(Ink.canvas)
    .task { takeRoute() }
    .onChange(of: SpaceRoute.shared.spaceID) { takeRoute() }
    .onReceive(NotificationCenter.default.publisher(for: .init("OpenReiSpace"))) { note in
      if let id = note.object as? String { open = id }
    }
    .task(id: "\(shelf.rawValue)|\(query)|\(tag ?? "")|\(reload)") { await load() }
    .onChange(of: model.spaceChanges.total) { reload += 1 }
    .task(id: reload) {
      if let result = try? await model.api.call("spaces/tags") { tags = result["tags"].list.map(\.text) }
    }
    .sheet(isPresented: $creating) {
      SpaceCreateSheet(model: model) { id in
        reload += 1
        open = id
      }
    }
    .confirmDestructive(
      $purging, title: { "Delete “\($0.title)” permanently?" },
      message: { _ in "The Space, its data and its history will be deleted. This can’t be undone." },
      action: "Delete Permanently"
    ) { space in
      Task {
        await model.send("spaces/\(space.id.segment)", method: "DELETE", body: ["confirm": .bool(true)])
        reload += 1
      }
    }
  }

  private var list: some View {
    AreaPage(title: "Spaces", subtitle: "Boards, trackers and dashboards you and your agents keep up to date.") {
      if !tags.isEmpty {
        Menu {
          Button("All Tags") { tag = nil }
          Divider()
          ForEach(tags, id: \.self) { name in
            Button(name) { tag = name }
          }
        } label: {
          Label(tag ?? "Tags", systemImage: tag == nil ? "tag" : "tag.fill")
        }.help("Filter by tag")
      }
      Button("New Space", systemImage: "plus") { creating = true }
    } content: {
      Picker("Show", selection: $shelf) {
        Text("Spaces").tag(Shelf.active)
        Text("Archived").tag(Shelf.archived)
        Text(trashedCount > 0 ? "Trash (\(trashedCount))" : "Trash").tag(Shelf.trash)
      }.pickerStyle(.segmented).labelsHidden().frame(maxWidth: 360)
      InlineError(message: error)
      if let spaces {
        if spaces.isEmpty {
          EmptyState(
            title: shelf == .trash ? "Trash is empty" : query.isEmpty ? "No Spaces yet" : "No Spaces match",
            systemImage: shelf == .trash ? "trash" : "square.grid.2x2",
            message: shelf == .active && query.isEmpty
              ? "Ask an agent to make one in a chat, or start from a blueprint with New Space." : nil)
        } else {
          LazyVGrid(columns: [GridItem(.adaptive(minimum: 260), spacing: 14, alignment: .top)], spacing: 14) {
            ForEach(spaces) { space in tile(space) }
          }
        }
      } else {
        ProgressView().frame(maxWidth: .infinity, minHeight: 160)
      }
    }
    .searchable(text: $query, placement: .toolbar, prompt: "Search Spaces")
  }

  private func tile(_ space: SpaceSummary) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 6) {
        Image(systemName: space.viewKind == "canvas" ? "paintbrush.pointed" : "square.grid.2x2")
          .foregroundStyle(Ink.accent)
        Text(space.title).font(.headline).lineLimit(1)
        Spacer(minLength: 4)
        if space.hasUnreadChanges {
          Circle().fill(Ink.attention).frame(width: 8, height: 8).accessibilityLabel("Unread changes")
        }
        if space.pinned { Image(systemName: "pin.fill").font(.caption).foregroundStyle(Ink.support) }
      }
      if !space.description.isEmpty {
        Text(space.description).font(.callout).foregroundStyle(Ink.support).lineLimit(2)
      }
      HStack(spacing: 6) {
        ForEach(space.tags.prefix(3), id: \.self) { Badge(text: $0) }
        Spacer(minLength: 0)
        Text(
          shelf == .trash
            ? "Trashed \(Format.relative(space.trashedAt ?? 0))" : "Updated \(Format.relative(space.updatedAt))"
        ).font(.caption).foregroundStyle(Ink.support)
      }
      if shelf == .trash {
        HStack {
          Button("Restore") {
            Task {
              await model.send("spaces/\(space.id.segment)/restore", body: [:])
              reload += 1
            }
          }
          Button("Delete Permanently…", role: .destructive) { purging = space }
        }.controlSize(.small)
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .card(padding: 14)
    .contentShape(Rectangle())
    .onTapGesture { if shelf != .trash { open = space.id } }
    .accessibilityElement(children: .combine)
    .accessibilityAddTraits(shelf == .trash ? [] : .isButton)
    .accessibilityAction { if shelf != .trash { open = space.id } }
  }

  private func takeRoute() {
    if let id = SpaceRoute.shared.spaceID {
      SpaceRoute.shared.spaceID = nil
      open = id
    }
  }

  private func load() async {
    do {
      if shelf == .trash {
        let result = try await model.api.call("spaces/trash")
        spaces = try result["spaces"].decoded([SpaceSummary].self)
        trashedCount = spaces?.count ?? 0
      } else {
        try await Task.sleep(for: .milliseconds(query.isEmpty ? 0 : 250))
        var args = ["status": shelf.rawValue]
        if !query.isEmpty { args["q"] = query }
        if let tag { args["tag"] = tag }
        let result = try await model.api.call("spaces", query: args)
        let all = try result["spaces"].decoded([SpaceSummary].self)
        spaces = all.filter(\.pinned) + all.filter { !$0.pinned }
        trashedCount = Int(result["trashedCount"].numeric)
      }
      error = nil
    } catch {
      if !Task.isCancelled { self.error = error.localizedDescription }
    }
  }
}

// MARK: - One Space

struct SpaceView: View {
  let id: String
  let model: Workspace
  let close: () -> Void
  let changed: () -> Void
  @State private var detail: SpaceDetailData?
  /// The paired chat once the agent replies or a chat is paired here, until the next reload brings it from the server.
  @State private var pairedSession: String?
  @State private var pairedAgent: String?
  @State private var loadError: String?
  @State private var error: String?
  @State private var editing = false
  @State private var history = false
  @State private var access = false
  @State private var feeds = false
  @State private var trashing = false
  @State private var link: SurfaceLink?
  @Environment(\.openWindow) private var openWindow

  var body: some View {
    let space = detail?.space
    let archived = space?.status == "archived"
    let title = space?.title ?? ""
    let pinned = space?.pinned ?? false
    Group {
      if let detail {
        Scroller {
          VStack(alignment: .leading, spacing: 14) {
            InlineError(message: error)
            if !detail.space.tags.isEmpty {
              HStack(spacing: 6) {
                ForEach(Array(detail.space.tags.prefix(3)), id: \.self) { Badge(text: $0) }
              }
            }
            if !detail.space.description.isEmpty {
              Text(detail.space.description).foregroundStyle(Ink.support)
            }
            if detail.space.status == "archived" {
              Label("Archived: read-only until you unarchive it.", systemImage: "archivebox")
                .foregroundStyle(Ink.support)
            }
            content(detail)
          }
          .padding(24).frame(maxWidth: 1100, alignment: .leading).frame(maxWidth: .infinity)
          // Room under the last row for the folded chat in the corner.
          .padding(.bottom, 72)
        }
        .overlay {
          FloatingChat(
            model: model,
            sessionID: (pairedSession ?? detail.space.pairedSessionId ?? "").nilIfEmpty,
            agentID: (pairedAgent ?? detail.space.pairedAgentId ?? "").nilIfEmpty,
            spaceID: id,
            paired: { session, agent in
              pairedSession = session
              if !agent.isEmpty { pairedAgent = agent }
              changed()
            })
        }
      } else if let loadError {
        FailureState(message: loadError) { Task { await load() } }
      } else {
        ProgressView("Opening Space…").frame(maxWidth: .infinity, maxHeight: .infinity)
      }
    }
    .navigationTitle(title.isEmpty ? "Space" : title)
    .navigationSubtitle(
      space.map { "Revision \($0.revision) · updated \(Format.relative($0.updatedAt))" } ?? "")
    .toolbar {
      ToolbarItem(placement: .navigation) {
        Button("All Spaces", systemImage: "chevron.left", action: close).help("All Spaces")
      }
      if detail != nil {
        ToolbarItem(placement: .automatic) {
          Button(pinned ? "Unpin" : "Pin to sidebar", systemImage: pinned ? "pin.slash" : "pin") {
            Task { await update(["pinned": .bool(!pinned)]) }
          }.help(pinned ? "Unpin" : "Pin to sidebar")
        }
        ToolbarItem(placement: .automatic) {
          Button("History", systemImage: "clock.arrow.circlepath") { history = true }.help("History")
        }
        ToolbarItem(placement: .automatic) {
          Menu {
            Button("Edit Details…", systemImage: "pencil") { editing = true }.disabled(archived)
            Button("Agent Access…", systemImage: "person.2") { access = true }
            Button("Feeds…", systemImage: "arrow.triangle.2.circlepath") { feeds = true }.disabled(archived)
            Divider()
            Button("Export Markdown…", systemImage: "square.and.arrow.down") { export("md") }
            Button("Export HTML…", systemImage: "square.and.arrow.down") { export("html") }
            Divider()
            Button(archived ? "Unarchive" : "Archive", systemImage: "archivebox") {
              Task { await update(["status": .string(archived ? "active" : "archived")]) }
            }
            Button("Move to Trash…", systemImage: "trash", role: .destructive) { trashing = true }
          } label: {
            Label("More", systemImage: "ellipsis.circle")
          }.help("More actions")
        }
      }
    }
    .task(id: model.spaceChanges.version(of: id)) { await load() }
    .sheet(isPresented: $editing) {
      if let detail { SpaceEditSheet(space: detail.raw["space"], model: model) { apply($0) } }
    }
    .sheet(isPresented: $history) {
      if let detail { SpaceHistorySheet(detail: detail.raw, model: model) { apply($0) } }
    }
    .sheet(isPresented: $access) { SpaceAccessSheet(id: id, model: model) }
    .sheet(isPresented: $feeds) {
      if let detail { SpaceFeedsSheet(id: id, initial: detail.raw["feeds"].list, model: model) { Task { await load() } } }
    }
    .sheet(item: $link) { SurfaceLinkSheet(link: $0, model: model) }
    .alert("Move “\(detail?.space.title ?? "")” to Trash?", isPresented: $trashing) {
      Button("Cancel", role: .cancel) {}
      Button("Move to Trash", role: .destructive) {
        Task {
          if await model.send("spaces/\(id.segment)/trash", body: [:]) != nil { close() }
        }
      }
    } message: {
      Text("You can restore it from Trash.")
    }
  }

  private func content(_ detail: SpaceDetailData) -> AnyView {
    let space = detail.space
    let archived = space.status == "archived"
    if space.viewKind == "canvas" {
      return AnyView(SpaceCanvas(
        detail: detail.raw, model: model,
        mutate: { op in
          guard !archived else { throw ClientError.server("This Space is archived.") }
          return try await mutate(op)
        },
        action: { name, context in
          guard !archived else { throw ClientError.server("This Space is archived.") }
          try await canvasAction(name, context)
        },
        openLink: { address in link = SurfaceLink.open(address, model: model) }
      ))
    } else {
      let surface: Value = [
        "surfaceId": .string(space.id), "title": .string(space.title), "revision": .number(Double(space.revision)),
        "state": archived ? "frozen" : "idle",
        "message": ["createSurface": ["components": detail.raw["components"], "dataModel": detail.raw["dataModel"]]],
        "fallback": .string(detail.detail.fallback),
      ]
      var host = SurfaceHost()
      if !archived {
        host.mutate = { op in _ = try await mutate(op) }
        host.send = { request in try await surfaceAction(request) }
      }
      return AnyView(
        SurfaceCard(surface: surface, model: model, space: true, refresh: { Task { await load() } }, host: host, hideHeader: true)
          .id(space.id))
    }
  }

  // MARK: Actions

  private func load() async {
    do {
      let result = try await model.api.call("spaces/\(id.segment)")
      let next = try SpaceDetailData(result["space"])
      // A change of ours may have been answered while this was on its way: never go back to an older revision.
      if next.space.revision >= (detail?.space.revision ?? 0) { show(next) }
      loadError = nil
      if next.space.hasUnreadChanges {
        _ = try? await model.api.call("spaces/\(id.segment)/viewed", method: "POST", body: [:])
        changed()
      }
    } catch {
      if !Task.isCancelled { loadError = error.localizedDescription }
    }
  }

  private func show(_ next: SpaceDetailData) {
    detail = next
    pairedSession = nil
    pairedAgent = nil
  }

  private func apply(_ next: Value) {
    do { show(try SpaceDetailData(next)) } catch { self.error = error.localizedDescription }
    changed()
  }

  private func update(_ body: Value) async {
    do {
      let result = try await model.api.call("spaces/\(id.segment)", method: "PATCH", body: body)
      apply(result["space"])
      error = nil
    } catch { self.error = error.localizedDescription }
  }

  private func mutate(_ op: Value) async throws -> Double {
    var body = op
    body["requestId"] = .string(UUID().uuidString)
    body["baseRevision"] = .number(Double(detail?.space.revision ?? 0))
    do {
      let result = try await model.api.call("spaces/\(id.segment)/mutate", method: "POST", body: body)
      let next = try SpaceDetailData(result["space"])
      show(next)
      return Double(next.space.revision)
    } catch {
      await load()
      throw ClientError.server(surfaceError(error))
    }
  }

  private func surfaceAction(_ request: Value) async throws {
    var body = request
    body["revision"] = .number(Double(detail?.space.revision ?? 0))
    let result = try await model.api.call("spaces/\(id.segment)/actions", method: "POST", body: body)
    acted(result)
  }

  private func canvasAction(_ name: String, _ context: Value) async throws {
    let result = try await model.api.call(
      "spaces/\(id.segment)/actions", method: "POST",
      body: [
        "requestId": .string(UUID().uuidString), "revision": .number(Double(detail?.space.revision ?? 0)),
        "dataModel": detail?.raw["dataModel"] ?? [:],
        "action": [
          "version": "1.0",
          "action": [
            "name": .string(name), "surfaceId": .string(id), "sourceComponentId": "canvas",
            "timestamp": .string(Date().ISO8601Format()), "context": context,
          ],
        ],
      ])
    acted(result)
  }

  private func acted(_ result: Value) {
    // The floating chat follows the paired chat, so the agent's reply shows there.
    if !result["sessionId"].text.isEmpty { pairedSession = result["sessionId"].text }
  }

  private func export(_ format: String) {
    let title = detail?.space.title ?? "Space"
    saveFile(model, path: "spaces/\(id.segment)/export", query: ["format": format], name: title + "." + format)
  }
}

extension String {
  fileprivate var nilIfEmpty: String? { isEmpty ? nil : self }
}

// MARK: - Create

private struct SpaceCreateSheet: View {
  let model: Workspace
  let created: (String) -> Void
  @State private var title = ""
  @State private var description = ""
  @State private var blueprint = ""
  @State private var blueprints: [Value] = []
  @State private var busy = false
  @State private var error: String?
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      Text("New Space").font(.title2.bold())
      TextField("Title", text: $title).textFieldStyle(.roundedBorder)
      TextField("Description (optional)", text: $description).textFieldStyle(.roundedBorder)
      Picker("Start from", selection: $blueprint) {
        Text("Blank Space").tag("")
        ForEach(blueprints, key: "id") { item in
          Text(item["name"].text).tag(item["id"].text)
        }
      }
      if let chosen = blueprints.first(where: { $0["id"].text == blueprint }) {
        Text(chosen["description"].text).font(.callout).foregroundStyle(Ink.support)
          .fixedSize(horizontal: false, vertical: true)
      }
      InlineError(message: error)
      HStack {
        Spacer()
        Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction)
        Button(busy ? "Creating…" : "Create") { Task { await create() } }
          .buttonStyle(.borderedProminent).keyboardShortcut(.defaultAction)
          .disabled(busy || title.trimmingCharacters(in: .whitespaces).isEmpty)
      }
    }
    .padding(24).frame(width: 460)
    .task {
      if let result = try? await model.api.call("spaces/blueprints") { blueprints = result["blueprints"].list }
    }
  }

  private func create() async {
    busy = true
    defer { busy = false }
    var body: Value = ["title": .string(title.trimmingCharacters(in: .whitespacesAndNewlines))]
    if !description.isEmpty { body["description"] = .string(description) }
    if !blueprint.isEmpty { body["blueprintId"] = .string(blueprint) }
    do {
      let result = try await model.api.call("spaces", method: "POST", body: body)
      dismiss()
      created(result["space"]["space"]["id"].text)
    } catch { self.error = error.localizedDescription }
  }
}

// MARK: - Edit details

private struct SpaceEditSheet: View {
  let space: Value
  let model: Workspace
  let saved: (Value) -> Void
  @State private var title = ""
  @State private var description = ""
  @State private var tags = ""
  @State private var allowCdn = false
  @State private var busy = false
  @State private var error: String?
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      Text("Edit Space").font(.title2.bold())
      TextField("Title", text: $title).textFieldStyle(.roundedBorder)
      TextField("Description", text: $description, axis: .vertical).textFieldStyle(.roundedBorder).lineLimit(2...5)
      TextField("Tags, separated by commas", text: $tags).textFieldStyle(.roundedBorder)
      if space["viewKind"] == "canvas" {
        Toggle("Allow approved script libraries (jsDelivr, unpkg, esm.sh, cdnjs)", isOn: $allowCdn)
      }
      InlineError(message: error)
      HStack {
        Spacer()
        Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction)
        Button(busy ? "Saving…" : "Save") { Task { await save() } }
          .buttonStyle(.borderedProminent).keyboardShortcut(.defaultAction)
          .disabled(busy || title.trimmingCharacters(in: .whitespaces).isEmpty)
      }
    }
    .padding(24).frame(width: 460)
    .onAppear {
      title = space["title"].text
      description = space["description"].text
      tags = space["tags"].list.map(\.text).joined(separator: ", ")
      allowCdn = space["canvasAllowCdn"].flag
    }
  }

  private func save() async {
    busy = true
    defer { busy = false }
    var body: Value = [
      "title": .string(title.trimmingCharacters(in: .whitespacesAndNewlines)), "description": .string(description),
      "tags": .array(
        tags.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
          .map { .string($0) }),
    ]
    if space["viewKind"] == "canvas" { body["canvasAllowCdn"] = .bool(allowCdn) }
    do {
      let result = try await model.api.call("spaces/\(space["id"].text.segment)", method: "PATCH", body: body)
      saved(result["space"])
      dismiss()
    } catch { self.error = error.localizedDescription }
  }
}

// MARK: - History

private struct SpaceHistorySheet: View {
  let detail: Value
  let model: Workspace
  let restored: (Value) -> Void
  @State private var selected: Double?
  @State private var revision: Value?
  @State private var error: String?
  @State private var confirming = false
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    let revisions = detail["revisions"].list.sorted { $0["revision"].numeric > $1["revision"].numeric }
    let current = detail["space"]["revision"].numeric
    VStack(spacing: 0) {
      HStack {
        Text("History of “\(detail["space"]["title"].text)”").font(.headline).lineLimit(1)
        Spacer()
        Button("Done") { dismiss() }.keyboardShortcut(.cancelAction)
      }.padding(16)
      Divider()
      HStack(spacing: 0) {
        List(selection: $selected) {
          ForEach(revisions, key: "revision") { item in
            VStack(alignment: .leading, spacing: 2) {
              HStack {
                Text(item["actor"]["name"].text).font(.body.weight(.medium))
                if item["revision"].numeric == current { Badge(text: "Current") }
                if item["hadOutsideContent"].flag { Badge(text: "Outside content", tone: .attention) }
              }
              if !item["summary"].text.isEmpty {
                Text(item["summary"].text).font(.caption).foregroundStyle(Ink.support).lineLimit(2)
              }
              Text(Format.dateTime(item["createdAt"].numeric)).font(.caption).foregroundStyle(Ink.support)
            }.tag(item["revision"].numeric)
          }
        }.frame(width: 260)
        Divider()
        VStack(alignment: .leading, spacing: 10) {
          if let revision, let selected {
            HStack {
              Text("Revision \(Int(selected))").font(.headline)
              Spacer()
              if selected != current && detail["space"]["status"] != "archived" {
                Button("Restore This Version…") { confirming = true }
              }
            }
            InlineError(message: error)
            if !revision["changedPaths"].list.isEmpty {
              Text("Changed: " + revision["changedPaths"].list.map(\.text).joined(separator: ", "))
                .font(.caption).foregroundStyle(Ink.support)
            }
            Scroller {
              if !revision["canvasHtml"].text.isEmpty {
                VStack(alignment: .leading, spacing: 10) {
                  Text("Data").font(.subheadline.weight(.semibold))
                  ChatPre(text: revision["dataModel"] == .null ? "{}" : revision["dataModel"].pretty, maxHeight: 220)
                  Text("Canvas HTML").font(.subheadline.weight(.semibold))
                  ChatPre(text: revision["canvasHtml"].text, maxHeight: 360)
                }.frame(maxWidth: .infinity, alignment: .leading)
              } else if revision["components"] != .null {
                SurfaceCard(
                  surface: [
                    "surfaceId": detail["space"]["id"], "title": detail["space"]["title"], "revision": .number(selected),
                    "state": "frozen",
                    "message": ["createSurface": ["components": revision["components"], "dataModel": revision["dataModel"]]],
                    "fallback": "",
                  ], model: model, space: true, hideHeader: true)
              } else {
                Text("This version is too old to preview. Its summary is all that is kept.")
                  .foregroundStyle(Ink.support)
              }
            }
          } else if selected != nil {
            if let error { FailureState(message: error) } else { ProgressView().frame(maxWidth: .infinity) }
          } else {
            EmptyState(title: "Choose a version", systemImage: "clock.arrow.circlepath")
          }
        }.padding(16).frame(minWidth: 420, maxWidth: .infinity, maxHeight: .infinity)
      }
    }
    .frame(minWidth: 760, minHeight: 500)
    .task(id: selected) {
      guard let selected else { return }
      revision = nil
      error = nil
      do {
        revision = try await model.api.call(
          "spaces/\(detail["space"]["id"].text.segment)/revisions/\(Int(selected))")["revision"]
      } catch { if !Task.isCancelled { self.error = error.localizedDescription } }
    }
    .alert("Restore revision \(Int(selected ?? 0))?", isPresented: $confirming) {
      Button("Cancel", role: .cancel) {}
      Button("Restore") {
        Task {
          do {
            let result = try await model.api.call(
              "spaces/\(detail["space"]["id"].text.segment)/restore-revision", method: "POST",
              body: ["revision": .number(selected ?? 0)])
            restored(result["space"])
            dismiss()
          } catch { self.error = error.localizedDescription }
        }
      }
    } message: {
      Text("The Space shows this version again as a new revision. Nothing is lost.")
    }
  }
}

// MARK: - Access

private struct SpaceAccessSheet: View {
  let id: String
  let model: Workspace
  @State private var agents: [Value]?
  @State private var error: String?
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      Text("Agent Access").font(.title2.bold())
      Text("Choose which agents can see and change this Space.").foregroundStyle(Ink.support)
      InlineError(message: error)
      if let agents {
        Form {
          ForEach(agents, key: "agentId") { agent in
            Toggle(isOn: Binding(get: { agent["hasAccess"].flag }, set: { allow in Task { await set(agent, allow) } })) {
              HStack(spacing: 8) {
                ChatAvatar(avatar: agent["agentAvatar"].text, size: 22)
                VStack(alignment: .leading, spacing: 1) {
                  Text(agent["agentName"].text)
                  Text(
                    agent["scopeMode"] == "all"
                      ? "Sees every Space (\(agent["capability"].text.displayName.lowercased()))"
                      : "Chosen Spaces only (\(agent["capability"].text.displayName.lowercased()))"
                  ).font(.caption).foregroundStyle(Ink.support)
                }
              }
            }
            .disabled(agent["scopeMode"] == "all")
          }
        }.formStyle(.grouped).frame(minHeight: 220)
      } else {
        ProgressView().frame(maxWidth: .infinity, minHeight: 120)
      }
      HStack {
        Spacer()
        Button("Done") { dismiss() }.keyboardShortcut(.defaultAction)
      }
    }
    .padding(24).frame(width: 480)
    .task {
      do { agents = try await model.api.call("spaces/\(id.segment)/access")["agents"].list } catch {
        self.error = error.localizedDescription
      }
    }
  }

  private func set(_ agent: Value, _ allow: Bool) async {
    do {
      let result = try await model.api.call(
        "spaces/\(id.segment)/access", method: "PATCH",
        body: ["updates": .array([["agentId": agent["agentId"], "allow": .bool(allow)]])])
      agents = result["agents"].list
      error = nil
    } catch { self.error = error.localizedDescription }
  }
}

// MARK: - Feeds

private struct SpaceFeedsSheet: View {
  let id: String
  let initial: [Value]
  let model: Workspace
  let changed: () -> Void
  @State private var feeds: [Value] = []
  @State private var adding = false
  @State private var removing: Value?
  @State private var error: String?
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      HStack {
        Text("Feeds").font(.title2.bold())
        Spacer()
        Button("Add Feed", systemImage: "plus") { adding = true }
      }
      Text("A feed keeps part of this Space up to date from a connector tool or an agent, on a schedule.")
        .foregroundStyle(Ink.support)
      InlineError(message: error)
      if feeds.isEmpty {
        EmptyState(title: "No feeds", systemImage: "arrow.triangle.2.circlepath")
      } else {
        Scroller {
          VStack(spacing: 8) {
            ForEach(feeds, key: "id") { feed in
              ObjectRow(
                systemImage: feed["sourceKind"] == "worker_session" ? "person.crop.circle" : "cable.connector",
                title: feed["targetPath"].text,
                subtitle: describe(feed)
              ) {
                Badge(
                  text: feed["status"].text.displayName,
                  tone: feed["status"] == "error" ? .error : feed["status"] == "syncing" ? .accent : .neutral)
                IconButton("Refresh now", systemImage: "arrow.clockwise") { Task { await refresh(feed) } }
                IconButton("Remove feed", systemImage: "trash", role: .destructive) { removing = feed }
              }
            }
          }
        }.frame(maxHeight: 320)
      }
      HStack {
        Spacer()
        Button("Done") { dismiss() }.keyboardShortcut(.defaultAction)
      }
    }
    .padding(24).frame(width: 560)
    .onAppear { feeds = initial }
    .sheet(isPresented: $adding) {
      SpaceFeedEditor(id: id, model: model) { feed in
        feeds.append(feed)
        changed()
      }
    }
    .confirmDestructive(
      $removing, title: { "Remove the feed for \($0["targetPath"].text)?" },
      message: { _ in "The data it already wrote stays in the Space." }, action: "Remove"
    ) { feed in
      Task {
        do {
          try await model.api.call("spaces/\(id.segment)/feeds/\(feed["id"].text.segment)", method: "DELETE")
          feeds.removeAll { $0["id"] == feed["id"] }
          changed()
        } catch { self.error = error.localizedDescription }
      }
    }
  }

  private func describe(_ feed: Value) -> String {
    let config = feed["config"]
    let source =
      feed["sourceKind"] == "worker_session"
      ? "Agent: " + (config["prompt"].text.isEmpty ? "worker" : config["prompt"].text)
      : "Tool: " + config["tool"].text
    let every = feed["intervalSec"] == .null ? "manual" : "every " + Format.duration(ms: feed["intervalSec"].numeric * 1000)
    let last = feed["lastSyncedAt"] == .null ? "never synced" : "synced " + Format.relative(feed["lastSyncedAt"].numeric)
    let failure = feed["lastError"].text.isEmpty ? "" : " · " + feed["lastError"].text
    return [source, every, last].joined(separator: " · ") + failure
  }

  private func refresh(_ feed: Value) async {
    do {
      let result = try await model.api.call(
        "spaces/\(id.segment)/feeds/\(feed["id"].text.segment)/refresh", method: "POST", body: [:])
      if let index = feeds.firstIndex(where: { $0["id"] == feed["id"] }) { feeds[index] = result["feed"] }
      changed()
    } catch { self.error = error.localizedDescription }
  }
}

private struct SpaceFeedEditor: View {
  let id: String
  let model: Workspace
  let created: (Value) -> Void
  @State private var kind = "connector_tool"
  @State private var target = "/"
  @State private var connectors: [Value] = []
  @State private var connector = ""
  @State private var tools: [Value] = []
  @State private var tool = ""
  @State private var args = "{}"
  @State private var transform = ""
  @State private var agent = ""
  @State private var prompt = ""
  @State private var minutes = 60
  @State private var scheduled = true
  @State private var busy = false
  @State private var error: String?
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      Text("Add Feed").font(.title2.bold())
      Form {
        Picker("Source", selection: $kind) {
          Text("Connector tool").tag("connector_tool")
          Text("Agent").tag("worker_session")
        }
        TextField("Writes to (data path)", text: $target, prompt: Text("/items"))
        if kind == "connector_tool" {
          Picker("Connector", selection: $connector) {
            Text("Choose…").tag("")
            ForEach(connectors, key: "id") { Text($0["name"].text).tag($0["id"].text) }
          }
          Picker("Tool", selection: $tool) {
            Text("Choose…").tag("")
            ForEach(tools, key: "name") { Text($0["title"].text.isEmpty ? $0["name"].text : $0["title"].text).tag($0["name"].text) }
          }.disabled(connector.isEmpty)
          TextField("Arguments (JSON)", text: $args, axis: .vertical).font(.system(.body, design: .monospaced))
            .lineLimit(2...5)
          TextField("Use only this part of the result (optional path)", text: $transform)
        } else {
          Picker("Agent", selection: $agent) {
            Text("Choose…").tag("")
            ForEach(model.agents) { Text($0.name).tag($0.id) }
          }
          TextField("What should it fetch?", text: $prompt, axis: .vertical).lineLimit(2...5)
        }
        Toggle("Refresh on a schedule", isOn: $scheduled)
        if scheduled { Stepper("Every \(minutes) minutes", value: $minutes, in: 5...10080, step: 5) }
      }.formStyle(.grouped)
      InlineError(message: error)
      HStack {
        Spacer()
        Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction)
        Button(busy ? "Adding…" : "Add Feed") { Task { await add() } }
          .buttonStyle(.borderedProminent).keyboardShortcut(.defaultAction).disabled(busy || !valid)
      }
    }
    .padding(24).frame(width: 520)
    .task {
      if let result = try? await model.api.call("connectors") { connectors = result["connectors"].list }
    }
    .task(id: connector) {
      tools = []
      tool = ""
      guard !connector.isEmpty else { return }
      if let result = try? await model.api.call("connectors/\(connector.segment)/tools") {
        tools = result["tools"].list
      }
    }
  }

  private var valid: Bool {
    guard target.hasPrefix("/") else { return false }
    return kind == "connector_tool" ? !connector.isEmpty && !tool.isEmpty : !agent.isEmpty && !prompt.isEmpty
  }

  private func add() async {
    busy = true
    defer { busy = false }
    var config: Value = [:]
    if kind == "connector_tool" {
      guard let parsed = try? JSONDecoder().decode(Value.self, from: Data(args.utf8)), !parsed.fields.isEmpty || args.trimmingCharacters(in: .whitespaces) == "{}" else {
        error = "Arguments must be a JSON object."
        return
      }
      config = ["connectorId": .string(connector), "tool": .string(tool), "args": parsed]
      if !transform.isEmpty { config["transformPath"] = .string(transform) }
    } else {
      config = ["agentId": .string(agent), "prompt": .string(prompt)]
    }
    do {
      let result = try await model.api.call(
        "spaces/\(id.segment)/feeds", method: "POST",
        body: [
          "targetPath": .string(target), "sourceKind": .string(kind), "config": config,
          "intervalSec": scheduled ? .number(Double(minutes * 60)) : .null,
        ])
      created(result["feed"])
      dismiss()
    } catch { self.error = error.localizedDescription }
  }
}
