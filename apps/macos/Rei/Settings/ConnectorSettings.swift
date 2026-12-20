import AppKit
import SwiftUI

// Settings → Capabilities → Connectors: the apps an assistant can use over MCP. List with status, a small catalog,
// add by address or token, guided sign-in in the system browser, permission profile, tools and removal.

/// The linked device that lends a connector (its MCP server runs on that device).
struct ConnectorDevice: Decodable, Hashable {
  let id, label: String
}

struct ConnectorItem: Decodable, Identifiable, Hashable {
  let id, name, url, auth, status: String
  let tokenHeader: String?
  let error: String?
  let toolCount: Int?
  let holdsPrivate: Bool
  let mcpProfile: String?
  let mcpProfileRevision: String?
  let providerIdentity: String?
  let plugin: CapabilityOwner?
  /// "device" for a connector lent by a linked device; absent for one the gateway runs.
  let source: String?
  let device: ConnectorDevice?

  private enum RawKeys: String, CodingKey { case device }

  /// Read with the generated contract model (`APIModels.Connector`); the lending device is a raw object there.
  init(from decoder: Decoder) throws {
    let connector = try APIModels.Connector(from: decoder)
    id = connector.id
    name = connector.name
    url = connector.url
    auth = connector.auth
    status = connector.status
    tokenHeader = connector.tokenHeader
    error = connector.error
    toolCount = connector.toolCount
    holdsPrivate = connector.holdsPrivate
    mcpProfile = connector.mcpProfile
    mcpProfileRevision = connector.mcpProfileRevision
    providerIdentity = connector.providerIdentity
    plugin = connector.plugin.map { CapabilityOwner(id: $0.id, name: $0.name, enabled: $0.enabled) }
    source = connector.source
    device = try decoder.container(keyedBy: RawKeys.self).decodeIfPresent(ConnectorDevice.self, forKey: .device)
  }

  var isDevice: Bool { source == "device" }
  /// What the server reports while a lending device is not linked.
  var isOffline: Bool { isDevice && status == "error" && error == "The device is offline" }
  var deviceLabel: String { device?.label ?? "a linked device" }
  static let deviceNote = "Its command and settings are changed in Rei for Mac on that device."
  var offlineNote: String { "\(deviceLabel) is offline. Its tools come back when the device links again." }

  var statusWord: String {
    switch status {
    case _ where isOffline: "Offline"
    case "connected": "Connected"
    case "needs_auth": auth == "token" ? "Token rejected" : "Needs sign-in"
    default: "Error"
    }
  }
  var tone: Tone {
    isOffline ? .attention : status == "connected" ? .success : status == "error" ? .error : .attention
  }
  var toolsLine: String {
    guard let toolCount else { return "Tools not listed yet" }
    return "\(toolCount) \(toolCount == 1 ? "tool" : "tools")"
  }
}

struct ConnectorTool: Decodable, Identifiable, Hashable {
  let name: String
  let title: String?
  let description: String
  let defaultClass: String
  let override: String?
  let effectiveClass: String?
  let definitionFingerprint: String?

  /// Read with the generated contract model (`APIModels.ConnectorTool`).
  init(from decoder: Decoder) throws {
    let tool = try APIModels.ConnectorTool(from: decoder)
    name = tool.name
    title = tool.title
    description = tool.description
    defaultClass = tool.defaultClass
    self.override = tool.override
    effectiveClass = tool.effectiveClass
    definitionFingerprint = tool.definitionFingerprint
  }

  var id: String { name }
  var value: String { effectiveClass ?? override ?? defaultClass }
}

/// Curated first-party MCP endpoints, as in web's connector catalog.
struct ConnectorCatalogEntry: Identifiable, Hashable {
  let id, name, publisher, summary, url, docs: String
  /// Gmail and GitHub need an OAuth client of your own before sign-in.
  var needsClient: Bool { id == "gmail" || id == "github" }

  static let all = [
    ConnectorCatalogEntry(
      id: "notion", name: "Notion", publisher: "Notion", summary: "Search and update pages in your workspace.",
      url: "https://mcp.notion.com/mcp", docs: "https://developers.notion.com/guides/mcp/get-started-with-mcp"),
    ConnectorCatalogEntry(
      id: "gmail", name: "Gmail", publisher: "Google", summary: "Search email threads and create drafts.",
      url: "https://gmailmcp.googleapis.com/mcp/v1",
      docs: "https://developers.google.com/workspace/gmail/api/guides/configure-mcp-server"),
    ConnectorCatalogEntry(
      id: "github", name: "GitHub", publisher: "GitHub", summary: "Work with repositories, issues, and pull requests.",
      url: "https://api.githubcopilot.com/mcp/",
      docs: "https://github.com/github/github-mcp-server/blob/main/docs/host-integration.md#oauth-support-on-github"),
  ]

