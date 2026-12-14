import SwiftUI
import UniformTypeIdentifiers

/// The selected file: actions, details, versions and where it is used.
struct LibraryFileInspector: View {
  let file: LibraryFile
  let folders: [LibraryFolder]
  let model: Workspace
  let changed: () -> Void
  let actions: LibraryFileActions

  enum Tab: Hashable { case info, versions, usage }
  @State private var tab: Tab = .info
  @State private var detail: LibraryDetail?
  @State private var pages: [LibraryPageRef]?
  @State private var error: String?
  @State private var busy = false
  @State private var refresh = 0
  @State private var uploadingVersion = false
  @State private var versionPreview: LibraryVersion?

  private var trashed: Bool { file.trashedAt != nil }

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      VStack(alignment: .leading, spacing: 10) {
        HStack(alignment: .top, spacing: 12) {
          LibraryFileIcon(file: file, model: model, size: 52)
          VStack(alignment: .leading, spacing: 3) {
            Text(file.name).font(.title3.bold()).lineLimit(3).textSelection(.enabled)
            Text(file.meta).font(.callout).foregroundStyle(Ink.support)
            if let trashedAt = file.trashedAt {
              Badge(text: "In Trash since \(Format.relative(trashedAt))", tone: .attention, systemImage: "trash")
            }
          }
        }
        HStack(spacing: 6) {
          Button("Quick Look", systemImage: "eye") { actions.preview(file) }
            .buttonStyle(.borderedProminent).help("Preview this file (Space in the list)")
          Spacer(minLength: 4)
          IconButton("Save As…", systemImage: "square.and.arrow.down") {
            documentSaveAs(model, path: file.current.contentPath, name: file.name)
          }
          if trashed {
            Button("Restore") { Task { await actions.patch(file, ["trashed": .bool(false)]) } }
            IconButton("Delete Permanently…", systemImage: "trash.slash", role: .destructive) { actions.purge(file) }
          } else {
            IconButton(file.favorite ? "Remove from Favorites" : "Add to Favorites",
                       systemImage: file.favorite ? "star.fill" : "star") {
              Task { await actions.patch(file, ["favorite": .bool(!file.favorite)]) }
            }
            Menu {
              Button("Rename…") { actions.rename(file) }
              Button("Move To…") { actions.move(file) }
              if model.agents.count > 1 {
                Menu("Use in Chat") {
                  ForEach(model.agents) { agent in
                    Button(agent.name) { Task { await model.libraryUseInChat([file], agentID: agent.id) } }
                  }
                }
              } else if let agent = model.agents.first {
                Button("Use in Chat") { Task { await model.libraryUseInChat([file], agentID: agent.id) } }
              }
              Divider()
              Button("Move to Trash") { Task { await actions.patch(file, ["trashed": .bool(true)]) } }
            } label: {
              Label("More", systemImage: "ellipsis.circle")
            }
            .menuIndicator(.hidden).labelStyle(.iconOnly).fixedSize().help("More file actions")
          }
        }
        InlineError(message: error)
      }
      .padding(16)
      Divider()
      PaneTabs(tabs: [(Tab.info, "Info"), (.versions, "Versions"), (.usage, "Used In")], selection: $tab) { tab in
        Scroller {
          VStack(alignment: .leading, spacing: 12) {
            switch tab {
            case .info: infoTab
            case .versions: versionsTab
            case .usage: usageTab
            }
          }.padding(16).frame(maxWidth: .infinity, alignment: .leading)
        }
      }
    }
    .background(Ink.canvas)
    .task(id: "\(file.id)#\(file.updatedAt)#\(refresh)") { await load() }
    .fileImporter(isPresented: $uploadingVersion, allowedContentTypes: [.item]) { result in
      if case .success(let url) = result { Task { await uploadVersion(url) } }
    }
    .sheet(item: $versionPreview) { version in
      DocumentPreview(
        item: PreviewItem(path: version.contentPath, name: file.name), model: model, versions: detail?.versions ?? [])
    }
  }

  @ViewBuilder private var infoTab: some View {
    Grid(alignment: .leadingFirstTextBaseline, horizontalSpacing: 12, verticalSpacing: 8) {
      row("Type", file.current.mediaType)
      row("Size", Format.bytes(file.current.size))
      row("Created", "\(Format.dateTime(file.createdAt)) · \(file.creator)")
      row("Updated", Format.dateTime(file.updatedAt))
      row("Folder", detail?.folder?.name ?? folders.first { $0.id == file.folderId }?.name ?? "Library")
      row("Origin", file.originLabel)
      row("Version", "\(Int(file.current.number))")
    }
  }

  private func row(_ label: String, _ value: String) -> some View {
    GridRow {
      Text(label).foregroundStyle(Ink.support).gridColumnAlignment(.trailing)
      Text(value).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
    }
  }

  @ViewBuilder private var versionsTab: some View {
    if !trashed {
      Button("Upload New Version…", systemImage: "square.and.arrow.up") { uploadingVersion = true }.disabled(busy)
    }
    if let detail {
      ForEach(detail.versions) { version in
        let isCurrent = version.versionId == detail.file.current.versionId
        VStack(alignment: .leading, spacing: 4) {
          HStack(spacing: 6) {
            Text("Version \(Int(version.number))").font(.body.weight(.medium))
            if isCurrent { Badge(text: "Current") }
            Spacer(minLength: 4)
            IconButton("Preview version \(Int(version.number))", systemImage: "eye") { versionPreview = version }
            IconButton("Save version \(Int(version.number)) As…", systemImage: "square.and.arrow.down") {
              documentSaveAs(model, path: version.contentPath, name: version.name)
            }
          }
          Text("\(version.creator) · \(Format.dateTime(version.createdAt)) · \(Format.bytes(version.size))")
            .font(.caption).foregroundStyle(Ink.support)
          if version.name != detail.file.name {
            Text(version.name).font(.caption).foregroundStyle(Ink.support).lineLimit(1)
          }
          if !isCurrent && !trashed {
            Button("Restore as New Version") { Task { await restore(version, base: detail.file.current.versionId) } }
              .controlSize(.small).disabled(busy)
              .help("Makes a copy of this version the newest one. Nothing is overwritten.")
          }
        }
        .padding(10).frame(maxWidth: .infinity, alignment: .leading)
        .background(Ink.card, in: RoundedRectangle(cornerRadius: 10))
        .overlay { RoundedRectangle(cornerRadius: 10).strokeBorder(Ink.divider) }
      }
    } else {
      ProgressView().frame(maxWidth: .infinity)
    }
  }

  @ViewBuilder private var usageTab: some View {
    Text("Chats").font(.headline)
    if let detail {
      if detail.chats.isEmpty {
        Text("No chats use this file.").foregroundStyle(Ink.support)
      }
      ForEach(detail.chats) { chat in
        Button { model.openChat(chat.id) } label: {
          Label(chat.title.isEmpty ? "Untitled chat" : chat.title, systemImage: "bubble.left").lineLimit(1)
        }.buttonStyle(.link).help("Open this chat")
      }
    } else {
      ProgressView()
    }
    Text("Knowledge pages").font(.headline).padding(.top, 6)
    if let pages {
      if pages.isEmpty { Text("No Knowledge pages link to this file.").foregroundStyle(Ink.support) }
      ForEach(pages) { page in
        Button {
          KnowledgeRoute.shared.pageID = page.id
          model.panel = "knowledge"
        } label: {
          Label(page.title, systemImage: "doc.text").lineLimit(1)
        }.buttonStyle(.link).help(page.path ?? "Open in Knowledge")
      }
    } else {
      ProgressView()
    }
  }

  private func load() async {
    do {
      let result = try await model.api.call("files/\(file.id.segment)").decoded(LibraryDetail.self)
      try Task.checkCancellation()
      detail = result
      error = nil
    } catch {
      if !Task.isCancelled { self.error = error.localizedDescription }
    }
    if let usage = try? await model.api.call("knowledge/file-usage/\(file.id.segment)") {
      pages = (try? usage["pages"].decoded([LibraryPageRef].self)) ?? []
    } else {
      pages = []
    }
  }

  private func restore(_ version: LibraryVersion, base: String) async {
    busy = true
    defer { busy = false }
    do {
      try await model.api.call(
        "files/\(file.id.segment)/restore-version", method: "POST",
        body: ["versionId": .string(version.versionId), "baseVersionId": .string(base)])
      error = nil
      refresh += 1
      changed()
    } catch {
      self.error = error.localizedDescription + " Reload the file and try again."
      refresh += 1
    }
  }

  private func uploadVersion(_ url: URL) async {
    guard let base = detail?.file.current.versionId else { return }
    busy = true
    defer { busy = false }
    do {
      try await model.api.call(
        "files/\(file.id.segment)/versions", method: "POST", query: ["baseVersionId": base], file: url)
      error = nil
      refresh += 1
      changed()
    } catch {
      self.error = error.localizedDescription
      refresh += 1
    }
  }
}

