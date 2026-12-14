import SwiftUI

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
      case .folders: ThisMacPlaceholder(text: "Folders you add here can be chosen as a chat's workspace.")
      case .mcp: ThisMacPlaceholder(text: "MCP servers you add here run on this Mac and reach Rei as connectors.")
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
private func linkSettings() -> LinkSettings { LinkHelper.shared.status?.settings ?? LinkSettings() }

@MainActor
private func change(_ model: Workspace, _ edit: (inout LinkSettings) -> Void) {
  var settings = linkSettings()
  edit(&settings)
  Task { await LinkHelper.shared.update(settings, server: model.api.origin.absoluteString) }
}

private struct ThisMacLending: View {
  let model: Workspace
  private var link: LinkHelper { LinkHelper.shared }

  var body: some View {
    let settings = linkSettings()
    Form {
      Section {
        // Follows Rei Link's own state, so a start that failed shows as off.
        Toggle(isOn: Binding(get: { settings.lend }, set: { on in change(model) { $0.lend = on } })) {
          GeneralLabel(
            "Lend from this Mac",
            help: "Rei Link keeps this Mac linked to Rei, even after Rei quits. Only what you turn on is lent.")
        }
        .toggleStyle(.switch)
        .disabled(!link.available)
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
            Text(code.prefix(3) + " " + code.suffix(3))
              .font(.system(.title2, design: .monospaced)).textSelection(.enabled)
          }
          Text("Click the Rei extension in Chrome's toolbar and enter this code. It works once, until \(expires.formatted(date: .omitted, time: .shortened)).")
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

private struct ThisMacPlaceholder: View {
  let text: String

  var body: some View {
    Form {
      Section { Text(text).foregroundStyle(Ink.support) }
    }
    .generalForm()
  }
}
