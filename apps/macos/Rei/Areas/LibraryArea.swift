import SwiftUI
import UniformTypeIdentifiers

/// Where the file list looks: everything, favorites, Trash, or one folder.
enum LibraryScope: Hashable {
  case all, favorites, trash
  case folder(String)
}

/// The Library: folders beside the file list, and the selected file's details on wide windows.
struct LibraryArea: View {
  let model: Workspace

  @State private var scope: LibraryScope = .all
  @State private var query = ""
  @State private var type: LibraryPreviewKind?
  @State private var origin = ""
  @AppStorage("library.sort") private var sort = "recent"

  @State private var list: LibraryList?
  /// What `list` was loaded for.
  @State private var listKey: LoadKey?
  @State private var loadError: String?
  @State private var loading = true
  @State private var loadingMore = false
  @State private var revision = 0
  @State private var selection = Set<String>()
  @State private var busy = false
  @State private var error: String?

  @State private var preview: LibraryFile?
  @State private var info: LibraryFile?
  @State private var uploading = false
  @State private var uploadTarget: String?
  @State private var nameSheet: LibraryNameRequest?
  @State private var moveSheet: LibraryMoveRequest?
  @State private var purging: [LibraryFile]?
  @State private var removingFolder: LibraryFolder?
  @State private var dropTargeted = false

  private var files: [LibraryFile] { list?.files ?? [] }
  private var folders: [LibraryFolder] { list?.folders ?? [] }
  private var selected: [LibraryFile] { files.filter { selection.contains($0.id) } }
  private var filtered: Bool { !query.isEmpty || type != nil || !origin.isEmpty }
  private var currentFolder: LibraryFolder? {
    if case .folder(let id) = scope { return folders.first { $0.id == id } }
    return nil
  }
  private var scopeTitle: String {
    switch scope {
    case .all: "All files"
    case .favorites: "Favorites"
    case .trash: "Trash"
    case .folder: currentFolder?.name ?? "Folder"
    }
  }

