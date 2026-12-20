import SwiftUI

/// Settings → Permissions: the level each agent's new chats start at, the sandbox network list, and what you have
/// allowed in advance.
struct PermissionSettings: View {
  let model: Workspace
  @State private var tab: PermissionTab = .defaults
  @State private var grantCount: Int?

  var body: some View {
    GeneralTabbedPage(
      title: "Permissions",
      tabs: [
        (.defaults, "New chats"), (.sandbox, "Sandbox"),
        (.grants, grantCount.map { "Allowed in advance (\($0))" } ?? "Allowed in advance"),
      ],
      selection: $tab
    ) { tab in
      switch tab {
      case .defaults: PermissionDefaults(model: model)
      case .sandbox: PermissionSandboxNetwork(model: model)
      case .grants: PermissionGrants(model: model, count: $grantCount)
      }
    }
    .generalOpensItem($tab) { PermissionTab(rawValue: $0) }
  }
}

enum PermissionTab: String, Hashable {
  case defaults, sandbox, grants
}

enum PermissionProfile {
  static let all = ["strict", "standard", "yolo"]
  static func label(_ profile: String) -> String {
    switch profile {
    case "strict": "Strict"
    case "standard": "Standard"
    case "yolo": "YOLO"
    default: profile.displayName
    }
  }
  static func help(_ profile: String) -> String {
    switch profile {
    case "strict": "Asks before web research and actions outside the sandbox."
    case "standard": "Researches, makes reversible edits, manages triggers, and updates memory automatically."
    case "yolo":
      "Runs built-in actions automatically, including sends and irreversible actions. Logins still need you."
    default: ""
    }
  }
  static let yoloWarning =
    "YOLO skips most approvals. Content the agent reads on the web could talk it into things you wouldn’t choose."
}

// MARK: - New chats

private struct PermissionDefaults: View {
  let model: Workspace
  @State private var agents: [Value]?
  @State private var busy: String?
  @State private var errors: [String: String] = [:]
  @State private var loadError: String?

  var body: some View {
    Form {
      if let agents {
        ForEach(agents, key: "id") { agent in
          let id = agent["id"].text
          let profile = agent["defaultProfile"].text
          Section {
            Picker(selection: Binding(get: { profile }, set: { pick($0, for: id) })) {
              ForEach(PermissionProfile.all, id: \.self) { Text(PermissionProfile.label($0)).tag($0) }
            } label: {
              GeneralLabel(
                agents.count > 1 ? "\(agent["name"].text): start new chats at" : "Start new chats at",
                help: PermissionProfile.help(profile) + " Chats already open keep their own level.")
            }
            .disabled(busy == id)
            if profile == "yolo" {
              Label(PermissionProfile.yoloWarning, systemImage: "exclamationmark.triangle")
                .foregroundStyle(Ink.attention).fixedSize(horizontal: false, vertical: true)
            }
            InlineError(message: errors[id])
          }
        }
      } else if let loadError {
        Section { InlineError(message: loadError) }
      } else {
        ProgressView().frame(maxWidth: .infinity)
      }
    }
    .generalForm()
    .task {
      do {
        agents = try await model.api.call("agents")["agents"].list
      } catch { loadError = model.generalMessage(error) }
    }
  }

  private func pick(_ profile: String, for id: String) {
    guard let index = agents?.firstIndex(where: { $0["id"].text == id }),
      agents?[index]["defaultProfile"].text != profile
    else { return }
    busy = id
    errors[id] = nil
    Task {
      defer { busy = nil }
      do {
        let reply = try await model.api.call(
          "agents/" + id.segment, method: "PATCH", body: ["defaultProfile": .string(profile)])
        if reply["agent"] != .null { agents?[index] = reply["agent"] } else { agents?[index]["defaultProfile"] = .string(profile) }
      } catch { errors[id] = model.generalMessage(error) }
    }
  }
}

// MARK: - Sandbox network

/// The sites Whitelist agents reach without asking. The server checks and normalizes the list on save.
struct PermissionSandboxNetwork: View {
  let model: Workspace
  @State private var entries: [String]?
  @State private var saved: [String] = []
  @State private var defaults: [String] = []
  @State private var draft = ""
  @State private var busy = false
  @State private var phase: SaveStatus.Phase = .idle
  @State private var error: String?

  private static let maxEntries = 200

