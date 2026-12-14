import Foundation
import ServiceManagement

/// Rei.app's side of Rei Link (ADR 0033): registers the login item when lending starts, unregisters it when lending
/// stops or this Mac signs out, and reads and changes its settings over XPC. Rei Link holds the link itself, so it
/// keeps lending after Rei.app quits.
@MainActor @Observable
final class LinkHelper {
  static let shared = LinkHelper()

  /// Rei Link's last answer; nil while it is not running.
  private(set) var status: LinkStatus?
  /// Why lending cannot start or the last change failed.
  private(set) var problem: String?
  /// macOS holds the login item until the owner allows it in System Settings.
  private(set) var needsApproval = false

  private var connection: NSXPCConnection?

  /// The embedded Rei Link, by its bundle identifier.
  private let helperId: String? = Bundle(
    url: Bundle.main.bundleURL.appending(path: "Contents/Library/LoginItems/Rei Link.app"))?.bundleIdentifier

  /// Lending needs a team-signed build: XPC to Rei Link and its access to the sign-in both come from the team.
  var available: Bool { LinkIdentity.team != nil && helperId != nil }

  private var service: SMAppService? { helperId.map { SMAppService.loginItem(identifier: $0) } }

  private var registered: Bool { service?.status == .enabled }

  /// Reads Rei Link's state if it is registered.
  func refresh() async {
    needsApproval = service?.status == .requiresApproval
    guard available, registered else {
      status = nil
      return
    }
    status = await ask { proxy, reply in proxy.status(reply: reply) }
  }

  /// Turns lending on or off, or changes what is lent. Starts Rei Link the first time.
  func update(_ settings: LinkSettings, server: String) async {
    problem = nil
    guard available, let service else {
      problem = "Lending needs a team-signed build of Rei."
      return
    }
    if settings.lend && !registered {
      do {
        try service.register()
      } catch {
        needsApproval = service.status == .requiresApproval
        problem = needsApproval ? nil : "Rei Link could not start: \(error.localizedDescription)"
        if !needsApproval { return }
      }
      if service.status != .enabled { return }
      _ = await ask { proxy, reply in proxy.signedIn(server, reply: reply) }
    }
    guard registered else { return }
    let data = (try? JSONEncoder().encode(settings)) ?? Data()
    status = await ask { proxy, reply in proxy.update(data, reply: reply) }
    if !settings.lend { await unregister() }
  }

  func stopLending() async {
    guard registered else { return }
    status = await ask { proxy, reply in proxy.stopLending(reply: reply) }
    await unregister()
  }

  /// Signed in again: Rei Link reads the new credential and retries.
  func signedIn(_ server: String) async {
    guard available, registered else { return }
    status = await ask { proxy, reply in proxy.signedIn(server, reply: reply) }
  }

  /// Signed out: Rei Link closes the link, and is unregistered.
  func signedOut() async {
    guard available, registered else { return }
    _ = await ask { proxy, reply in proxy.signedOut(reply: reply) }
    await unregister()
  }

  func openLoginItemsSettings() { SMAppService.openSystemSettingsLoginItems() }

  private func unregister() async {
    connection?.invalidate()
    connection = nil
    try? await service?.unregister()
    status = nil
  }

  /// One XPC request, retried while Rei Link starts. Nil when it does not answer.
  private func ask(
    _ request: @escaping (LinkServiceProtocol, @escaping @Sendable (Data) -> Void) -> Void
  ) async -> LinkStatus? {
    for attempt in 0..<10 {
      if attempt > 0 { try? await Task.sleep(for: .milliseconds(200)) }
      guard let proxy = proxy() else { return nil }
      let answer: Data? = await withCheckedContinuation { continuation in
        let once = Once(continuation)
        let remote = proxy.remoteObjectProxyWithErrorHandler { _ in once.resume(nil) } as? LinkServiceProtocol
        guard let remote else { return once.resume(nil) }
        request(remote) { once.resume($0) }
        Task {
          try? await Task.sleep(for: .seconds(5))
          once.resume(nil)
        }
      }
      if let answer, let status = LinkStatus.decode(answer) { return status }
      connection?.invalidate()
      connection = nil
    }
    problem = "Rei Link is not answering."
    return nil
  }

  private func proxy() -> NSXPCConnection? {
    if let connection { return connection }
    guard let helperId, let team = LinkIdentity.team else { return nil }
    let connection = NSXPCConnection(machServiceName: helperId)
    connection.remoteObjectInterface = NSXPCInterface(with: LinkServiceProtocol.self)
    connection.setCodeSigningRequirement(LinkIdentity.requirement(identifier: helperId, team: team))
    connection.invalidationHandler = { [weak self] in Task { @MainActor in self?.connection = nil } }
    connection.resume()
    self.connection = connection
    return connection
  }
}

/// Resumes a continuation once: XPC may call both the reply and the error handler.
private final class Once: @unchecked Sendable {
  private let lock = NSLock()
  private var continuation: CheckedContinuation<Data?, Never>?

  init(_ continuation: CheckedContinuation<Data?, Never>) { self.continuation = continuation }

  func resume(_ value: Data?) {
    lock.lock()
    let continuation = self.continuation
    self.continuation = nil
    lock.unlock()
    continuation?.resume(returning: value)
  }
}
