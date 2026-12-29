import SwiftUI
import UniformTypeIdentifiers

/// Settings → This Mac: what this Mac lends to Rei's agents through Rei Link (ADR 0033).
struct ThisMacSettings: View {
  let model: Workspace
  @State private var tab: ThisMacTab = .lending

  var body: some View {
    GeneralTabbedPage(
      title: "This Mac", lead: "Lend this Mac's browser, folders and MCP servers to Rei's agents.",
      tabs: [(.lending, "Lending"), (.browser, "Browser"), (.folders, "Folders"), (.mcp, "MCP servers")],
      selection: $tab
    ) { tab in
      switch tab {
      case .lending: ThisMacLending(model: model)
      case .browser: ThisMacBrowser(model: model)
      case .folders: ThisMacFolders(model: model)
      case .mcp: ThisMacMcpServers(model: model)
      }
    }
    .generalOpensItem($tab) { ThisMacTab(rawValue: $0) }
    .task {
      // Rei Link's state changes on its own (reconnects, calls), so poll while the pane is open.
      while !Task.isCancelled {
        await LinkHelper.shared.refresh()
        try? await Task.sleep(for: .seconds(1))
      }
    }
  }
}

enum ThisMacTab: String, Hashable {
  case lending, browser, folders, mcp
}

/// The settings Rei Link holds, or the defaults while it is not running.
@MainActor
func linkSettings() -> LinkSettings {
  if let settings = LinkHelper.shared.status?.settings { return settings }
  var settings = LinkSettings()
  settings.quitWithApp = UserDefaults.standard.bool(forKey: LinkHelper.quitWithReiKey)
  return settings
}

@MainActor
func changeLinkSettings(
  _ model: Workspace, startIfNeeded: Bool = false, _ edit: @escaping @MainActor (inout LinkSettings) -> Void
) {
  Task {
    await LinkHelper.shared.mutate(server: model.api.origin.absoluteString, startIfNeeded: startIfNeeded, edit)
  }
}

@MainActor
private func change(_ model: Workspace, _ edit: @escaping @MainActor (inout LinkSettings) -> Void) {
  changeLinkSettings(model, edit)
}

/// Saves a settings change, waits for Rei Link to take it, then sends environment values for the servers it names.
/// Rei Link ignores values for a server it does not have yet, so the update comes first.
@MainActor
private func change(
  _ model: Workspace, _ edit: @escaping @MainActor (inout LinkSettings) -> Void, secrets: [String: [String: String]]
) async {
  guard await LinkHelper.shared.mutate(server: model.api.origin.absoluteString, edit) != nil else { return }
  for key in secrets.keys.sorted() {
    if let values = secrets[key], !values.isEmpty { await LinkHelper.shared.setMcpSecrets(key, values) }
  }
}

private struct ThisMacLending: View {
  let model: Workspace
  private var link: LinkHelper { LinkHelper.shared }

