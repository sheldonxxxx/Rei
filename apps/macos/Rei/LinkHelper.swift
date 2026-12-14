import AppKit
import ServiceManagement

/// Rei.app's side of Rei Link (ADR 0033): opens the embedded helper when lending starts, and reads and changes its
/// settings over the socket in the shared app group folder (Shared/LinkSocket.swift). Rei Link opens itself at login
/// while lending is on and quits when it stops, so it keeps lending after Rei quits.
@MainActor @Observable
final class LinkHelper {
  static let shared = LinkHelper()

  /// Rei Link's last answer; nil while it is not running.
  private(set) var status: LinkStatus?
  /// Why lending cannot start or the last change failed.
  private(set) var problem: String?

  /// The embedded Rei Link.
  private let helperURL = Bundle.main.bundleURL.appending(path: "Contents/Library/LoginItems/Rei Link.app")

  /// Lending needs a team-signed build: the socket's signature checks and Rei Link's access to the sign-in both
  /// come from the team.
  var available: Bool {
    LinkIdentity.team != nil && FileManager.default.fileExists(atPath: helperURL.path) && LinkSocket.path() != nil
  }

  /// macOS holds Rei Link's "open at login" until the owner allows it.
  var needsApproval: Bool { status?.needsApproval == true }

  /// Reads Rei Link's state if it is running.
  func refresh() async {
    guard available else {
      status = nil
      return
    }
    status = await send(LinkRequest(op: .status))
  }

  /// Turns lending on or off, or changes what is lent. Opens Rei Link when lending starts.
  func update(_ settings: LinkSettings, server: String) async {
    problem = nil
    guard available else {
      problem = "Lending needs a team-signed build of Rei."
      return
    }
    if settings.lend, await send(LinkRequest(op: .status)) == nil {
      guard await open() else {
        problem = "Rei Link did not start."
        return
      }
      _ = await send(LinkRequest(op: .signedIn, server: server), retries: 10)
    }
    status = await send(LinkRequest(op: .update, settings: settings), retries: settings.lend ? 10 : 0)
  }

  /// Opens browser pairing; the status then carries the code.
  func pairBrowser() async {
    status = await send(LinkRequest(op: .pairBrowser))
  }

  func unpairBrowser() async {
    status = await send(LinkRequest(op: .unpairBrowser))
  }

  /// Hands a local MCP server's environment values to Rei Link, which keeps them in the Keychain. Rei.app keeps no copy.
  func setMcpSecrets(_ key: String, _ values: [String: String]) async {
    status = await send(LinkRequest(op: .setMcpSecrets, mcpSecrets: McpSecretsUpdate(key: key, values: values)))
  }

  func stopLending() async {
    status = await send(LinkRequest(op: .stopLending))
  }

  /// Signed in again: Rei Link reads the new credential and retries.
  func signedIn(_ server: String) async {
    guard available else { return }
    status = await send(LinkRequest(op: .signedIn, server: server))
  }

  /// Signed out: Rei Link closes the link, forgets the server and quits.
  func signedOut() async {
    guard available else { return }
    status = await send(LinkRequest(op: .signedOut))
  }

  func openLoginItemsSettings() { SMAppService.openSystemSettingsLoginItems() }

  private func open() async -> Bool {
    let configuration = NSWorkspace.OpenConfiguration()
    configuration.activates = false
    configuration.addsToRecentItems = false
    do {
      _ = try await NSWorkspace.shared.openApplication(at: helperURL, configuration: configuration)
      return true
    } catch {
      problem = "Rei Link could not start: \(error.localizedDescription)"
      return false
    }
  }

  /// One request; retried every 200 ms while Rei Link starts. Nil when it does not answer.
  private func send(_ request: LinkRequest, retries: Int = 0) async -> LinkStatus? {
    guard let team = LinkIdentity.team, let path = LinkSocket.path(),
      let body = try? JSONEncoder().encode(request)
    else { return nil }
    for attempt in 0...retries {
      if attempt > 0 { try? await Task.sleep(for: .milliseconds(200)) }
      let reply = await Task.detached {
        LinkSocket.exchange(body, path: path, peer: LinkIdentity.helperBundleId, team: team)
      }.value
      if let reply, let status = LinkStatus.decode(reply) { return status }
    }
    return nil
  }
}