/// Quick Look for a Library file, with its versions to switch between.
struct LibraryPreviewSheet: View {
  let file: LibraryFile
  let model: Workspace
  @State private var versions: [LibraryVersion] = []
  var body: some View {
    DocumentPreview(item: PreviewItem(path: file.current.contentPath, name: file.name), model: model, versions: versions)
      .task(id: file.id) {
        if let detail = try? await model.api.call("files/\(file.id.segment)").decoded(LibraryDetail.self) {
          versions = detail.versions
        }
      }
  }
}

// MARK: - Dialogs

enum LibraryNameRequest: Identifiable {
  case newFolder(parent: LibraryFolder?)
  case renameFolder(LibraryFolder)
  case renameFile(LibraryFile)

  var id: String {
    switch self {
    case .newFolder(let parent): "new-" + (parent?.id ?? "")
    case .renameFolder(let folder): "folder-" + folder.id
    case .renameFile(let file): "file-" + file.id
    }
  }
  var title: String {
    switch self {
    case .newFolder(let parent): parent.map { "New Folder in “\($0.name)”" } ?? "New Folder"
    case .renameFolder: "Rename Folder"
    case .renameFile: "Rename File"
    }
  }
  var initial: String {
    switch self {
    case .newFolder: ""
    case .renameFolder(let folder): folder.name
    case .renameFile(let file): file.name
    }
  }
}