  var body: some View {
    let settings = linkSettings()
    Form {
      Section {
        // Follows Rei Link's own state, so a start that failed shows as off.
        Toggle(isOn: Binding(get: { settings.lend }, set: { on in changeLinkSettings(model, startIfNeeded: on) { $0.lend = on } })) {
          GeneralLabel(
            "Lend from this Mac",
            help: "Rei Link keeps this Mac linked to Rei while lending. Only what you turn on is lent.")
        }
        .toggleStyle(.switch)
        .disabled(!link.available)
        Toggle(isOn: Binding(
          get: { settings.quitWithApp },
          set: { on in
            UserDefaults.standard.set(on, forKey: LinkHelper.quitWithReiKey)
            change(model) { $0.quitWithApp = on }
          }
        )) {
          GeneralLabel(
            "Quit Rei Link with Rei",
            help: "Close Rei Link and stop lending when you quit Rei. It opens again next time you open Rei with lending on. Off keeps Rei Link lending in the background after Rei quits.")
        }
        .toggleStyle(.switch)
        .disabled(!link.available || !settings.lend)
        if !link.available {
          Text("Lending needs a team-signed build of Rei.").foregroundStyle(Ink.support)
        }
        if link.needsApproval {
          HStack {
            Text("Allow Rei Link in System Settings → General → Login Items, so lending resumes after you log in.")
              .foregroundStyle(Ink.attention).fixedSize(horizontal: false, vertical: true)
            Spacer()
            Button("Open System Settings") { link.openLoginItemsSettings() }
          }
        }
        if let status = link.status, status.settings.lend {
          LabeledContent("Status", value: Self.state(status))
          if let problem = status.problem, status.state != .lending {
            Text(problem).foregroundStyle(Ink.attention).fixedSize(horizontal: false, vertical: true)
          }
        }
        InlineError(message: link.problem)
      } header: {
        Text("Rei Link")
      }
      Section {
        Picker(
          selection: Binding(
            get: { settings.shortcut.keyCode },
            set: { key in change(model) { $0.shortcut = LinkShortcut(keyCode: key, modifiers: LinkShortcut.standard.modifiers) } })
        ) {
          ForEach(LinkShortcut.keys.keys.sorted(), id: \.self) { key in
            Text(LinkShortcut(keyCode: key, modifiers: LinkShortcut.standard.modifiers).label).tag(key)
          }
        } label: {
          GeneralLabel("Stop lending shortcut", help: "Works in any app while lending is on.")
        }
        .disabled(!link.available || !settings.lend)
        Button("Stop Lending", role: .destructive) { Task { await link.stopLending() } }
          .disabled(!settings.lend)
      } header: {
        Text("Stop")
      }
    }
    .generalForm()
  }

  static func state(_ status: LinkStatus) -> String {
    switch status.state {
    case .lending: "Lending as \(status.deviceLabel ?? "this Mac")"
    case .connecting: "Connecting…"
    case .signInAgain: "Sign in again"
    case .off: "Not lending"
    }
  }
}

private struct ThisMacBrowser: View {
  let model: Workspace
  @State private var newSite = ""
  @State private var siteError: String?

