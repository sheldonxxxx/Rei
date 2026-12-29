import AppKit
import SwiftUI

/// Settings → This Mac → Folders: added folders, read-only flags, sandbox network, extra readable paths and build caches.
struct ThisMacFolders: View {
  let model: Workspace
  @State private var renaming: FolderConfig?
  @State private var removing: FolderConfig?
  @State private var newReadable = ""
  @State private var newCache = ""
  @State private var folderError: String?

  var body: some View {
    let settings = linkSettings()
    let statuses = LinkHelper.shared.status?.folderStatuses ?? []
    Form {
      Section {
        Toggle(
          isOn: Binding(
            get: { settings.foldersEnabled },
            set: { on in changeLinkSettings(model) { $0.foldersEnabled = on } }
          )
        ) {
          GeneralLabel(
            "Lend folders",
            help: "Let chats work in folders on this Mac. Only added folders are reachable; reads and writes run inside the Mac sandbox unless you approve otherwise.")
        }
        .toggleStyle(.switch)
        .disabled(!settings.lend)
        if !settings.lend {
          Text("Turn on Lend from this Mac first.").foregroundStyle(Ink.support)
        }
      } header: {
        Text("Workspace")
      }

      Section {
        if settings.folders.isEmpty {
          Text("No folders added yet.").foregroundStyle(Ink.support)
        }
        ForEach(settings.folders) { folder in
          FolderRow(
            folder: folder,
            status: statuses.first { $0.key == folder.key },
            readOnly: Binding(
              get: { folder.readOnly },
              set: { value in
                changeLinkSettings(model) { s in
                  for i in s.folders.indices where s.folders[i].key == folder.key {
                    s.folders[i].readOnly = value
                  }
                }
              }),
            rename: { renaming = folder },
            remove: { removing = folder }
          )
        }
        Button("Add Folder…", systemImage: "folder.badge.plus") { addFolders() }
        InlineError(message: folderError)
        InlineError(message: LinkHelper.shared.problem)
      } header: {
        Text("Folders")
      } footer: {
        Text("The chat's chosen folder is its working directory; other added folders are reachable by path. Credentials (~/.ssh, Keychains, browser profiles, Mail, Messages) stay unreadable in the sandbox.")
          .foregroundStyle(Ink.support)
      }
      .disabled(!settings.lend)

      Section {
        Toggle(
          isOn: Binding(
            get: { settings.sandboxNetwork },
            set: { on in changeLinkSettings(model) { $0.sandboxNetwork = on } }
          )
        ) {
          GeneralLabel(
            "Sandboxed commands can use the network",
            help: "Off by default, so sandboxed commands cannot send data out. Localhost and Unix sockets for build tools stay allowed.")
        }
        .toggleStyle(.switch)
      } header: {
        Text("Sandbox")
      }
      .disabled(!settings.lend)

      Section {
        ForEach(settings.extraReadable, id: \.self) { path in
          PathListRow(path: path) {
            changeLinkSettings(model) { $0.extraReadable.removeAll { $0 == path } }
          }
        }
        HStack {
          TextField("Path", text: $newReadable, prompt: Text("~/.nvm or /path/to/toolchain"))
            .font(.system(.body, design: .monospaced))
            .onSubmit { addExtraReadable() }
          Button("Choose…") { choosePath { path in appendUnique(\.extraReadable, path) } }
          Button(action: addExtraReadable) { Image(systemName: "plus.circle") }
            .buttonStyle(.borderless)
            .help("Add readable path")
            .disabled(newReadable.trimmingCharacters(in: .whitespaces).isEmpty)
        }
      } header: {
        Text("Extra readable paths")
      } footer: {
        Text("Read-only paths outside your added folders for compilers, toolchains or shared data.")
          .foregroundStyle(Ink.support)
      }
      .disabled(!settings.lend)

      Section {
        ForEach(settings.buildCaches, id: \.self) { path in
          PathListRow(path: path) {
            changeLinkSettings(model) { $0.buildCaches.removeAll { $0 == path } }
          }
        }
        HStack {
          TextField("Cache path", text: $newCache, prompt: Text("~/.cache/example"))
            .font(.system(.body, design: .monospaced))
            .onSubmit { addBuildCache() }
          Button("Choose…") { choosePath(directoriesOnly: true) { path in appendUnique(\.buildCaches, path) } }
          Button(action: addBuildCache) { Image(systemName: "plus.circle") }
            .buttonStyle(.borderless)
            .help("Add build cache")
            .disabled(newCache.trimmingCharacters(in: .whitespaces).isEmpty)
        }
        if settings.buildCaches != FolderDefaults.buildCaches {
          Button("Reset to Defaults") {
            changeLinkSettings(model) { $0.buildCaches = FolderDefaults.buildCaches }
          }
        }
      } header: {
        Text("Build caches")
      } footer: {
        Text("Sandboxed commands already keep their own caches. Add a shared cache only if nothing outside the sandbox runs code from it.")
          .foregroundStyle(Ink.support)
      }
      .disabled(!settings.lend)
    }
    .generalForm()
    .sheet(item: $renaming) { folder in
      RenameFolderSheet(folder: folder) { nextName in
        changeLinkSettings(model) { s in
          for i in s.folders.indices where s.folders[i].key == folder.key {
            s.folders[i].name = nextName
          }
        }
      }
    }
    .confirmDestructive(
      $removing,
      title: { "Remove \($0.name)?" },
      message: { _ in "Chats bound to this folder will stop until you choose another." },
      action: "Remove"
    ) { folder in
      changeLinkSettings(model) { $0.folders.removeAll { $0.key == folder.key } }
    }
  }