  /// Treats an optional trailing slash as the same endpoint, without trusting a matching name or host.
  func matches(_ address: String) -> Bool {
    guard let actual = URLComponents(string: address), let expected = URLComponents(string: url) else { return false }
    func trim(_ path: String) -> String { path.hasSuffix("/") ? String(path.dropLast()) : path }
    return actual.scheme == expected.scheme && actual.host == expected.host && actual.port == expected.port
      && trim(actual.path) == trim(expected.path) && actual.query == nil && actual.fragment == nil
      && actual.user == nil && actual.password == nil
  }

  static func provider(for address: String) -> ConnectorCatalogEntry? {
    all.first { $0.needsClient && $0.matches(address) }
  }
}

enum ConnectorText {
  /// A name guessed from the address: "https://mcp.notion.com/mcp" gives "Notion".
  static func name(from address: String) -> String {
    let full = address.lowercased().hasPrefix("http") ? address : "https://" + address
    let host = URLComponents(string: full)?.host ?? address
    let parts = host.split(separator: ".").map(String.init)
      .filter { !["www", "mcp", "api", "app", "server"].contains($0.lowercased()) }
    let label = parts.count >= 2 ? parts[parts.count - 2] : parts.first ?? host
    return label.prefix(1).uppercased() + label.dropFirst()
  }

  static let classes = ["read_external", "write_external", "send", "irreversible"]
  static func classLabel(_ value: String) -> String {
    switch value {
    case "read_external": "Read"
    case "write_external": "Write"
    case "send": "Send"
    default: "Irreversible"
    }
  }

  static let profiles = ["always_ask", "read_only", "read_write", "yolo"]
  static func profileLabel(_ value: String) -> String {
    switch value {
    case "read_only": "Read-only"
    case "read_write": "Read and write"
    case "yolo": "YOLO"
    default: "Always Ask"
    }
  }
}

struct ConnectorSettings: View {
  let model: Workspace
  @Binding var open: String?
  let navigate: CapabilityNavigate

  var body: some View {
    if let id = open {
      ConnectorDetail(model: model, id: id, navigate: navigate) { open = $0 }.id(id)
    } else {
      ConnectorList(model: model) { open = $0 }
    }
  }
}

// MARK: - List

private struct ConnectorList: View {
  let model: Workspace
  let open: (String) -> Void
  @State private var items: [ConnectorItem]?
  @State private var error: String?
  @State private var signIn: ConnectorSignInSheet.Start?
  @State private var notice: String?
  // Add by address.
  @State private var url = ""
  @State private var name = ""
  @State private var nameEdited = false
  @State private var token = ""
  @State private var tokenHeader = ""
  @State private var useToken = false
  @State private var adding = false
  @State private var addError: String?

  var body: some View {
    SettingsPage(title: "Connectors",
                 lead: "Apps an assistant can use. A connector you add here stands on its own; a plugin’s connectors come and go with it. Choose which agents may use each one in the agent’s settings.") {
      if let notice { Section { CapabilityNotice(text: notice) } }
      if let error {
        Section { FailureState(message: error) { Task { await load() } } }
      } else if let items {
        if items.isEmpty {
          Section { EmptyState(title: "No connectors yet", systemImage: "cable.connector",
                               message: "Set up one below, or add any MCP server by its address.") }
        } else {
          Section {
            ForEach(items) { c in
              CapabilityRow(systemImage: "cable.connector", tint: c.status == "connected" ? Ink.accent : c.tone.color,
                            title: c.name, detail: c.isDevice ? "Lent by \(c.deviceLabel)" : CapabilityText.host(c.url),
                            meta: [c.toolsLine, c.status == "error" && !c.isOffline ? (c.error ?? "") : ""],
                            open: { open(c.id) }) {
                Badge(text: c.statusWord, tone: c.tone)
                Badge(text: c.isDevice ? "On \(c.deviceLabel)" : c.plugin.map { "Plugin: \($0.name)" } ?? "Standalone")
                if let plugin = c.plugin, !plugin.enabled { Badge(text: "Plugin disabled", tone: .attention) }
              }
            }
          }
        }
      } else {
        Section { ProgressView("Loading connectors…").frame(maxWidth: .infinity) }
      }
      Section("Browse connectors") {
        ForEach(ConnectorCatalogEntry.all) { entry in catalogRow(entry) }
      }
      addSection
    }
    .task { await load() }
    .sheet(item: $signIn) { start in
      ConnectorSignInSheet(model: model, start: start, existing: items ?? []) { result in
        signIn = nil
        if let result { notice = "Signed in to \(result.name)." }
        Task { await load() }
      }
    }
  }