  var body: some View {
    GeometryReader { geometry in
      let wide = geometry.size.width >= 920
      let roomForFolders = geometry.size.width >= 640
      VStack(spacing: 0) {
        if type != nil || !origin.isEmpty {
          filterChips
          Divider()
        }
        HStack(spacing: 0) {
          if roomForFolders {
            LibraryFolderPane(
              folders: folders, scope: $scope, busy: busy,
              newFolder: { parent in nameSheet = .newFolder(parent: parent) },
              rename: { nameSheet = .renameFolder($0) },
              move: { moveSheet = .folder($0) },
              remove: { removingFolder = $0 },
              upload: { urls, folder in Task { await upload(urls, to: folder) } }
            )
            .frame(width: 214)
            Divider()
          }
          VStack(spacing: 0) {
            if !roomForFolders { compactScope }
            fileList(wide: wide)
            if !selection.isEmpty && (selection.count > 1 || !wide) { selectionBar(wide: wide) }
          }
          .frame(minWidth: 300, maxWidth: .infinity)
          if wide, selection.count == 1, let file = selected.first {
            Divider()
            LibraryFileInspector(
              file: file, folders: folders, model: model, changed: reload,
              actions: actions
            )
            .id(file.id)
            .frame(width: 340)
          }
        }
      }
      .navigationTitle("Library")
      .navigationSubtitle(scopeTitle)
      .searchable(text: $query, placement: .toolbar, prompt: "Search library")
      .toolbar {
        ToolbarItem(placement: .automatic) {
          Menu {
            Picker("Type", selection: $type) {
              Text("All types").tag(LibraryPreviewKind?.none)
              ForEach(LibraryPreviewKind.filters, id: \.self) { kind in Text(kind.label).tag(Optional(kind)) }
            }
            Picker("Origin", selection: $origin) {
              Text("All origins").tag("")
              Text("Uploaded").tag("upload")
              Text("Agent-created").tag("agent")
            }
            if type != nil || !origin.isEmpty {
              Divider()
              Button("Reset Filters") {
                type = nil
                origin = ""
              }
            }
          } label: {
            Label(
              "Filter",
              systemImage: type != nil || !origin.isEmpty
                ? "line.3.horizontal.decrease.circle.fill" : "line.3.horizontal.decrease.circle")
          }
          .help("Filter by type or origin")
        }
        ToolbarItem(placement: .automatic) {
          Menu {
            Picker("Sort by", selection: $sort) {
              Text("Recently updated").tag("recent")
              Text("Oldest updated").tag("oldest")
              Text("Name").tag("name")
            }.pickerStyle(.inline)
            Divider()
            Button("Refresh") { reload() }.keyboardShortcut("r")
          } label: {
            Label("View options", systemImage: "arrow.up.arrow.down")
          }
          .help("Sort and refresh")
        }
        ToolbarItem(placement: .primaryAction) {
          Menu {
            Button("Upload Files…", systemImage: "square.and.arrow.up") { startUpload(into: currentFolder?.id) }
            Button("New Folder…", systemImage: "folder.badge.plus") { nameSheet = .newFolder(parent: currentFolder) }
          } label: {
            Label("New", systemImage: "plus")
          } primaryAction: {
            startUpload(into: currentFolder?.id)
          }
          .disabled(busy || scope == .trash)
          .help("Upload files, or choose New Folder")
        }
      }
    }
    .background(Ink.canvas)
    .task(id: loadKey) {
      await load()
    }
    .task { await openRoute() }
    .onChange(of: LibraryRoute.shared.fileID) { Task { await openRoute() } }
    .fileImporter(isPresented: $uploading, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
      if case .success(let urls) = result { Task { await upload(urls, to: uploadTarget) } }
    }
    .sheet(item: $preview) { file in
      LibraryPreviewSheet(file: file, model: model)
    }
    .sheet(item: $info) { file in
      VStack(spacing: 0) {
        LibraryFileInspector(file: file, folders: folders, model: model, changed: reload, actions: actions)
        Divider()
        HStack {
          Spacer()
          Button("Done") { info = nil }.keyboardShortcut(.cancelAction)
        }.padding(12)
      }
      .frame(minWidth: 380, idealWidth: 420, minHeight: 480, idealHeight: 620)
      .background(Ink.canvas)
    }
    .sheet(item: $nameSheet) { request in
      LibraryNameSheet(request: request) { name in try await save(request, name: name) }
    }
    .sheet(item: $moveSheet) { request in
      LibraryMoveSheet(request: request, folders: folders) { target in try await move(request, to: target) }
    }
    .sheet(isPresented: Binding(get: { purging != nil }, set: { if !$0 { purging = nil } })) {
      if let purging {
        LibraryPurgeSheet(files: purging, model: model) {
          // Whatever was deleted goes from the list, also when a later file could not be.
          defer { reload() }
          for file in purging {
            do {
              try await model.api.call("files/\(file.id.segment)", method: "DELETE", body: ["confirm": .bool(true)])
            } catch ClientError.missing(_) {
              // Gone already, as after an earlier try that got this far.
            }
            selection.remove(file.id)
          }
        }
      }
    }
    .confirmDestructive(
      $removingFolder, title: { "Remove the folder “\($0.name)”?" },
      message: { _ in "Its files and folders move to the top of Library. No files are deleted." },
      action: "Remove Folder"
    ) { folder in
      Task {
        await run {
          try await model.api.call("library/folders/\(folder.id.segment)", method: "DELETE")
          if scope == .folder(folder.id) { scope = .all }
        }
      }
    }
  }

  // MARK: Filters

  private var filterChips: some View {
    HStack(spacing: 6) {
      if let type { chip("Type: \(type.label)") { self.type = nil } }
      if !origin.isEmpty { chip("Origin: \(origin == "upload" ? "Uploaded" : "Agent-created")") { origin = "" } }
      Spacer()
    }
    .padding(.horizontal, 20).padding(.vertical, 8)
  }

