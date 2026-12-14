import SwiftUI

/// Settings → MCP: tokens that let outside MCP clients read and change chosen Knowledge folders, and how to connect.
struct MCPSettings: View {
  let model: Workspace
  @State private var tab: MCPTab = .tokens
  @State private var tokens: [Value]?
  @State private var endpointPath = "/api/mcp/knowledge"
  @State private var error: String?
  @State private var busyID: String?
  @State private var editing: MCPEditing?
  @State private var revealed: MCPSecret?
  @State private var rotating: Value?
  @State private var revoking: Value?

  private var endpoint: String {
    model.api.origin.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/")) + endpointPath
  }

  var body: some View {
    GeneralTabbedPage(
      title: "MCP",
      lead: "Let other apps use your Knowledge over MCP. Access is denied until you create a token and allow folders.",
      tabs: [(.tokens, tokens.map { "Tokens (\($0.count))" } ?? "Tokens"), (.endpoint, "Endpoint")],
      selection: $tab
    ) {
      Button("New Token", systemImage: "plus") { editing = MCPEditing(token: nil) }
        .buttonStyle(.borderedProminent)
    } content: { tab in
      switch tab {
      case .tokens: tokenList
      case .endpoint: endpointView
      }
    }
    .generalOpensItem($tab) { MCPTab(rawValue: $0) }
    .task { await load() }
    .sheet(item: $editing) { edit in
      MCPTokenEditor(model: model, initial: edit.token) { reply, created in
        editing = nil
        let token = reply["token"]
        if created {
          tokens = [token] + (tokens ?? [])
          revealed = MCPSecret(name: token["name"].text, secret: reply["secret"].text, rotated: false)
        } else {
          replace(token)
        }
      } cancel: {
        editing = nil
      }
    }
    .sheet(item: $revealed) { secret in
      MCPSecretSheet(secret: secret, endpoint: endpoint) { revealed = nil }
    }
    .alert(
      rotating.map { "Rotate the secret for “\($0["name"].text)”?" } ?? "",
      isPresented: Binding(get: { rotating != nil }, set: { if !$0 { rotating = nil } }), presenting: rotating
    ) { token in
      Button("Cancel", role: .cancel) {}
      Button("Rotate Secret") { rotate(token) }
    } message: { _ in
      Text(
        "The current secret stops working at once and a new one is issued. Any client using the old secret stops working until you update it."
      )
    }
    .confirmDestructive(
      $revoking, title: { "Revoke “\($0["name"].text)”?" },
      message: { _ in
        "Revoking this token is permanent. Clients using it lose access at once. Revision history written by this token keeps its name."
      },
      action: "Revoke Token"
    ) { token in revoke(token) }
  }

  // MARK: Tokens

  @ViewBuilder private var tokenList: some View {
    if let tokens {
      if tokens.isEmpty {
        VStack {
          EmptyState(
            title: "No MCP tokens yet", systemImage: "point.3.connected.trianglepath.dotted",
            message: "Create a token for each app you connect. It shows here with its permissions and allowed folders.")
          InlineError(message: error)
        }
      } else {
        Form {
          if let error { Section { InlineError(message: error) } }
          ForEach(tokens, key: "id") { token in
            Section { row(token) }
          }
        }
        .generalForm()
      }
    } else if let error {
      FailureState(message: error) { Task { await load() } }
    } else {
      ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
    }
  }