  @ViewBuilder private func catalogRow(_ entry: ConnectorCatalogEntry) -> some View {
    let accounts = items?.filter { entry.matches($0.url) } ?? []
    VStack(alignment: .leading, spacing: 6) {
      HStack(alignment: .firstTextBaseline) {
        VStack(alignment: .leading, spacing: 2) {
          Text(entry.name).font(.body.weight(.medium))
          Text("\(entry.publisher) · \(entry.summary)").font(.callout).foregroundStyle(Ink.support)
        }
        Spacer()
        Button(accounts.isEmpty ? "Set Up \(entry.name)…" : "Add \(entry.name) Account…") {
          signIn = .init(connector: nil, preset: entry)
        }.disabled(items == nil || adding)
      }
      ForEach(accounts) { account in
        Button {
          open(account.id)
        } label: {
          HStack {
            Text(account.name)
            Badge(text: account.statusWord, tone: account.tone)
            Spacer()
            Image(systemName: "chevron.right").font(.caption).foregroundStyle(Ink.support)
          }.contentShape(Rectangle())
        }
        .buttonStyle(.plain).padding(.leading, 12)
        .accessibilityLabel(account.status == "needs_auth" ? "Finish \(account.name) setup" : "Manage \(account.name)")
      }
      if let docs = URL(string: entry.docs) {
        Link("\(entry.name) setup guide", destination: docs).font(.caption)
      }
    }.padding(.vertical, 2)
  }

  @ViewBuilder private var addSection: some View {
    Section {
      TextField("Address", text: Binding(get: { url }, set: { value in
        url = value
        if !nameEdited {
          name = value.trimmingCharacters(in: .whitespaces).isEmpty ? "" : ConnectorText.name(from: value)
        }
      }), prompt: Text("https://example.com/mcp"))
      .textContentType(.URL)
      TextField("Name", text: Binding(get: { name }, set: { name = $0; nameEdited = true }))
      DisclosureGroup("Use a token instead", isExpanded: $useToken) {
        SecureField("Token", text: $token)
        TextField("Token header name", text: $tokenHeader, prompt: Text("Authorization"))
        Text("For a server that gives you a token (an API key) instead of a sign-in page. Leave the header blank to send it as an Authorization bearer token.")
          .font(.caption).foregroundStyle(Ink.support)
      }
      InlineError(message: addError)
      HStack {
        Spacer()
        if adding { ProgressView().controlSize(.small) }
        Button(adding ? "Adding…" : "Add Connector") { Task { await add() } }
          .disabled(adding || url.trimmingCharacters(in: .whitespaces).isEmpty)
      }
    } header: {
      Text("Add a connector")
    }
  }

  private func load() async {
    do {
      items = try await model.api.call("connectors").items("connectors", as: ConnectorItem.self)
      error = nil
    } catch { self.error = error.localizedDescription }
  }

  private func add() async {
    adding = true
    addError = nil
    notice = nil
    defer { adding = false }
    let address = url.trimmingCharacters(in: .whitespaces)
    var body: Value = [
      "url": .string(address),
      "name": .string(name.trimmingCharacters(in: .whitespaces).isEmpty
                      ? CapabilityText.host(address) : name.trimmingCharacters(in: .whitespaces)),
    ]
    if !token.trimmingCharacters(in: .whitespaces).isEmpty {
      body["token"] = .string(token.trimmingCharacters(in: .whitespaces))
    }
    if !tokenHeader.trimmingCharacters(in: .whitespaces).isEmpty {
      body["tokenHeader"] = .string(tokenHeader.trimmingCharacters(in: .whitespaces))
    }
    do {
      let result = try await model.api.call("connectors", method: "POST", body: body)
      let connector = try result["connector"].decoded(ConnectorItem.self)
      url = ""
      name = ""
      token = ""
      tokenHeader = ""
      nameEdited = false
      await load()
      if connector.status == "needs_auth" && connector.auth != "token" {
        signIn = .init(connector: connector, preset: nil)
      } else if connector.status == "needs_auth" {
        open(connector.id)
      } else {
        notice = "Added \(connector.name)."
      }
    } catch { addError = error.localizedDescription }
  }
}

// MARK: - Sign-in

/// Guided sign-in: names a catalog account (if new), asks for an OAuth client when the provider needs one, opens the
/// provider's page in the system browser, then finishes with the return address the browser ends on.
struct ConnectorSignInSheet: View {
  struct Start: Identifiable {
    let id = UUID()
    /// The connector to sign in to; nil creates one from `preset` first.
    let connector: ConnectorItem?
    let preset: ConnectorCatalogEntry?
  }
  let model: Workspace
  let start: Start
  let existing: [ConnectorItem]
  /// The signed-in connector, or nil when the sheet closed without finishing.
  let done: (ConnectorItem?) -> Void