struct LibraryNameSheet: View {
  let request: LibraryNameRequest
  let save: (String) async throws -> Void
  @State private var name = ""
  @State private var busy = false
  @State private var error: String?
  @FocusState private var focused: Bool
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      Text(request.title).font(.headline)
      TextField("Name", text: $name).textFieldStyle(.roundedBorder).focused($focused)
        .onSubmit { submit() }
        .onChange(of: name) { if name.count > 240 { name = String(name.prefix(240)) } }
      InlineError(message: error)
      HStack {
        Spacer()
        Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction)
        Button(busy ? "Saving…" : "Save") { submit() }.keyboardShortcut(.defaultAction)
          .disabled(busy || name.trimmingCharacters(in: .whitespaces).isEmpty)
      }
    }
    .padding(20).frame(width: 380)
    .onAppear {
      name = request.initial
      focused = true
    }
  }

  private func submit() {
    let value = name.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !value.isEmpty, !busy else { return }
    busy = true
    error = nil
    Task {
      do {
        try await save(value)
        dismiss()
      } catch {
        self.error = error.localizedDescription
        busy = false
      }
    }
  }
}

enum LibraryMoveRequest: Identifiable {
  case files([LibraryFile])
  case folder(LibraryFolder)

  var id: String {
    switch self {
    case .files(let files): "files-" + files.map(\.id).joined(separator: ",")
    case .folder(let folder): "folder-" + folder.id
    }
  }
}

struct LibraryMoveSheet: View {
  let request: LibraryMoveRequest
  let folders: [LibraryFolder]
  let move: (String?) async throws -> Void
  @State private var target = ""
  @State private var busy = false
  @State private var error: String?
  @Environment(\.dismiss) private var dismiss