  var body: some View {
    let settings = linkSettings()
    let browser = LinkHelper.shared.status?.browser ?? BrowserStatus()
    Form {
      Section {
        Toggle(isOn: Binding(get: { settings.browser }, set: { on in change(model) { $0.browser = on } })) {
          GeneralLabel(
            "Lend your browser",
            help: "The agent can open its own tabs in your signed-in Chrome, and use tabs you lend it. Needs the Rei extension.")
        }
        .toggleStyle(.switch)
        .disabled(!settings.lend)
        if !settings.lend {
          Text("Turn on Lend from this Mac first.").foregroundStyle(Ink.support)
        }
      } header: {
        Text("Browser")
      }
      Section {
        LabeledContent("Status", value: Self.state(browser, on: settings.browser))
        if let code = browser.code, let expires = browser.codeExpires {
          LabeledContent("Pairing code") {
            Text(Self.pairingCode(code))
              .font(.system(.title2, design: .monospaced)).textSelection(.enabled)
          }
          Text("Click the Rei extension in Chrome's toolbar and enter this eight-character code (XXXX-XXXX). It works once, until \(expires.formatted(date: .omitted, time: .shortened)), and closes after five wrong attempts.")
            .foregroundStyle(Ink.support).fixedSize(horizontal: false, vertical: true)
        }
        HStack {
          Button(browser.paired ? "Pair Another Browser" : "Pair a Browser") {
            Task { await LinkHelper.shared.pairBrowser() }
          }
          if browser.paired {
            Button("Unpair", role: .destructive) { Task { await LinkHelper.shared.unpairBrowser() } }
          }
        }
      } header: {
        Text("Extension")
      } footer: {
        Text("Install the Rei extension in Chrome first (chrome://extensions → Developer mode → Load unpacked), then pair it here.")
          .foregroundStyle(Ink.support)
      }
      .disabled(!settings.lend || !settings.browser)
      Section {
        Picker(
          selection: Binding(
            get: { settings.browserTabPlacement },
            set: { placement in change(model) { $0.browserTabPlacement = placement } })
        ) {
          ForEach([BrowserTabPlacement.group, .window], id: \.self) { placement in
            Text(placement.label).tag(placement)
          }
        } label: {
          GeneralLabel(
            "Tab placement",
            help: "Where the agent opens its tabs: in a muted, collapsed Rei group in the active Chrome window, or in its own separate window.")
        }
      } header: {
        Text("Tabs")
      } footer: {
        Text("The Rei group sits after your pinned tabs, collapses when you switch away, and expands while you complete a takeover.")
          .foregroundStyle(Ink.support)
      }
      .disabled(!settings.lend || !settings.browser)
      Section {
        Toggle(isOn: Binding(get: { settings.browserHumanInput }, set: { on in change(model) { $0.browserHumanInput = on } })) {
          GeneralLabel(
            "Human-paced pointer & typing",
            help: "Move the agent's pointer along curved, minimum-jerk paths and type with varied per-character timing in your browser. Off by default.")
        }
        .toggleStyle(.switch)
      } header: {
        Text("Input")
      } footer: {
        Text("Off keeps fast, precise browser input. Turn this on for sites that work better with human-like pointer movement and typing cadence.")
          .foregroundStyle(Ink.support)
      }
      .disabled(!settings.lend || !settings.browser)
      Section {
        LabeledContent("Downloads", value: Self.downloadsState(browser, lent: settings.browser && settings.lend))
        if let dir = browser.downloadDir {
          Text(dir).font(.system(.caption, design: .monospaced)).foregroundStyle(Ink.support)
            .textSelection(.enabled)
        }
        if let problem = browser.downloadsError {
          Text(problem).foregroundStyle(Ink.attention).fixedSize(horizontal: false, vertical: true)
        }
        Toggle(isOn: Binding(get: { settings.browserSaveToDownloads }, set: { on in change(model) { $0.browserSaveToDownloads = on } })) {
          GeneralLabel(
            "Also copy fallback downloads to ~/Downloads",
            help: "Agent downloads go directly to the chat's Library. Files Chrome handles during takeover or as a fallback can also be copied to ~/Downloads when they are saved elsewhere (macOS may ask to allow Rei Link access to Downloads).")
        }
        .toggleStyle(.switch)
      } header: {
        Text("Downloads")
      } footer: {
        Text("Agent downloads are intercepted before Chrome's download manager and saved directly to the chat's Library without a Save As prompt. Fallback downloads use Chrome's normal flow and are sent to the Library when possible.")
          .foregroundStyle(Ink.support)
      }
      .disabled(!settings.lend)
      Section {
        ForEach(settings.blockedOrigins, id: \.self) { origin in
          HStack {
            Text(origin)
            Spacer()
            Button {
              change(model) { $0.blockedOrigins.removeAll { $0 == origin } }
            } label: {
              Image(systemName: "minus.circle")
            }
            .buttonStyle(.borderless)
            .help("Remove \(origin)")
          }
        }
        HStack {
          TextField("Site", text: $newSite, prompt: Text("https://bank.example"))
            .onSubmit(add)
          Button(action: add) { Image(systemName: "plus.circle") }
            .buttonStyle(.borderless)
            .help("Block this site")
            .disabled(newSite.isEmpty)
        }
        InlineError(message: siteError)
      } header: {
        Text("Blocked sites")
      } footer: {
        Text("The agent can never open these sites in your browser.").foregroundStyle(Ink.support)
      }
      .disabled(!settings.lend)
    }
    .generalForm()
  }

  static func state(_ browser: BrowserStatus, on: Bool) -> String {
    if !on { return "Not lent" }
    if let connected = browser.connected { return "Connected: \(connected)" }
    return browser.paired ? "Paired; waiting for the browser" : "No browser paired"
  }

  static func downloadsState(_ browser: BrowserStatus, lent: Bool) -> String {
    if !lent { return "Not available (browser not lent)" }
    if browser.downloadsReady { return "Fallback folder ready" }
    return browser.downloadsError == nil ? "Checking fallback folder…" : "Fallback folder unavailable"
  }

  /// `XXXXXXXX` → `XXXX-XXXX`; an already formatted or older code is shown as it is.
  static func pairingCode(_ code: String) -> String {
    let pressed = code.uppercased().filter { !$0.isWhitespace && $0 != "-" }
    guard pressed.count == 8 else { return code }
    let split = pressed.index(pressed.startIndex, offsetBy: 4)
    return "\(pressed[..<split])-\(pressed[split...])"
  }