  @Environment(\.openURL) private var openURL
  @State private var connector: ConnectorItem?
  @State private var accountName = ""
  @State private var requestID = UUID().uuidString
  @State private var needsClient = false
  @State private var clientID = ""
  @State private var clientSecret = ""
  @State private var authorization: URL?
  @State private var returnAddress = ""
  @State private var busy = false
  @State private var error: String?

  private var provider: ConnectorCatalogEntry? {
    start.preset.flatMap { $0.needsClient ? $0 : nil } ?? connector.flatMap { ConnectorCatalogEntry.provider(for: $0.url) }
  }
  private var title: String {
    if let preset = start.preset, connector == nil { return "Set up \(preset.name)" }
    return "Sign in to \(connector?.name ?? start.preset?.name ?? "connector")"
  }
  private var redirect: String {
    model.api.origin.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/")) + "/api/mcp/oauth/callback"
  }

  var body: some View {
    VStack(spacing: 0) {
      Form {
        Section {
          Text(title).font(.title2.bold()).listRowBackground(Color.clear).listRowInsets(EdgeInsets())
        }
        if let authorization {
          waiting(authorization)
        } else {
          if let preset = start.preset {
            Section {
              TextField("Account name", text: $accountName, prompt: Text("\(preset.name) Work"))
                .disabled(connector != nil || busy)
            } footer: {
              Text("A name so you can tell your \(preset.name) accounts apart.")
            }
          }
          if provider != nil || needsClient { clientFields }
        }
        if let error { Section { InlineError(message: error) } }
      }
      .formStyle(.grouped).scrollContentBackground(.hidden)
      Divider()
      HStack {
        if busy { ProgressView().controlSize(.small) }
        Spacer()
        Button("Cancel") { done(nil) }.keyboardShortcut(.cancelAction).disabled(busy)
        if authorization == nil {
          Button(busy ? "Opening…" : "Continue in Browser") { Task { await begin() } }
            .buttonStyle(.borderedProminent).keyboardShortcut(.defaultAction).disabled(busy || !canBegin)
        } else {
          Button("Finish Sign-in") { Task { await finish() } }
            .buttonStyle(.borderedProminent).keyboardShortcut(.defaultAction)
            .disabled(busy || returnAddress.trimmingCharacters(in: .whitespaces).isEmpty)
        }
      }.padding(16)
    }
    .frame(minWidth: 540, idealWidth: 600, minHeight: 420, idealHeight: 540)
    .background(Ink.canvas)
    .interactiveDismissDisabled(busy)
    .onAppear {
      connector = start.connector
      if let preset = start.preset, connector == nil {
        accountName = existing.contains { preset.matches($0.url) } ? "" : preset.name
      }
    }
  }

  private var canBegin: Bool {
    if start.preset != nil && connector == nil && accountName.trimmingCharacters(in: .whitespaces).isEmpty {
      return false
    }
    if provider != nil {
      return !clientID.trimmingCharacters(in: .whitespaces).isEmpty
        && !clientSecret.trimmingCharacters(in: .whitespaces).isEmpty
    }
    if needsClient { return !clientID.trimmingCharacters(in: .whitespaces).isEmpty }
    return true
  }

  @ViewBuilder private var clientFields: some View {
    Section {
      if provider?.id == "gmail" {
        Text("Create a Web application OAuth client in Google Cloud Personal mode with “Use this client for an AI-powered agent” enabled. Personal mode enables the Gmail APIs for you.")
      } else if provider != nil {
        Text("Register a GitHub App and add this address as its callback URL. Enter the app’s client ID and client secret.")
      } else {
        Text("This server can’t set up sign-in by itself. Register the redirect address in the provider’s developer settings, then enter the client ID.")
      }
      if let provider, let docs = URL(string: provider.docs) {
        Link("\(provider.publisher)’s setup guide", destination: docs)
      }
      LabeledContent("Authorized redirect URI") {
        HStack {
          Text(redirect).font(.system(.caption, design: .monospaced)).textSelection(.enabled)
          IconButton("Copy redirect URI", systemImage: "doc.on.doc") {
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(redirect, forType: .string)
          }
        }
      }
      TextField("Client ID", text: $clientID).disabled(busy)
      SecureField(provider == nil ? "Client secret (if it has one)" : "Client secret", text: $clientSecret)
        .disabled(busy)
    } header: {
      Text("OAuth client")
    }
  }