  private func chip(_ text: String, remove: @escaping () -> Void) -> some View {
    Button(action: remove) {
      HStack(spacing: 4) {
        Text(text)
        Image(systemName: "xmark")
      }
      .font(.caption.weight(.medium)).padding(.horizontal, 8).padding(.vertical, 3)
      .background(Ink.selected, in: Capsule())
    }
    .buttonStyle(.plain).accessibilityLabel("Remove filter \(text)")
  }

  /// When folders are hidden, a menu keeps every place reachable.
  private var compactScope: some View {
    HStack {
      Menu {
        Picker("Show", selection: $scope) {
          Text("All files").tag(LibraryScope.all)
          Text("Favorites").tag(LibraryScope.favorites)
          Text("Trash").tag(LibraryScope.trash)
        }.pickerStyle(.inline)
        if !folders.isEmpty {
          Picker("Folders", selection: $scope) {
            ForEach(LibraryFolderPane.flatten(folders), id: \.folder.id) { entry in
              Text(String(repeating: "   ", count: entry.depth) + entry.folder.name).tag(LibraryScope.folder(entry.folder.id))
            }
          }.pickerStyle(.inline)
        }
        Divider()
        Button("New Folder…") { nameSheet = .newFolder(parent: currentFolder) }
        if let currentFolder {
          Button("Rename Folder…") { nameSheet = .renameFolder(currentFolder) }
          Button("Move Folder…") { moveSheet = .folder(currentFolder) }
          Button("Remove Folder…") { removingFolder = currentFolder }
        }
      } label: {
        Label(scopeTitle, systemImage: scope == .trash ? "trash" : "folder")
      }.fixedSize()
      Spacer()
    }
    .padding(.horizontal, 16).padding(.vertical, 8)
  }

  // MARK: Files

  @ViewBuilder private func fileList(wide: Bool) -> some View {
    VStack(spacing: 0) {
      InlineError(message: error).padding(.horizontal, 16).padding(.top, error == nil ? 0 : 10)
      if busy {
        HStack(spacing: 6) {
          ProgressView().controlSize(.small)
          Text("Saving changes…")
        }.foregroundStyle(Ink.support).padding(.top, 8)
      }
      if loading && list == nil {
        ProgressView("Loading library…").frame(maxWidth: .infinity, maxHeight: .infinity)
      } else if let loadError, list == nil {
        FailureState(message: loadError) { reload() }.frame(maxHeight: .infinity)
      } else if files.isEmpty {
        emptyState.frame(maxWidth: .infinity, maxHeight: .infinity)
      } else {
        List(selection: $selection) {
          ForEach(files) { file in
            LibraryFileRow(file: file, model: model).tag(file.id)
          }
          if list?.nextCursor != nil {
            HStack {
              Spacer()
              Button(loadingMore ? "Loading…" : "Load More") { Task { await loadMore() } }.disabled(loadingMore)
              Spacer()
            }
            .selectionDisabled()
          }
        }
        .listStyle(.inset)
        .scrollContentBackground(.hidden)
        .contextMenu(forSelectionType: String.self) { ids in
          contextMenu(for: files.filter { ids.contains($0.id) }, wide: wide)
        } primaryAction: { ids in
          if let file = files.first(where: { ids.contains($0.id) }) { preview = file }
        }
        .onKeyPress(.space) {
          guard let file = selected.first else { return .ignored }
          preview = file
          return .handled
        }
        .onDeleteCommand {
          guard !selected.isEmpty else { return }
          if scope == .trash { purging = selected } else { Task { await patch(selected, ["trashed": .bool(true)]) } }
        }
        .accessibilityLabel("Files")
      }
    }
    .overlay {
      if dropTargeted {
        RoundedRectangle(cornerRadius: 12).strokeBorder(Ink.accent, style: StrokeStyle(lineWidth: 2, dash: [6]))
          .padding(6).allowsHitTesting(false)
          .overlay(alignment: .bottom) {
            Label("Drop to upload to \(currentFolder?.name ?? "Library")", systemImage: "square.and.arrow.up")
              .padding(.horizontal, 12).padding(.vertical, 6).background(Ink.card, in: Capsule()).padding(16)
          }
      }
    }
    .dropDestination(for: URL.self) { urls, _ in
      let local = urls.filter(\.isFileURL)
      guard !local.isEmpty, scope != .trash else { return false }
      Task { await upload(local, to: currentFolder?.id) }
      return true
    } isTargeted: { dropTargeted = $0 && scope != .trash }
  }

