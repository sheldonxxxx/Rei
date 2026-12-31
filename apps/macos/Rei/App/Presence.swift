import AppKit
import Foundation

/// Pure state machine for macOS foreground + input-idle presence reporting.
/// Matches the web client's semantics: `visible: true` carries integer `idleMs`,
/// returning after 60s idle reports immediately, and losing focus reports `visible: false`.
struct PresenceTracker: Sendable {
  static let heartbeatSeconds: TimeInterval = 25
  static let returnAfterMs = 60_000

  private(set) var isActive: Bool
  private(set) var lastInput: Date

  init(active: Bool = false, now: Date = Date()) {
    self.isActive = active
    self.lastInput = now
  }

  mutating func setActive(_ active: Bool, at now: Date = Date()) -> Value {
    isActive = active
    if active {
      lastInput = now
      return ["visible": .bool(true), "idleMs": .number(0)]
    }
    return ["visible": .bool(false)]
  }

  mutating func recordInput(at now: Date = Date()) -> Value? {
    let wasIdleMs = Self.idleMs(since: lastInput, at: now)
    lastInput = now
    guard isActive, wasIdleMs >= Self.returnAfterMs else { return nil }
    return ["visible": .bool(true), "idleMs": .number(0)]
  }

  func heartbeatPayload(at now: Date = Date()) -> Value? {
    guard isActive else { return nil }
    return ["visible": .bool(true), "idleMs": .number(Double(Self.idleMs(since: lastInput, at: now)))]
  }

  static func idleMs(since: Date, at now: Date) -> Int {
    max(0, Int((now.timeIntervalSince(since) * 1000).rounded()))
  }
}

/// Reports real app-active and input-idle presence for Rei for Mac.
@MainActor
final class PresenceController {
  private let api: API
  private var tracker = PresenceTracker()
  private var hasReported = false
  private var screenAsleep = false
  private var heartbeatTask: Task<Void, Never>?
  private var eventMonitor: Any?
  private var appObservers: [NSObjectProtocol] = []
  private var workspaceObservers: [NSObjectProtocol] = []

  init(api: API) {
    self.api = api
  }

  func start() {
    guard appObservers.isEmpty && workspaceObservers.isEmpty else { return }

    eventMonitor = NSEvent.addLocalMonitorForEvents(
      matching: [.leftMouseDown, .rightMouseDown, .otherMouseDown, .keyDown, .scrollWheel]
    ) { [weak self] event in
      MainActor.assumeIsolated { self?.handleInput() }
      return event
    }

    let appCenter = NotificationCenter.default
    let appNames: [(Notification.Name, Bool)] = [
      (NSApplication.didBecomeActiveNotification, true),
      (NSApplication.didResignActiveNotification, false),
      (NSApplication.didHideNotification, false),
      (NSApplication.willTerminateNotification, false),
    ]
    for (name, becomesActive) in appNames {
      appObservers.append(
        appCenter.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
          MainActor.assumeIsolated {
            guard let self else { return }
            self.sync(active: becomesActive && !self.screenAsleep)
          }
        })
    }

    let wsCenter = NSWorkspace.shared.notificationCenter
    let sleepNames: [Notification.Name] = [
      NSWorkspace.screensDidSleepNotification,
      NSWorkspace.willSleepNotification,
      NSWorkspace.sessionDidResignActiveNotification,
    ]
    for name in sleepNames {
      workspaceObservers.append(
        wsCenter.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
          MainActor.assumeIsolated {
            guard let self else { return }
            self.screenAsleep = true
            self.sync(active: false)
          }
        })
    }
    let wakeNames: [Notification.Name] = [
      NSWorkspace.screensDidWakeNotification,
      NSWorkspace.didWakeNotification,
      NSWorkspace.sessionDidBecomeActiveNotification,
    ]
    for name in wakeNames {
      workspaceObservers.append(
        wsCenter.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
          MainActor.assumeIsolated {
            guard let self else { return }
            self.screenAsleep = false
            self.sync(active: NSApp.isActive)
          }
        })
    }

    sync(active: NSApp.isActive && !screenAsleep)
  }

  func stop(reportHidden: Bool) {
    heartbeatTask?.cancel()
    heartbeatTask = nil
    if let eventMonitor {
      NSEvent.removeMonitor(eventMonitor)
      self.eventMonitor = nil
    }
    for observer in appObservers { NotificationCenter.default.removeObserver(observer) }
    appObservers.removeAll()
    for observer in workspaceObservers { NSWorkspace.shared.notificationCenter.removeObserver(observer) }
    workspaceObservers.removeAll()
    if reportHidden && tracker.isActive {
      let payload = tracker.setActive(false)
      post(payload)
    }
    hasReported = false
  }

  private func sync(active: Bool) {
    if hasReported && active == tracker.isActive {
      if active && heartbeatTask == nil { startHeartbeat() }
      return
    }
    hasReported = true
    let payload = tracker.setActive(active)
    post(payload)
    if active {
      startHeartbeat()
    } else {
      heartbeatTask?.cancel()
      heartbeatTask = nil
    }
  }

  private func handleInput() {
    if let payload = tracker.recordInput() {
      post(payload)
    }
  }

  private func startHeartbeat() {
    heartbeatTask?.cancel()
    heartbeatTask = Task { @MainActor [weak self] in
      while !Task.isCancelled {
        do { try await Task.sleep(for: .seconds(PresenceTracker.heartbeatSeconds)) } catch { return }
        guard let self, let payload = self.tracker.heartbeatPayload() else { return }
        self.post(payload)
      }
    }
  }

  private func post(_ payload: Value) {
    let api = self.api
    Task { _ = try? await api.call("devices/current/presence", method: "POST", body: payload) }
  }
}