  private func add() {
    guard let origin = Self.origin(newSite) else {
      siteError = "Enter a site such as https://bank.example."
      return
    }
    siteError = nil
    newSite = ""
    change(model) { if !$0.blockedOrigins.contains(origin) { $0.blockedOrigins.append(origin) } }
  }

  /// "bank.example" or "https://bank.example/login" → "https://bank.example".
  static func origin(_ text: String) -> String? {
    let trimmed = text.trimmingCharacters(in: .whitespaces)
    guard !trimmed.isEmpty else { return nil }
    let withScheme = trimmed.contains("://") ? trimmed : "https://" + trimmed
    guard let parts = URLComponents(string: withScheme), let scheme = parts.scheme?.lowercased(),
      ["http", "https"].contains(scheme), let host = parts.host?.lowercased(), !host.isEmpty
    else { return nil }
    return "\(scheme)://\(host)" + (parts.port.map { ":\($0)" } ?? "")
  }
}

/// A server being added (`server` is nil) or edited, for the sheet.
private struct McpEdit: Identifiable {
  let id = UUID()
  var server: McpServerConfig?
}

private struct ThisMacMcpServers: View {
  let model: Workspace
  @State private var editing: McpEdit?
  @State private var removing: McpServerConfig?
  @State private var imported: String?
  @State private var importError: String?

  var body: some View {
    let settings = linkSettings()
    let statuses = LinkHelper.shared.status?.mcp ?? []
    Form {
      Section {
        if settings.mcpServers.isEmpty {
          Text("No MCP servers yet.").foregroundStyle(Ink.support)
        }
        ForEach(settings.mcpServers) { server in
          McpServerRow(
            server: server, status: statuses.first { $0.key == server.key },
            enabled: Binding(
              get: { server.enabled },
              set: { on in change(model) { s in s.mcpServers.indices.filter { s.mcpServers[$0].key == server.key }.forEach { s.mcpServers[$0].enabled = on } } }),
            edit: { editing = McpEdit(server: server) }, remove: { removing = server })
        }
        HStack {
          Button("Add Server…", systemImage: "plus") { editing = McpEdit(server: nil) }
          Button("Import from a JSON File…", systemImage: "square.and.arrow.down") { Task { await importFile() } }
        }
        if let imported { Text(imported).foregroundStyle(Ink.support).fixedSize(horizontal: false, vertical: true) }
        InlineError(message: importError)
        InlineError(message: LinkHelper.shared.problem)
        if !settings.lend {
          Text("Turn on Lend from this Mac first.").foregroundStyle(Ink.support)
        }
      } header: {
        Text("MCP servers")
      } footer: {
        Text("These programs run on this Mac with your permissions, outside any sandbox. Rei reaches them as connectors named “<name> on <this Mac>”; each tool still asks for approval as you set it in Settings → Connectors. Logs are in ~/Library/Logs/Rei.")
          .foregroundStyle(Ink.support)
      }
      .disabled(!settings.lend)
    }
    .generalForm()
    .sheet(item: $editing) { edit in
      McpServerEditor(
        server: edit.server, missing: statuses.first { $0.key == edit.server?.key }?.missing ?? [],
        taken: Set(settings.mcpServers.map(\.key))
      ) { server, values in
        await change(
          model,
          { s in
            if let index = s.mcpServers.firstIndex(where: { $0.key == server.key }) {
              s.mcpServers[index] = server
            } else {
              s.mcpServers.append(server)
            }
          }, secrets: [server.key: values])
      }
    }
    .confirmDestructive(
      $removing, title: { "Remove \($0.name)?" },
      message: { _ in "Its saved environment values are deleted too." }, action: "Remove"
    ) { server in
      change(model) { $0.mcpServers.removeAll { $0.key == server.key } }
    }
  }