  @ViewBuilder private var emptyState: some View {
    VStack(spacing: 12) {
      if filtered {
        EmptyState(title: "No matching files", systemImage: "magnifyingglass",
                   message: "Try another search or clear your filters.")
        Button("Clear Filters") {
          query = ""
          type = nil
          origin = ""
        }
      } else {
        switch scope {
        case .trash:
          EmptyState(title: "Trash is empty", systemImage: "trash", message: "Files in Trash are kept for 30 days.")
        case .favorites:
          EmptyState(title: "No favorites yet", systemImage: "star", message: "Favorite files to find them here.")
        default:
          EmptyState(title: "No files here yet", systemImage: "folder",
                     message: "Upload files, drop them here from Finder, or save them from a chat.")
          Button("Upload Files…", systemImage: "square.and.arrow.up") { startUpload(into: currentFolder?.id) }
            .buttonStyle(.borderedProminent).disabled(busy)
        }
      }
    }
  }

  @ViewBuilder private func contextMenu(for chosen: [LibraryFile], wide: Bool) -> some View {
    if chosen.isEmpty {
      Button("Upload Files…") { startUpload(into: currentFolder?.id) }.disabled(scope == .trash)
      Button("New Folder…") { nameSheet = .newFolder(parent: currentFolder) }
    } else {
      if chosen.count == 1, let file = chosen.first {
        Button("Quick Look") { preview = file }
        if !wide { Button("Show Info") { info = file } }
        Button("Save As…") { documentSaveAs(model, path: file.current.contentPath, name: file.name) }
        if file.trashedAt == nil {
          Button("Rename…") { nameSheet = .renameFile(file) }
        }
        Divider()
      }
      if scope == .trash {
        Button("Restore") { Task { await patch(chosen, ["trashed": .bool(false)]) } }
        Button("Delete Permanently…", role: .destructive) { purging = chosen }
      } else {
        if chosen.count == 1, let file = chosen.first {
          useInChat(file)
        }
        if chosen.contains(where: { !$0.favorite }) {
          Button("Add to Favorites") { Task { await patch(chosen, ["favorite": .bool(true)]) } }
        }
        if chosen.contains(where: \.favorite) {
          Button("Remove from Favorites") { Task { await patch(chosen, ["favorite": .bool(false)]) } }
        }
        Button("Move To…") { moveSheet = .files(chosen) }
        Divider()
        Button("Move to Trash") { Task { await patch(chosen, ["trashed": .bool(true)]) } }
      }
    }
  }

  @ViewBuilder private func useInChat(_ file: LibraryFile) -> some View {
    if model.agents.count > 1 {
      Menu("Use in Chat") {
        ForEach(model.agents) { agent in
          Button(agent.name) { Task { await model.libraryUseInChat([file], agentID: agent.id) } }
        }
      }
    } else if let agent = model.agents.first {
      Button("Use in Chat") { Task { await model.libraryUseInChat([file], agentID: agent.id) } }
    }
  }