  @ViewBuilder private func waiting(_ url: URL) -> some View {
    Section {
      Label("Finish signing in to \(url.host() ?? "the provider") in your browser.", systemImage: "safari")
      Text("When the provider sends you back to Rei, copy the full address from the browser’s address bar and paste it here. If the Rei page in your browser already says you’re signed in, choose Check Status.")
        .foregroundStyle(Ink.support)
      SecureField("Return address", text: $returnAddress, prompt: Text("Paste the full return address"))
        .disabled(busy)
      HStack {
        Button("Open Sign-in Page Again") { openURL(url) }
        Spacer()
        Button("Check Status") { Task { await checkStatus() } }.disabled(busy)
      }
    }
  }

  private func begin() async {
    busy = true
    error = nil
    defer { busy = false }
    do {
      if connector == nil, let preset = start.preset {
        let label = accountName.trimmingCharacters(in: .whitespaces)
        if existing.contains(where: { $0.name.lowercased() == label.lowercased() }) {
          error = "Choose a different name so you can tell your connections apart."
          return
        }
        let created = try await model.api.call(
          "connectors", method: "POST",
          body: ["url": .string(preset.url), "name": .string(label), "requestId": .string(requestID)])
        connector = try created["connector"].decoded(ConnectorItem.self)
      }
      guard let connector else { return }
      var body: Value = [:]
      let id = clientID.trimmingCharacters(in: .whitespaces)
      let secret = clientSecret.trimmingCharacters(in: .whitespaces)
      if !id.isEmpty { body["clientId"] = .string(id) }
      if !id.isEmpty && !secret.isEmpty { body["clientSecret"] = .string(secret) }
      let result = try await model.api.call("connectors/\(connector.id.segment)/oauth/start", method: "POST", body: body)
      guard let url = URL(string: result["authorizationUrl"].text), url.scheme?.lowercased() == "https" else {
        throw ClientError.server("The sign-in page address isn’t valid. Try again.")
      }
      authorization = url
      openURL(url)
    } catch {
      let message = error.localizedDescription
      if message.localizedCaseInsensitiveContains("client registration") || message.contains("clientId") {
        needsClient = true
        self.error = "This server needs an OAuth client of your own. Enter its client ID below."
      } else {
        self.error = message
      }
    }
  }

  private func finish() async {
    guard let authorization else { return }
    busy = true
    error = nil
    defer { busy = false }
    let pasted = returnAddress.trimmingCharacters(in: .whitespacesAndNewlines)
    if let failed = URLComponents(string: pasted)?.queryItems?.first(where: { $0.name == "oauth_error" })?.value {
      error = "Sign-in didn’t complete: \(failed)"
      return
    }
    do {
      let body = try SignInReturn.payload(start: authorization, address: pasted, connector: true)
      let result = try await model.api.call("connectors/oauth/finish", method: "POST", body: body)
      returnAddress = ""
      done(try result["connector"].decoded(ConnectorItem.self))
    } catch { self.error = error.localizedDescription }
  }

  private func checkStatus() async {
    guard let id = connector?.id else { return }
    busy = true
    error = nil
    defer { busy = false }
    do {
      let list = try await model.api.call("connectors").items("connectors", as: ConnectorItem.self)
      guard let fresh = list.first(where: { $0.id == id }) else {
        error = "That connector no longer exists."
        return
      }
      if fresh.status == "connected" {
        done(fresh)
      } else {
        error = "Not signed in yet. Finish in the browser, or paste the return address."
      }
    } catch { self.error = error.localizedDescription }
  }
}

// MARK: - Detail

private struct ConnectorDetail: View {
  let model: Workspace
  let id: String
  let navigate: CapabilityNavigate
  let open: (String?) -> Void
  @State private var connector: ConnectorItem?
  @State private var missing = false
  @State private var loadError: String?
  @State private var error: String?
  @State private var notice: String?
  @State private var tools: [ConnectorTool]?
  @State private var toolsError: String?
  @State private var refreshing = false
  @State private var renaming = false
  @State private var name = ""
  @State private var token = ""
  @State private var tokenHeader = ""
  @State private var busy = false
  @State private var confirmYolo = false
  @State private var removing: String?
  @State private var signIn: ConnectorSignInSheet.Start?
  @State private var agentsAllowed: [String]?
  @State private var agentsLoaded = false