  /// Asks for a JSON file in the common `mcpServers` shape and adds the stdio servers in it.
  private func importFile() async {
    imported = nil
    importError = nil
    let panel = NSOpenPanel()
    panel.allowedContentTypes = [.json]
    panel.allowsMultipleSelection = false
    panel.message = "Choose a JSON file with an “mcpServers” section."
    guard panel.runModal() == .OK, let url = panel.url else { return }
    guard let data = try? Data(contentsOf: url) else {
      importError = "That file could not be read."
      return
    }
    let result: McpImport.Result
    do {
      result = try McpImport.parse(data, taken: Set(linkSettings().mcpServers.map(\.key)))
    } catch {
      importError = error == .notJSON ? "That file is not JSON." : "No MCP servers found in that file."
      return
    }
    var secrets: [String: [String: String]] = [:]
    for item in result.servers { secrets[item.server.key] = item.values.filter { !$0.value.isEmpty } }
    await change(model, { $0.mcpServers.append(contentsOf: result.servers.map(\.server)) }, secrets: secrets)
    var lines: [String] = []
    if !result.servers.isEmpty { lines.append("Imported \(result.servers.count) server\(result.servers.count == 1 ? "" : "s").") }
    if !result.skipped.isEmpty { lines.append("Skipped remote servers: \(result.skipped.joined(separator: ", ")).") }
    imported = lines.joined(separator: " ")
  }
}

private struct McpServerRow: View {
  let server: McpServerConfig
  let status: McpServerStatus?
  @Binding var enabled: Bool
  let edit: () -> Void
  let remove: () -> Void

  var body: some View {
    HStack(alignment: .top, spacing: 10) {
      VStack(alignment: .leading, spacing: 3) {
        Text(server.name).font(.body.weight(.medium)).lineLimit(1)
        Text(Self.state(server, status)).font(.callout).foregroundStyle(Ink.support)
        if let missing = status?.missing, !missing.isEmpty {
          Text("Needs values for: \(missing.joined(separator: ", "))").font(.callout).foregroundStyle(Ink.attention)
        }
        if let error = status?.lastError, !error.isEmpty { InlineError(message: error) }
        Text(([server.command] + server.arguments).joined(separator: " "))
          .font(.system(.caption, design: .monospaced)).foregroundStyle(Ink.support)
          .lineLimit(1).truncationMode(.middle).help(([server.command] + server.arguments).joined(separator: " "))
      }
      Spacer(minLength: 8)
      Toggle(server.name, isOn: $enabled).labelsHidden().toggleStyle(.switch)
      IconButton("Edit \(server.name)", systemImage: "pencil", action: edit)
      IconButton("Remove \(server.name)", systemImage: "trash", role: .destructive, action: remove)
    }
  }

  static func state(_ server: McpServerConfig, _ status: McpServerStatus?) -> String {
    if !server.enabled { return "Off" }
    return status?.running == true ? "Running" : "Not running"
  }
}

/// One environment variable in the editor: its name and a new value. An empty value keeps the saved one.
private struct McpEnvRow: Identifiable {
  let id = UUID()
  var name = ""
  var value = ""
}

private struct McpServerEditor: View {
  let server: McpServerConfig?
  let missing: [String]
  let taken: Set<String>
  let save: (McpServerConfig, [String: String]) async -> Void
  @Environment(\.dismiss) private var dismiss
  @State private var name: String
  @State private var command: String
  @State private var arguments: String
  @State private var folder: String
  @State private var rows: [McpEnvRow]
  @State private var busy = false

  init(
    server: McpServerConfig?, missing: [String], taken: Set<String>,
    save: @escaping (McpServerConfig, [String: String]) async -> Void
  ) {
    self.server = server
    self.missing = missing
    self.taken = taken
    self.save = save
    _name = State(initialValue: server?.name ?? "")
    _command = State(initialValue: server?.command ?? "")
    _arguments = State(initialValue: (server?.arguments ?? []).joined(separator: "\n"))
    _folder = State(initialValue: server?.workingDirectory ?? "")
    _rows = State(initialValue: (server?.environment ?? []).map { McpEnvRow(name: $0) })
  }