  private func selectionBar(wide: Bool) -> some View {
    let chosen = selected
    return VStack(spacing: 0) {
      Divider()
      HStack(spacing: 8) {
        Text("\(selection.count) selected").font(.callout.weight(.medium))
        Button("Clear") { selection = [] }.buttonStyle(.borderless)
        Spacer(minLength: 4)
        if chosen.count == 1, !wide, let file = chosen.first {
          IconButton("Show Info", systemImage: "info.circle") { info = file }
          IconButton("Quick Look", systemImage: "eye") { preview = file }
        }
        if scope == .trash {
          Button("Restore") { Task { await patch(chosen, ["trashed": .bool(false)]) } }
          Button("Delete Permanently…", role: .destructive) { purging = chosen }
        } else {
          IconButton("Add to Favorites", systemImage: "star") { Task { await patch(chosen, ["favorite": .bool(true)]) } }
          IconButton("Remove from Favorites", systemImage: "star.slash") {
            Task { await patch(chosen, ["favorite": .bool(false)]) }
          }
          IconButton("Move To…", systemImage: "folder") { moveSheet = .files(chosen) }
          IconButton("Move to Trash", systemImage: "trash") { Task { await patch(chosen, ["trashed": .bool(true)]) } }
        }
      }
      .disabled(busy)
      .padding(.horizontal, 16).padding(.vertical, 8)
      .background(Ink.inset)
    }
  }

  // MARK: Actions

  private var actions: LibraryFileActions {
    LibraryFileActions(
      preview: { preview = $0 },
      rename: { nameSheet = .renameFile($0) },
      move: { moveSheet = .files([$0]) },
      purge: { purging = [$0] },
      patch: { file, body in await patch([file], body) }
    )
  }

  private func reload() { revision += 1 }

  private func startUpload(into folder: String?) {
    uploadTarget = folder
    uploading = true
  }

  private func run(_ work: () async throws -> Void) async {
    busy = true
    error = nil
    defer { busy = false }
    do {
      try await work()
    } catch {
      self.error = error.localizedDescription
    }
    reload()
  }

  private func patch(_ chosen: [LibraryFile], _ body: Value) async {
    await run {
      for file in chosen { try await model.api.call("files/\(file.id.segment)", method: "PATCH", body: body) }
    }
  }

  private func upload(_ urls: [URL], to folder: String?) async {
    guard !urls.isEmpty else { return }
    await run {
      for url in urls {
        try await model.api.call(
          "files", method: "POST", query: folder.map { ["folder": $0] } ?? [:], file: url)
      }
    }
  }

  private func save(_ request: LibraryNameRequest, name: String) async throws {
    switch request {
    case .newFolder(let parent):
      let result = try await model.api.call(
        "library/folders", method: "POST", body: ["name": .string(name), "parentId": parent.map { .string($0.id) } ?? .null])
      let id = result["folder"]["id"].text
      if !id.isEmpty { scope = .folder(id) }
    case .renameFolder(let folder):
      try await model.api.call(
        "library/folders/\(folder.id.segment)", method: "PATCH",
        body: ["name": .string(name), "parentId": folder.parentId.map { .string($0) } ?? .null])
    case .renameFile(let file):
      try await model.api.call("files/\(file.id.segment)", method: "PATCH", body: ["name": .string(name)])
    }
    reload()
  }

  private func move(_ request: LibraryMoveRequest, to target: String?) async throws {
    let parent: Value = target.map { .string($0) } ?? .null
    switch request {
    case .files(let chosen):
      for file in chosen {
        try await model.api.call("files/\(file.id.segment)", method: "PATCH", body: ["folderId": parent])
      }
    case .folder(let folder):
      try await model.api.call(
        "library/folders/\(folder.id.segment)", method: "PATCH", body: ["name": .string(folder.name), "parentId": parent])
    }
    reload()
  }

  private var queryItems: [String: String] {
    var items: [String: String] = ["sort": sort]
    if !query.isEmpty { items["q"] = query }
    if let type { items["type"] = type.rawValue }
    if !origin.isEmpty { items["origin"] = origin }
    switch scope {
    case .all: break
    case .favorites: items["favorite"] = "1"
    case .trash: items["trash"] = "1"
    case .folder(let id): items["folder"] = id
    }
    return items
  }