  var body: some View {
    Form {
      Section {
        Text(
          "Whitelist agents reach these sites on ports 80 and 443 without asking. Use a host name (pypi.org), a wildcard for subdomains (*.github.com), an IP address, or a network (10.0.0.0/8)."
        ).fixedSize(horizontal: false, vertical: true)
        Text(
          "Local network: an address on your local network is reachable only when both its host name and the address are on this list. For example, add wiki.lan and 10.0.0.0/8 together. An agent set to Any reaches your local network without this list."
        ).font(.callout).foregroundStyle(Ink.support).fixedSize(horizontal: false, vertical: true)
      }
      if let entries {
        Section {
          HStack {
            TextField("Add a site or network", text: $draft, prompt: Text("example.com"))
              .autocorrectionDisabled().onSubmit(add)
            Button("Add", action: add).disabled(busy || draft.trimmingCharacters(in: .whitespaces).isEmpty)
          }
          if entries.isEmpty {
            Text("The list is empty. Whitelist agents ask before reaching any site.").foregroundStyle(Ink.support)
          }
          ForEach(entries, id: \.self) { entry in
            HStack {
              Text(entry).font(.system(.body, design: .monospaced)).textSelection(.enabled)
              Spacer()
              IconButton("Remove \(entry)", systemImage: "minus.circle") {
                self.entries?.removeAll { $0 == entry }
                phase = .idle
              }
              .disabled(busy)
            }
          }
        } header: {
          Text("Sandbox whitelist")
        } footer: {
          Text("\(entries.count) of \(Self.maxEntries) entries. Changes apply to the next request each agent makes.")
            .font(.callout).foregroundStyle(Ink.support)
        }
        Section {
          HStack {
            InlineError(message: error)
            SaveStatus(phase: phase)
            Spacer()
            Button("Restore Defaults") { save(["reset": .bool(true)]) }
              .disabled(busy || entries == defaults)
            Button("Save Whitelist") { save(["whitelist": .array(entries.map(Value.string))]) }
              .buttonStyle(.borderedProminent).disabled(busy || entries == saved)
          }
        }
      } else if let error {
        Section { InlineError(message: error) }
      } else {
        ProgressView().frame(maxWidth: .infinity)
      }
    }
    .generalForm()
    .task {
      do {
        try accept(try await model.api.call("settings/sandbox-network"))
      } catch { self.error = model.generalMessage(error) }
    }
  }

  private func accept(_ value: Value) throws {
    let settings = try value.decoded(APIModels.SandboxNetworkSettings.self)
    entries = settings.whitelist
    saved = settings.whitelist
    defaults = settings.defaults
  }

  private func add() {
    let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty, var list = entries else { return }
    if list.contains(where: { $0.lowercased() == text.lowercased() }) {
      error = "“\(text)” is already on the list."
      return
    }
    guard list.count < Self.maxEntries else {
      error = "The list holds at most \(Self.maxEntries) entries."
      return
    }
    list.append(text)
    entries = list
    draft = ""
    error = nil
    phase = .idle
  }

  private func save(_ body: Value) {
    busy = true
    error = nil
    phase = .saving
    Task {
      defer { busy = false }
      do {
        try accept(try await model.api.call("settings/sandbox-network", method: "PUT", body: body))
        phase = .saved
      } catch {
        phase = .failed(model.generalMessage(error))
      }
    }
  }
}

// MARK: - Allowed in advance

/// Grants in force, grouped by the agent they apply to, each with what it covers, how long it lasts and Revoke.
private struct PermissionGrants: View {
  let model: Workspace
  @Binding var count: Int?
  @State private var grants: [APIModels.Grant]?
  @State private var connectors: [String: String] = [:]
  @State private var sessions: [String: (title: String, agent: String)] = [:]
  @State private var error: String?
  @State private var revoking: APIModels.Grant?
  @State private var busy: String?
  @State private var rowErrors: [String: String] = [:]

  var body: some View {
    Group {
      if let grants {
        if grants.isEmpty {
          EmptyState(
            title: "Nothing allowed in advance", systemImage: "lock.shield",
            message: "When you approve an action for a chat, an agent, a set time or always, it shows here.")
        } else {
          Form {
            ForEach(groups(grants), id: \.key) { group in
              Section(group.title) {
                ForEach(group.grants, id: \.id) { grant in row(grant) }
              }
            }
            if let error { Section { InlineError(message: error) } }
          }
          .generalForm()
        }
      } else if let error {
        FailureState(message: error) { Task { await load() } }
      } else {
        ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
      }
    }
    .task { await load() }
    .confirmDestructive(
      $revoking, title: { "Revoke “\(name($0))”?" },
      message: { _ in "The agent will ask again before doing this. Nothing it already did is undone." },
      action: "Revoke"
    ) { grant in revoke(grant) }
  }