  var body: some View {
    CapabilityDetailPage(back: "Connectors", title: connector?.name ?? "Connector",
                         subtitle: connector.map { $0.isDevice ? "Lent by \($0.deviceLabel)" : CapabilityText.host($0.url) },
                         onBack: { open(nil) }) {
      if let connector, !connector.isDevice {
        IconButton("Rename", systemImage: "pencil") {
          name = connector.name
          renaming = true
        }
      }
    } content: {
      if missing {
        Section { EmptyState(title: "Connector removed", systemImage: "cable.connector",
                             message: "That connector no longer exists.") }
      } else if let loadError {
        Section { FailureState(message: loadError) { Task { await load() } } }
      } else if let c = connector {
        if renaming && !c.isDevice {
          Section("Name") {
            TextField("Connector name", text: $name).onSubmit { Task { await rename() } }
            HStack {
              Spacer()
              Button("Cancel") { renaming = false }
              Button("Save") { Task { await rename() } }
                .disabled(name.trimmingCharacters(in: .whitespaces).isEmpty)
            }
          }
        }
        status(c)
        if c.auth == "token" && !c.isDevice { tokenSection(c) }
        permissions(c)
        toolsSection(c)
        if !c.isDevice {
          Section {
            Button("Remove Connector…", role: .destructive) { removing = c.name }
          } footer: {
            Text(c.plugin == nil ? "Signs out and forgets it. You can add it again later."
                 : "This connector belongs to a plugin; it comes back if the plugin sets it up again.")
          }
        }
      } else {
        Section { ProgressView("Loading connector…").frame(maxWidth: .infinity) }
      }
    }
    .task { await load() }
    .confirmDestructive($removing, title: { _ in "Remove this connector?" },
                        message: { "“\($0)” is signed out and forgotten, and the permissions you gave for its tools end. You can add it again later." },
                        action: "Remove") { _ in Task { await remove() } }
    .alert("Enable YOLO for this connector?", isPresented: $confirmYolo) {
      Button("Cancel", role: .cancel) {}
      Button("Enable YOLO, Including Irreversible Actions", role: .destructive) {
        Task { await setProfile("yolo", confirmed: true) }
      }
    } message: {
      Text("All MCP tools may run without asking, including writes, messages and irreversible deletion. Data can be permanently lost or sent outside your control. Chat permissions and trigger allowlists will not add prompts. Enable this only if you accept those risks.")
    }
    .sheet(item: $signIn) { start in
      ConnectorSignInSheet(model: model, start: start, existing: []) { result in
        signIn = nil
        if let result { notice = "Signed in to \(result.name)." }
        Task { await load() }
      }
    }
  }

  @ViewBuilder private func status(_ c: ConnectorItem) -> some View {
    Section("Status") {
      HStack {
        Badge(text: c.statusWord, tone: c.tone)
        Text(c.toolsLine).foregroundStyle(Ink.support)
        Spacer()
        if !c.isDevice && c.status == "needs_auth" && c.auth != "token" {
          Button(ConnectorCatalogEntry.all.contains { $0.id == "gmail" && $0.matches(c.url) } ? "Sign in with Google…" : "Sign In Again…") {
            signIn = .init(connector: c, preset: nil)
          }.buttonStyle(.borderedProminent)
        }
      }
      if c.status == "error", !c.isOffline, let message = c.error { InlineError(message: message) }
      if c.isDevice {
        Text("Lent by \(c.deviceLabel)").font(.callout).foregroundStyle(Ink.support)
        Text(ConnectorItem.deviceNote).font(.caption).foregroundStyle(Ink.support)
      } else {
        Text(c.url).font(.callout).foregroundStyle(Ink.support).textSelection(.enabled)
      }
      if !c.isDevice {
        if let plugin = c.plugin {
          HStack {
            Text("Part of the plugin")
            Button(plugin.name + (plugin.enabled ? "" : " (disabled)")) { navigate(.plugins, plugin.id) }.buttonStyle(.link)
          }
        } else {
          Text("Standalone: no plugin owns it").foregroundStyle(Ink.support)
        }
      }
      if agentsLoaded {
        HStack(alignment: .center, spacing: 12) {
          VStack(alignment: .leading, spacing: 2) {
            Text("Agents that may use it")
            Text(CapabilityText.agents(agentsAllowed, model.agents))
              .font(.callout)
              .foregroundStyle(Ink.support)
              .fixedSize(horizontal: false, vertical: true)
              .textSelection(.enabled)
          }
          Spacer(minLength: 12)
          Button("Agent Settings…") {
            AppModel.shared.settingsItem = nil
            AppModel.shared.settings = .agents
          }
          .controlSize(.small)
        }
      }
      if let notice { CapabilityNotice(text: notice) }
      InlineError(message: error)
    }
  }