  var body: some View {
    VStack(spacing: 0) {
      Form {
        Section {
          TextField("Name", text: $name, prompt: Text("Filesystem"))
          TextField("Command", text: $command, prompt: Text("npx, or a path to a program"))
            .font(.system(.body, design: .monospaced))
        }
        Section {
          TextEditor(text: $arguments).font(.system(.body, design: .monospaced))
            .frame(height: 76).scrollContentBackground(.hidden)
        } header: {
          Text("Arguments")
        } footer: {
          Text("One per line.").foregroundStyle(Ink.support)
        }
        Section {
          HStack {
            TextField("Working folder", text: $folder, prompt: Text("Your home folder"))
            Button("Choose…") { choose() }
          }
        } header: {
          Text("Working folder")
        }
        Section {
          ForEach($rows) { $row in
            HStack {
              TextField("Name", text: $row.name, prompt: Text("API_KEY"))
                .font(.system(.body, design: .monospaced)).frame(maxWidth: 200)
              SecureField("Value", text: $row.value, prompt: Text(placeholder(row)))
              IconButton("Remove \(row.name)", systemImage: "minus.circle") { rows.removeAll { $0.id == row.id } }
            }
          }
          Button("Add Variable", systemImage: "plus") { rows.append(McpEnvRow()) }
        } header: {
          Text("Environment")
        } footer: {
          Text("Values are kept in the Keychain on this Mac. Leave a value empty to keep the one saved.")
            .foregroundStyle(Ink.support)
        }
      }
      .formStyle(.grouped)
      Divider()
      HStack {
        InlineError(message: problem)
        Spacer()
        Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction).disabled(busy)
        Button(busy ? "Saving…" : "Save") { Task { await submit() } }
          .buttonStyle(.borderedProminent).keyboardShortcut(.defaultAction).disabled(!canSave || busy)
      }.padding(16)
    }
    .fittingSheet(width: 560, idealHeight: 680)
  }

  /// The variables the owner filled in; a row with no name and no value is ignored.
  private var filled: [McpEnvRow] {
    rows.filter { !($0.name.trimmingCharacters(in: .whitespaces).isEmpty && $0.value.isEmpty) }
  }

  private var problem: String? {
    let names = filled.map { $0.name.trimmingCharacters(in: .whitespaces) }
    if names.contains(where: { $0.isEmpty }) { return "Give every variable a name." }
    if names.contains(where: { !Self.validVariable($0) }) {
      return "Variable names use letters, digits and underscores."
    }
    if Set(names).count != names.count { return "Each variable name can appear once." }
    return nil
  }

  private var canSave: Bool {
    !name.trimmingCharacters(in: .whitespaces).isEmpty && !command.trimmingCharacters(in: .whitespaces).isEmpty
      && problem == nil
  }

  private func placeholder(_ row: McpEnvRow) -> String {
    guard let server, server.environment.contains(row.name) else { return "Value" }
    return missing.contains(row.name) ? "Not set" : "Saved"
  }

  static func validVariable(_ name: String) -> Bool {
    !name.isEmpty && name.unicodeScalars.allSatisfy { $0.isASCII && (CharacterSet.alphanumerics.contains($0) || $0 == "_") }
  }

  private func choose() {
    let panel = NSOpenPanel()
    panel.canChooseDirectories = true
    panel.canChooseFiles = false
    panel.allowsMultipleSelection = false
    panel.prompt = "Choose"
    if panel.runModal() == .OK, let url = panel.url { folder = url.path }
  }

  private func submit() async {
    busy = true
    let trimmedName = name.trimmingCharacters(in: .whitespaces)
    let names = filled.map { $0.name.trimmingCharacters(in: .whitespaces) }
    let cwd = folder.trimmingCharacters(in: .whitespaces)
    let result = McpServerConfig(
      key: server?.key ?? McpServerConfig.newKey(trimmedName, taken: taken), name: trimmedName,
      command: command.trimmingCharacters(in: .whitespaces),
      arguments: arguments.split(whereSeparator: \.isNewline).map { $0.trimmingCharacters(in: .whitespaces) }
        .filter { !$0.isEmpty },
      workingDirectory: cwd.isEmpty ? nil : cwd, environment: names, enabled: server?.enabled ?? true)
    var values: [String: String] = [:]
    for row in filled where !row.value.isEmpty { values[row.name.trimmingCharacters(in: .whitespaces)] = row.value }
    // A removed name drops its saved value.
    for removed in (server?.environment ?? []) where !names.contains(removed) { values[removed] = "" }
    await save(result, values)
    busy = false
    dismiss()
  }
}