  private var loadKey: LoadKey {
    LoadKey(scope: scope, query: query, type: type, origin: origin, sort: sort, revision: revision)
  }

  private func load() async {
    loading = true
    let key = loadKey
    do {
      try await Task.sleep(for: .milliseconds(query.isEmpty ? 120 : 300))
      let result = try await model.api.call("files", query: queryItems).decoded(LibraryList.self)
      try Task.checkCancellation()
      list = result
      listKey = key
      loadError = nil
      selection.formIntersection(result.files.map(\.id))
      if case .folder(let id) = scope, !result.folders.contains(where: { $0.id == id }) { scope = .all }
    } catch {
      guard !Task.isCancelled else { return }
      loadError = error.localizedDescription
      list = nil
    }
    loading = false
  }

  private func loadMore() async {
    let key = loadKey
    guard let cursor = list?.nextCursor, listKey == key, !loadingMore else { return }
    loadingMore = true
    defer { loadingMore = false }
    var items = queryItems
    items["cursor"] = cursor
    do {
      let next = try await model.api.call("files", query: items).decoded(LibraryList.self)
      // Another folder, filter or order is showing by now: this page is not part of it.
      guard loadKey == key, listKey == key, list?.nextCursor == cursor else { return }
      list?.files += next.files.filter { file in !files.contains { $0.id == file.id } }
      list?.folders = next.folders
      list?.nextCursor = next.nextCursor
    } catch { if loadKey == key { self.error = error.localizedDescription } }
  }

  /// Another area asked to show a file (a Knowledge link, a chat): open its preview.
  private func openRoute() async {
    guard let id = LibraryRoute.shared.fileID else { return }
    LibraryRoute.shared.fileID = nil
    do {
      let detail = try await model.api.call("files/\(id.segment)").decoded(LibraryDetail.self)
      scope = detail.file.trashedAt != nil ? .trash : detail.file.folderId.map { .folder($0) } ?? .all
      selection = [detail.file.id]
      preview = detail.file
    } catch { self.error = error.localizedDescription }
  }

  private struct LoadKey: Equatable {
    let scope: LibraryScope
    let query: String
    let type: LibraryPreviewKind?
    let origin, sort: String
    let revision: Int
  }
}

/// What the inspector asks the area to do, so dialogs and reloads stay in one place.
struct LibraryFileActions {
  let preview: (LibraryFile) -> Void
  let rename: (LibraryFile) -> Void
  let move: (LibraryFile) -> Void
  let purge: (LibraryFile) -> Void
  let patch: (LibraryFile, Value) async -> Void
}

// MARK: - Rows

struct LibraryFileRow: View {
  let file: LibraryFile
  let model: Workspace
  var body: some View {
    HStack(spacing: 10) {
      LibraryFileIcon(file: file, model: model, size: 30)
      VStack(alignment: .leading, spacing: 2) {
        HStack(spacing: 4) {
          if file.favorite {
            Image(systemName: "star.fill").font(.caption).foregroundStyle(Ink.attention).accessibilityLabel("Favorite")
          }
          Text(file.name).lineLimit(1).truncationMode(.middle)
        }
        Text(file.meta).font(.caption).foregroundStyle(Ink.support).lineLimit(1)
      }
      Spacer(minLength: 8)
      Text(Format.relative(file.trashedAt ?? file.updatedAt)).font(.caption).foregroundStyle(Ink.support)
        .lineLimit(1).help(Format.dateTime(file.updatedAt))
    }
    .padding(.vertical, 3)
    .accessibilityElement(children: .combine)
  }
}

/// An image thumbnail for pictures, a type symbol for everything else.
struct LibraryFileIcon: View {
  let file: LibraryFile
  let model: Workspace
  var size: CGFloat = 30
  @State private var image: NSImage?

  private var thumbnailed: Bool {
    file.kind == .image && ["png", "jpg", "jpeg", "gif", "webp", "avif"].contains((file.name as NSString).pathExtension.lowercased())
  }