  @ViewBuilder private func tokenSection(_ c: ConnectorItem) -> some View {
    let header = tokenHeader.trimmingCharacters(in: .whitespaces)
    let headerChanged = header.lowercased() != (c.tokenHeader ?? "").lowercased()
    Section {
      if c.status == "needs_auth", let message = c.error { Text(message).foregroundStyle(Ink.attention) }
      SecureField("Token", text: $token, prompt: Text("Leave blank to keep the saved token"))
      TextField("Token header name", text: $tokenHeader, prompt: Text("Authorization"))
      HStack {
        Text("Leave the header blank to send the token as an Authorization bearer token.")
          .font(.caption).foregroundStyle(Ink.support)
        Spacer()
        Button(busy ? "Saving…" : "Save Authentication") { Task { await saveToken(c, headerChanged: headerChanged) } }
          .disabled(busy || (token.trimmingCharacters(in: .whitespaces).isEmpty && !headerChanged))
      }
    } header: {
      Text("Token authentication")
    }
  }

  @ViewBuilder private func permissions(_ c: ConnectorItem) -> some View {
    Section {
      Picker("MCP permission profile", selection: Binding(get: { c.mcpProfile ?? "always_ask" }, set: { value in
        if value == "yolo" { confirmYolo = true } else { Task { await setProfile(value) } }
      })) {
        ForEach(ConnectorText.profiles, id: \.self) { Text(ConnectorText.profileLabel($0)).tag($0) }
      }
      .disabled(busy || c.providerIdentity == nil || c.mcpProfileRevision == nil)
      Text("Always Ask prompts for each call. Read-only runs claimed read-only tools automatically and asks before every other action. Read and write also runs reversible writes automatically. A grant for a chat skips prompts for the tool you approved. YOLO runs all tools, including permanent deletes, without per-call prompts. A provider can mislabel a tool.")
        .font(.caption).foregroundStyle(Ink.support)
      Toggle(isOn: Binding(get: { c.holdsPrivate }, set: { on in Task { await patch(["holdsPrivate": .bool(on)]) } })) {
        VStack(alignment: .leading, spacing: 2) {
          Text("Holds my data")
          Text("Reading from it marks the chat as having read your private data, so sending things out asks first.")
            .font(.caption).foregroundStyle(Ink.support)
        }
      }.disabled(busy)
    } header: {
      Text("Permissions")
    }
  }

  @ViewBuilder private func toolsSection(_ c: ConnectorItem) -> some View {
    Section {
      if c.isOffline {
        Text(c.offlineNote).foregroundStyle(Ink.support)
      } else if let toolsError { InlineError(message: toolsError) }
      if let tools {
        if tools.isEmpty {
          Text("This connector has no tools.").foregroundStyle(Ink.support)
        } else {
          ForEach(tools) { tool in toolRow(tool) }
        }
      } else if toolsError == nil && (c.status == "connected" || c.status == "error") {
        ProgressView("Loading tools…").frame(maxWidth: .infinity)
      }
    } header: {
      HStack {
        Text("Tools")
        Spacer()
        Button(refreshing ? "Refreshing…" : "Refresh Tools", systemImage: "arrow.clockwise") {
          Task { await loadTools(refresh: true) }
        }
        .controlSize(.small).disabled(refreshing || (c.status != "connected" && c.status != "error"))
      }
    } footer: {
      Text("These are effect classifications, not permissions. A manual Read downgrade is bound to the inspected definition and never makes an unmarked tool automatic in Read-only. The MCP profile decides which calls need approval.")
    }
  }

  @ViewBuilder private func toolRow(_ tool: ConnectorTool) -> some View {
    HStack(alignment: .top, spacing: 12) {
      VStack(alignment: .leading, spacing: 3) {
        Text(tool.title.flatMap { $0.isEmpty ? nil : $0 } ?? tool.name).font(.body.weight(.medium))
        if tool.title != nil && tool.title != tool.name {
          Text(tool.name).font(.caption.monospaced()).foregroundStyle(Ink.support)
        }
        if !tool.description.isEmpty {
          Text(tool.description).font(.callout).foregroundStyle(Ink.support).lineLimit(3).help(tool.description)
        }
      }
      Spacer(minLength: 8)
      Picker("Class of \(tool.name)", selection: Binding(get: { tool.value }, set: { value in
        Task { await setClass(tool, value == tool.defaultClass ? nil : value) }
      })) {
        ForEach(ConnectorText.classes, id: \.self) { value in
          Text(ConnectorText.classLabel(value) + (value == tool.defaultClass ? " (default)" : "")).tag(value)
        }
      }
      .labelsHidden().fixedSize().disabled(tool.defaultClass == "irreversible")
      .help(tool.defaultClass == "irreversible"
            ? "This tool is classified as irreversible and cannot be downgraded. Whether approval is required depends on the connector’s MCP permission profile."
            : "How this tool’s effect is classified")
      if tool.override != nil {
        Button("Reset") { Task { await setClass(tool, nil) } }.accessibilityLabel("Reset \(tool.name)")
      }
    }
  }