  private func row(_ token: Value) -> some View {
    let id = token["id"].text
    let name = token["name"].text
    let permissions = token["permissions"]
    let pages = token["allowedPages"].list
    let anyFlag = permissions["read"].flag || permissions["write"].flag || permissions["delete"].flag
    let liveFolder = pages.contains { $0["status"] == "live" }
    return VStack(alignment: .leading, spacing: 10) {
      HStack(alignment: .top, spacing: 8) {
        VStack(alignment: .leading, spacing: 3) {
          HStack(spacing: 6) {
            Text(name).font(.headline)
            Text(token["tokenPrefix"].text + "…").font(.system(.caption, design: .monospaced))
              .foregroundStyle(Ink.support)
            Badge(text: token["enabled"].flag ? "Active" : "Disabled", tone: token["enabled"].flag ? .accent : .neutral)
          }
          Text(
            token["lastUsedAt"].numeric > 0 ? "Last used \(Format.relative(token["lastUsedAt"].numeric))" : "Never used"
          )
          .font(.callout).foregroundStyle(Ink.support)
        }
        Spacer()
        Toggle(
          "Enabled",
          isOn: Binding(get: { token["enabled"].flag }, set: { setEnabled(token, $0) })
        )
        .toggleStyle(.switch).labelsHidden().disabled(busyID == id)
        .help(token["enabled"].flag ? "Disable token" : "Enable token")
        .accessibilityLabel("Enable \(name)")
        IconButton("Edit \(name)", systemImage: "pencil") { editing = MCPEditing(token: token) }.disabled(busyID == id)
        IconButton("Rotate secret for \(name)", systemImage: "arrow.triangle.2.circlepath") { rotating = token }
          .disabled(busyID == id)
        IconButton("Revoke \(name)", systemImage: "trash", role: .destructive) { revoking = token }
          .disabled(busyID == id)
      }
      HStack(spacing: 6) {
        if anyFlag && liveFolder {
          if permissions["read"].flag { Badge(text: "Read") }
          if permissions["write"].flag { Badge(text: "Write") }
          if permissions["delete"].flag { Badge(text: "Delete") }
        } else {
          Badge(text: "No access", tone: .attention)
          if anyFlag && !liveFolder {
            Text("No live folders allowed").font(.caption).foregroundStyle(Ink.support)
          }
        }
      }
      if pages.isEmpty {
        Text("No allowed folders.").font(.callout).foregroundStyle(Ink.support)
      } else {
        VStack(alignment: .leading, spacing: 4) {
          ForEach(pages, key: "pageId") { page in
            HStack(spacing: 6) {
              Image(systemName: "folder").foregroundStyle(Ink.support).accessibilityHidden(true)
              Text(page["path"].text.isEmpty ? (page["title"].text.isEmpty ? page["pageId"].text : page["title"].text) : page["path"].text)
                .lineLimit(1).truncationMode(.middle)
              if page["status"] == "trashed" { Badge(text: "In Trash", tone: .attention) }
              if page["status"] == "missing" { Badge(text: "Missing", tone: .error) }
            }
            .font(.callout)
          }
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel("Allowed folders for \(name)")
      }
    }
    .padding(.vertical, 4)
  }

  // MARK: Endpoint

  private var endpointView: some View {
    Form {
      Section {
        GeneralCode(text: endpoint, copyLabel: "Copy endpoint address")
      } header: {
        Text("Knowledge MCP endpoint")
      } footer: {
        Text(
          "Access is denied by default. Create a token, choose allowed Knowledge folders, and turn on Read, Write or Delete."
        ).font(.callout).foregroundStyle(Ink.support)
      }
      Section("Connect a client") {
        Text("Send the header Authorization: Bearer <token> over Streamable HTTP (POST). For example:")
          .fixedSize(horizontal: false, vertical: true)
        GeneralCode(text: MCPSnippet.json(endpoint), copyLabel: "Copy client setup example")
      }
    }
    .generalForm()
  }

  // MARK: Actions

  private func load() async {
    do {
      let reply = try await model.api.call("knowledge/mcp/tokens")
      if !reply["endpointPath"].text.isEmpty { endpointPath = reply["endpointPath"].text }
      tokens = reply["tokens"].list
      error = nil
    } catch { self.error = model.generalMessage(error) }
  }

  private func replace(_ token: Value) {
    if let index = tokens?.firstIndex(where: { $0["id"] == token["id"] }) { tokens?[index] = token }
  }

  private func setEnabled(_ token: Value, _ enabled: Bool) {
    busyID = token["id"].text
    error = nil
    Task {
      defer { busyID = nil }
      do {
        let reply = try await model.api.call(
          "knowledge/mcp/tokens/" + token["id"].text.segment, method: "PATCH", body: ["enabled": .bool(enabled)])
        replace(reply["token"])
      } catch { self.error = model.generalMessage(error) }
    }
  }

  private func rotate(_ token: Value) {
    busyID = token["id"].text
    error = nil
    Task {
      defer { busyID = nil }
      do {
        let reply = try await model.api.call(
          "knowledge/mcp/tokens/" + token["id"].text.segment + "/rotate", method: "POST", body: [:])
        replace(reply["token"])
        revealed = MCPSecret(name: reply["token"]["name"].text, secret: reply["secret"].text, rotated: true)
      } catch { self.error = model.generalMessage(error) }
    }
  }

  private func revoke(_ token: Value) {
    busyID = token["id"].text
    error = nil
    Task {
      defer { busyID = nil }
      do {
        _ = try await model.api.call("knowledge/mcp/tokens/" + token["id"].text.segment, method: "DELETE")
        tokens?.removeAll { $0["id"] == token["id"] }
      } catch { self.error = model.generalMessage(error) }
    }
  }
}

enum MCPTab: String, Hashable {
  case tokens, endpoint
}

struct MCPEditing: Identifiable {
  let id = UUID()
  let token: Value?
}

struct MCPSecret: Identifiable {
  let id = UUID()
  let name: String
  let secret: String
  let rotated: Bool
}

enum MCPSnippet {
  static func json(_ endpoint: String, token: String = "<token>") -> String {
    let config: Value = [
      "mcpServers": [
        "rei-knowledge": [
          "type": "http", "url": .string(endpoint), "headers": ["Authorization": .string("Bearer \(token)")],
        ]
      ]
    ]
    return config.formatted
  }
}

/// Shown once after a token is created or rotated: the secret and ready-to-paste setup.
private struct MCPSecretSheet: View {
  let secret: MCPSecret
  let endpoint: String
  let done: () -> Void

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      Text(secret.rotated ? "New secret for “\(secret.name)”" : "Token “\(secret.name)” created").font(.title2.bold())
      Label(
        "Copy this secret now. Rei will not show it again; closing this clears it for good.",
        systemImage: "exclamationmark.triangle"
      )
      .foregroundStyle(Ink.attention).fixedSize(horizontal: false, vertical: true)
      VStack(alignment: .leading, spacing: 4) {
        Text("Bearer token").font(.caption).foregroundStyle(Ink.support)
        GeneralCode(text: secret.secret, copyLabel: "Copy secret")
      }
      VStack(alignment: .leading, spacing: 4) {
        Text("Authorization header").font(.caption).foregroundStyle(Ink.support)
        GeneralCode(text: "Authorization: Bearer \(secret.secret)", copyLabel: "Copy Authorization header")
      }
      DisclosureGroup("MCP client config") {
        Scroller {
          GeneralCode(text: MCPSnippet.json(endpoint, token: secret.secret), copyLabel: "Copy MCP client config")
        }
        .frame(maxHeight: 180)
      }
      HStack {
        Spacer()
        Button("Done", action: done).buttonStyle(.borderedProminent).keyboardShortcut(.defaultAction)
      }
    }
    .padding(24)
    .frame(width: 520)
    .interactiveDismissDisabled()
  }
}