  private func addFolders() {
    let panel = NSOpenPanel()
    panel.canChooseDirectories = true
    panel.canChooseFiles = false
    panel.allowsMultipleSelection = true
    panel.prompt = "Add"
    panel.message = "Choose folders that Rei's agents can work in."
    guard panel.runModal() == .OK, !panel.urls.isEmpty else { return }
    let urls = panel.urls
    var accepted: [(name: String, path: String, resolvedPath: String)] = []
    var refused: [String] = []
    for url in urls {
      let path = url.path
      if let reason = FolderConfig.refusal(for: path) {
        refused.append(reason)
        continue
      }
      let display = url.lastPathComponent.isEmpty ? path : url.lastPathComponent
      accepted.append((name: display, path: path, resolvedPath: FolderConfig.resolve(path)))
    }
    folderError = refused.first
    guard !accepted.isEmpty else { return }
    changeLinkSettings(model) { settings in
      var taken = Set(settings.folders.map(\.key))
      let existingPaths = Set(settings.folders.map(\.path))
      for item in accepted {
        guard !existingPaths.contains(item.path) else { continue }
        let key = FolderConfig.newKey(item.name, taken: taken)
        taken.insert(key)
        settings.folders.append(
          FolderConfig(key: key, name: item.name, path: item.path, readOnly: false, resolvedPath: item.resolvedPath))
      }
      if !settings.folders.isEmpty { settings.foldersEnabled = true }
    }
  }

  private func addExtraReadable() {
    let trimmed = newReadable.trimmingCharacters(in: .whitespaces)
    guard !trimmed.isEmpty else { return }
    newReadable = ""
    appendUnique(\.extraReadable, trimmed)
  }

  private func addBuildCache() {
    let trimmed = newCache.trimmingCharacters(in: .whitespaces)
    guard !trimmed.isEmpty else { return }
    newCache = ""
    appendUnique(\.buildCaches, trimmed)
  }

  private func appendUnique(_ keyPath: WritableKeyPath<LinkSettings, [String]>, _ value: String) {
    changeLinkSettings(model) { settings in
      if !settings[keyPath: keyPath].contains(value) { settings[keyPath: keyPath].append(value) }
    }
  }

  private func choosePath(directoriesOnly: Bool = false, onChoose: (String) -> Void) {
    let panel = NSOpenPanel()
    panel.canChooseDirectories = true
    panel.canChooseFiles = !directoriesOnly
    panel.allowsMultipleSelection = false
    panel.prompt = "Choose"
    if panel.runModal() == .OK, let url = panel.url { onChoose(url.path) }
  }
}

private struct FolderRow: View {
  let folder: FolderConfig
  let status: FolderStatus?
  @Binding var readOnly: Bool
  let rename: () -> Void
  let remove: () -> Void

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack(alignment: .center, spacing: 10) {
        VStack(alignment: .leading, spacing: 3) {
          Text(folder.name).font(.body.weight(.medium)).lineLimit(1)
          Text(folder.path)
            .font(.system(.caption, design: .monospaced))
            .foregroundStyle(Ink.support)
            .lineLimit(1)
            .truncationMode(.middle)
            .help(folder.path)
        }
        Spacer(minLength: 8)
        Picker("Access for \(folder.name)", selection: $readOnly) {
          Text("Read & write").tag(false)
          Text("Read-only").tag(true)
        }
        .pickerStyle(.menu)
        .labelsHidden()
        .fixedSize()
        .help("Whether sandboxed commands can write to this folder")
        IconButton("Rename \(folder.name)", systemImage: "pencil", action: rename)
        IconButton("Remove \(folder.name)", systemImage: "trash", role: .destructive, action: remove)
      }
      if let status, !status.readable {
        HStack(spacing: 8) {
          Text(status.error ?? "Rei Link can't read this folder.")
            .font(.callout)
            .foregroundStyle(Ink.attention)
            .fixedSize(horizontal: false, vertical: true)
          Spacer()
          Button("Open System Settings") {
            if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders") {
              NSWorkspace.shared.open(url)
            }
          }
          .controlSize(.small)
        }
      }
    }
  }
}

private struct PathListRow: View {
  let path: String
  let remove: () -> Void

  var body: some View {
    HStack {
      Text(path)
        .font(.system(.body, design: .monospaced))
        .lineLimit(1)
        .truncationMode(.middle)
        .help(path)
      Spacer()
      Button(action: remove) { Image(systemName: "minus.circle") }
        .buttonStyle(.borderless)
        .help("Remove \(path)")
    }
  }
}

private struct RenameFolderSheet: View {
  let folder: FolderConfig
  let save: (String) -> Void
  @Environment(\.dismiss) private var dismiss
  @State private var name: String

  init(folder: FolderConfig, save: @escaping (String) -> Void) {
    self.folder = folder
    self.save = save
    _name = State(initialValue: folder.name)
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      Text("Rename folder").font(.headline)
      TextField("Name", text: $name)
        .textFieldStyle(.roundedBorder)
        .onSubmit { submit() }
      Text(folder.path)
        .font(.system(.caption, design: .monospaced))
        .foregroundStyle(Ink.support)
        .lineLimit(1)
        .truncationMode(.middle)
      HStack {
        Spacer()
        Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction)
        Button("Save") { submit() }
          .buttonStyle(.borderedProminent)
          .keyboardShortcut(.defaultAction)
          .disabled(name.trimmingCharacters(in: .whitespaces).isEmpty)
      }
    }
    .padding(20)
    .frame(width: 400)
  }

  private func submit() {
    let trimmed = name.trimmingCharacters(in: .whitespaces)
    guard !trimmed.isEmpty else { return }
    save(trimmed)
    dismiss()
  }
}