  var body: some View {
    Group {
      if let image {
        Image(nsImage: image).resizable().scaledToFill()
      } else {
        Image(systemName: file.kind.symbol(for: file.name)).font(.system(size: size * 0.5)).foregroundStyle(Ink.accent)
      }
    }
    .frame(width: size, height: size)
    .background(Ink.inset, in: RoundedRectangle(cornerRadius: size / 5))
    .clipShape(RoundedRectangle(cornerRadius: size / 5))
    .accessibilityHidden(true)
    .task(id: file.current.versionId) {
      guard thumbnailed else { return }
      image = await LibraryThumbnails.image(for: file.current, model: model)
    }
  }
}

// MARK: - Folders

struct LibraryFolderPane: View {
  let folders: [LibraryFolder]
  @Binding var scope: LibraryScope
  let busy: Bool
  let newFolder: (LibraryFolder?) -> Void
  let rename: (LibraryFolder) -> Void
  let move: (LibraryFolder) -> Void
  let remove: (LibraryFolder) -> Void
  let upload: ([URL], String?) -> Void

  struct Node: Identifiable {
    let folder: LibraryFolder
    var children: [Node]?
    var id: String { folder.id }
  }

  static func tree(_ folders: [LibraryFolder]) -> [Node] {
    let ids = Set(folders.map(\.id))
    var byParent: [String: [LibraryFolder]] = [:]
    for folder in folders {
      let parent = folder.parentId.flatMap { ids.contains($0) ? $0 : nil } ?? ""
      byParent[parent, default: []].append(folder)
    }
    var seen = Set<String>()
    func build(_ parent: String) -> [Node] {
      (byParent[parent] ?? []).compactMap { folder in
        guard seen.insert(folder.id).inserted else { return nil }
        let children = build(folder.id)
        return Node(folder: folder, children: children.isEmpty ? nil : children)
      }
    }
    return build("")
  }

  static func flatten(_ folders: [LibraryFolder]) -> [(folder: LibraryFolder, depth: Int)] {
    var out: [(LibraryFolder, Int)] = []
    func walk(_ nodes: [Node], _ depth: Int) {
      for node in nodes {
        out.append((node.folder, depth))
        walk(node.children ?? [], depth + 1)
      }
    }
    walk(tree(folders), 0)
    return out
  }

  var body: some View {
    List(selection: Binding(get: { Optional(scope) }, set: { if let next = $0 { scope = next } })) {
      Section("Library") {
        Label("All Files", systemImage: "tray.full").tag(LibraryScope.all)
          .dropDestination(for: URL.self) { urls, _ in drop(urls, into: nil) }
        Label("Favorites", systemImage: "star").tag(LibraryScope.favorites)
        Label("Trash", systemImage: "trash").tag(LibraryScope.trash)
      }
      Section {
        OutlineGroup(Self.tree(folders), children: \.children) { node in
          Label(node.folder.name, systemImage: "folder").lineLimit(1)
            .tag(LibraryScope.folder(node.folder.id))
            .dropDestination(for: URL.self) { urls, _ in drop(urls, into: node.folder.id) }
            .contextMenu {
              Button("New Folder Inside…") { newFolder(node.folder) }
              Button("Rename…") { rename(node.folder) }
              Button("Move To…") { move(node.folder) }
              Divider()
              Button("Remove Folder…") { remove(node.folder) }
            }
        }
      } header: {
        HStack {
          Text("Folders")
          Spacer()
          Button("New Folder", systemImage: "plus") { newFolder(nil) }
            .labelStyle(.iconOnly).buttonStyle(.borderless).help("New folder").disabled(busy)
        }
      }
    }
    .listStyle(.sidebar)
    .accessibilityLabel("Folders")
  }

  private func drop(_ urls: [URL], into folder: String?) -> Bool {
    let local = urls.filter(\.isFileURL)
    guard !local.isEmpty else { return false }
    upload(local, folder)
    return true
  }
}