  private var title: String {
    switch request {
    case .files(let files): files.count == 1 ? "Move “\(files[0].name)”" : "Move \(files.count) Files"
    case .folder(let folder): "Move “\(folder.name)”"
    }
  }
  private var current: String {
    switch request {
    case .files(let files): Set(files.map { $0.folderId ?? "" }).count == 1 ? files.first?.folderId ?? "" : "-"
    case .folder(let folder): folder.parentId ?? ""
    }
  }
  /// A folder cannot move into itself or anything inside it.
  private var blocked: Set<String> {
    guard case .folder(let folder) = request else { return [] }
    var out: Set<String> = [folder.id]
    var grew = true
    while grew {
      grew = false
      for f in folders where f.parentId.map(out.contains) == true && !out.contains(f.id) {
        out.insert(f.id)
        grew = true
      }
    }
    return out
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      Text(title).font(.headline).lineLimit(2)
      Picker("Put it in", selection: $target) {
        Text("Library (top level)").tag("")
        ForEach(LibraryFolderPane.flatten(folders).filter { !blocked.contains($0.folder.id) }, id: \.folder.id) { entry in
          Text(String(repeating: "    ", count: entry.depth) + entry.folder.name).tag(entry.folder.id)
        }
      }
      InlineError(message: error)
      HStack {
        Spacer()
        Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction)
        Button(busy ? "Moving…" : "Move") {
          busy = true
          error = nil
          Task {
            do {
              try await move(target.isEmpty ? nil : target)
              dismiss()
            } catch {
              self.error = error.localizedDescription
              busy = false
            }
          }
        }
        .keyboardShortcut(.defaultAction).disabled(busy || target == current)
      }
    }
    .padding(20).frame(width: 400)
    .onAppear { target = current == "-" ? "" : current }
  }
}

/// Confirms a permanent delete and names the Knowledge pages whose links will break.
struct LibraryPurgeSheet: View {
  let files: [LibraryFile]
  let model: Workspace
  let purge: () async throws -> Void
  @State private var pages: [LibraryPageRef] = []
  @State private var busy = false
  @State private var error: String?
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      Label(
        files.count == 1 ? "Delete “\(files[0].name)” permanently?" : "Delete \(files.count) files permanently?",
        systemImage: "exclamationmark.triangle"
      ).font(.headline).foregroundStyle(Ink.error)
      Text(
        "This removes the files from Library and can’t be undone. Chats that already used them keep their own copy."
      ).fixedSize(horizontal: false, vertical: true)
      if files.count > 1 {
        Text(files.prefix(5).map(\.name).joined(separator: ", ") + (files.count > 5 ? ", …" : ""))
          .font(.callout).foregroundStyle(Ink.support).lineLimit(3)
      }
      if !pages.isEmpty {
        Text(
          "Used in \(pages.count) Knowledge page\(pages.count == 1 ? "" : "s") ("
            + pages.prefix(3).map { "“\($0.title)”" }.joined(separator: ", ") + (pages.count > 3 ? ", …" : "")
            + "). Their links will show “File removed”."
        ).fixedSize(horizontal: false, vertical: true).foregroundStyle(Ink.attention)
      }
      InlineError(message: error)
      HStack {
        Spacer()
        Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction)
        Button(busy ? "Deleting…" : "Delete Permanently", role: .destructive) {
          busy = true
          error = nil
          Task {
            do {
              try await purge()
              dismiss()
            } catch {
              self.error = error.localizedDescription
              busy = false
            }
          }
        }.disabled(busy)
      }
    }
    .padding(20).frame(width: 420)
    .task {
      var seen: [String: LibraryPageRef] = [:]
      for file in files {
        if let usage = try? await model.api.call("knowledge/file-usage/\(file.id.segment)"),
          let refs = try? usage["pages"].decoded([LibraryPageRef].self)
        {
          for ref in refs { seen[ref.id] = ref }
        }
      }
      pages = Array(seen.values).sorted { $0.title < $1.title }
    }
  }
}