  // MARK: Actions

  private func load() async {
    do {
      let list = try await model.api.call("connectors").items("connectors", as: ConnectorItem.self)
      guard let c = list.first(where: { $0.id == id }) else {
        missing = true
        return
      }
      connector = c
      tokenHeader = c.tokenHeader ?? ""
      loadError = nil
      if c.status == "connected" || c.status == "error" {
        await loadTools(refresh: false)
      } else {
        tools = nil
        toolsError = c.status == "needs_auth" ? "Sign in to see this connector’s tools." : nil
      }
      if let agents = try? await model.api.call("agents")["agents"].list {
        agentsAllowed = agents.allSatisfy({ $0["allowedConnectorIds"] == .null })
          ? nil
          : agents.filter {
            $0["allowedConnectorIds"] == .null || $0["allowedConnectorIds"].list.contains(.string(id))
          }.map { $0["id"].text }
        agentsLoaded = !agents.isEmpty
      } else {
        agentsLoaded = false
      }
    } catch { loadError = error.localizedDescription }
  }

  private func loadTools(refresh: Bool) async {
    refreshing = refresh
    defer { refreshing = false }
    do {
      let result = try await model.api.call("connectors/\(id.segment)/tools", query: refresh ? ["refresh": "1"] : [:])
      tools = result.items("tools", as: ConnectorTool.self)
      toolsError = nil
      // A successful fetch moves a connector out of "error"; pick up the new status.
      if let fresh = try? await model.api.call("connectors").items("connectors", as: ConnectorItem.self)
        .first(where: { $0.id == id }), fresh.status != connector?.status
      {
        connector = fresh
      }
    } catch {
      tools = nil
      toolsError = connector?.status == "needs_auth"
        ? "Sign in to see this connector’s tools." : error.localizedDescription
    }
  }

  private func patch(_ body: Value) async {
    busy = true
    error = nil
    notice = nil
    defer { busy = false }
    do {
      connector = try await model.api.call("connectors/\(id.segment)", method: "PATCH", body: body)["connector"]
        .decoded(ConnectorItem.self)
    } catch { self.error = error.localizedDescription }
  }

  private func rename() async {
    let next = name.trimmingCharacters(in: .whitespaces)
    guard !next.isEmpty, next != connector?.name else {
      renaming = false
      return
    }
    await patch(["name": .string(next)])
    if error == nil { renaming = false }
  }

  private func saveToken(_ c: ConnectorItem, headerChanged: Bool) async {
    var body: Value = [:]
    let value = token.trimmingCharacters(in: .whitespaces)
    if !value.isEmpty { body["token"] = .string(value) }
    if headerChanged {
      let header = tokenHeader.trimmingCharacters(in: .whitespaces)
      body["tokenHeader"] = header.isEmpty ? .null : .string(header)
    }
    await patch(body)
    guard error == nil else { return }
    token = ""
    tokenHeader = connector?.tokenHeader ?? ""
    notice = "Saved authentication."
    if connector?.status == "connected" {
      await loadTools(refresh: false)
    } else {
      tools = nil
      toolsError = connector?.error
    }
  }

  private func setProfile(_ profile: String, confirmed: Bool = false) async {
    guard let c = connector, let identity = c.providerIdentity, let revision = c.mcpProfileRevision else { return }
    busy = true
    error = nil
    defer { busy = false }
    do {
      connector = try await model.api.call(
        "connectors/\(id.segment)/profile", method: "PUT",
        body: ["profile": .string(profile), "providerIdentity": .string(identity),
               "expectedRevision": .string(revision), "confirmYolo": .bool(confirmed)])["connector"]
        .decoded(ConnectorItem.self)
    } catch { self.error = error.localizedDescription }
  }

  private func setClass(_ tool: ConnectorTool, _ value: String?) async {
    error = nil
    do {
      var body: Value = ["actionClass": value.map(Value.string) ?? .null]
      if let fingerprint = tool.definitionFingerprint { body["definitionFingerprint"] = .string(fingerprint) }
      try await model.api.call("connectors/\(id.segment)/tools/\(tool.name.segment)", method: "PUT", body: body)
      await loadTools(refresh: false)
    } catch { self.error = error.localizedDescription }
  }

  private func remove() async {
    busy = true
    defer { busy = false }
    do {
      try await model.api.call("connectors/\(id.segment)", method: "DELETE")
      open(nil)
    } catch {
      if error.localizedDescription.localizedCaseInsensitiveContains("no longer exists") {
        open(nil)
      } else {
        self.error = error.localizedDescription
      }
    }
  }
}