  private func row(_ grant: APIModels.Grant) -> some View {
    let id = grant.id
    let mcp = mcpTarget(grant)
    return HStack(alignment: .top, spacing: 10) {
      Image(systemName: mcp != nil ? "point.3.connected.trianglepath.dotted" : "checkmark.shield")
        .foregroundStyle(Ink.accent).frame(width: 20).accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 3) {
        Text(name(grant)).fontWeight(.medium).fixedSize(horizontal: false, vertical: true)
        HStack(spacing: 10) {
          if mcp == nil { Text(grant.destination ?? "Any destination") }
          Text(scope(grant))
          Text("Allowed \(Format.dateTime(grant.createdAt))")
        }
        .font(.callout).foregroundStyle(Ink.support)
        InlineError(message: rowErrors[id])
      }
      Spacer()
      Button(busy == id ? "Revoking…" : "Revoke…") { revoking = grant }.disabled(busy == id)
        .accessibilityLabel("Revoke \(name(grant))")
    }
  }

  private struct GrantGroup {
    let key: String
    let title: String
    let grants: [APIModels.Grant]
  }

  private func groups(_ grants: [APIModels.Grant]) -> [GrantGroup] {
    var buckets: [String: [APIModels.Grant]] = [:]
    for grant in grants { buckets[agentKey(grant), default: []].append(grant) }
    let order = [""] + model.agents.map(\.id)
    return buckets.keys.sorted { (order.firstIndex(of: $0) ?? .max, $0) < (order.firstIndex(of: $1) ?? .max, $1) }
      .map { key in
        let title =
          key.isEmpty ? "Every agent" : model.agents.first { $0.id == key }?.name ?? "An agent no longer here"
        return GrantGroup(
          key: key, title: title,
          grants: buckets[key]!.sorted { name($0).localizedStandardCompare(name($1)) == .orderedAscending })
      }
  }

  /// The agent a grant applies to: the agent for an agent grant, the chat's agent for a chat grant, else every agent.
  private func agentKey(_ grant: APIModels.Grant) -> String {
    if let agent = grant.agentId { return agent }
    let session = grant.sessionId ?? ""
    if !session.isEmpty {
      return model.chats.first { $0.id == session }?.agentId ?? sessions[session]?.agent ?? ""
    }
    return ""
  }

  private func mcpTarget(_ grant: APIModels.Grant) -> (app: String, tool: String)? {
    guard grant.connector == "mcp" else { return nil }
    let destination = grant.destination ?? ""
    guard let dot = destination.firstIndex(of: "."), dot != destination.startIndex else { return nil }
    let id = String(destination[..<dot])
    return (connectors[id] ?? "A connected app", String(destination[destination.index(after: dot)...]))
  }

  private func name(_ grant: APIModels.Grant) -> String {
    if let mcp = mcpTarget(grant) { return "\(mcp.app) · \(mcp.tool)" }
    return "\(grant.connector) · \(grant.operation)"
  }

  private func scope(_ grant: APIModels.Grant) -> String {
    let session = grant.sessionId ?? ""
    let title = model.chats.first { $0.id == session }?.name ?? sessions[session]?.title
    switch grant.length {
    case "always": return "Always"
    case "web_session": return title.map { "All web in “\($0)”" } ?? "All web in one chat"
    case "session": return title.map { "For the chat “\($0)”" } ?? "For one chat"
    case "agent":
      return model.agents.first { $0.id == grant.agentId }.map { "For the agent \($0.name)" }
        ?? "For one agent"
    case "hours":
      return (grant.expiresAt ?? 0) > 0 ? "Until \(Format.dateTime(grant.expiresAt ?? 0))" : "For a set time"
    default: return grant.length.displayName
    }
  }

  private func load() async {
    do {
      let list = try await model.api.call("grants")["grants"].decoded([APIModels.Grant].self)
      if let reply = try? await model.api.call("connectors") {
        connectors = Dictionary(
          reply["connectors"].list.map { ($0["id"].text, $0["name"].text) }, uniquingKeysWith: { a, _ in a })
      }
      let unknown = Set(list.map { $0.sessionId ?? "" }).filter { id in
        !id.isEmpty && !model.chats.contains { $0.id == id } && sessions[id] == nil
      }
      for id in unknown {
        if let session = try? await model.api.call("sessions/" + id.segment + "/summary")["session"] {
          sessions[id] = (session["title"].text, session["agentId"].text)
        }
      }
      grants = list
      count = list.count
      error = nil
    } catch { self.error = model.generalMessage(error) }
  }

  private func revoke(_ grant: APIModels.Grant) {
    let id = grant.id
    busy = id
    rowErrors[id] = nil
    Task {
      defer { busy = nil }
      do {
        _ = try await model.api.call("grants/" + id.segment, method: "DELETE")
      } catch {
        // Already gone is the same result as revoked: reload, and report only if it is still in force.
        let message = model.generalMessage(error)
        await load()
        if grants?.contains(where: { $0.id == id }) == true { rowErrors[id] = message }
        return
      }
      grants?.removeAll { $0.id == id }
      count = grants?.count
    }
  }
}
