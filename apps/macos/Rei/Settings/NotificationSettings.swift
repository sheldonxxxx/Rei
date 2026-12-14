import SwiftUI
@preconcurrency import UserNotifications

/// Settings → Notifications: alerts and push on this Mac, previews, and what this Mac is notified about.
struct NotificationSettings: View {
  let model: Workspace
  @State private var tab: NotificationTab = .device

  var body: some View {
    GeneralTabbedPage(
      title: "Notifications", tabs: [(.device, "This Mac"), (.categories, "What to notify")], selection: $tab
    ) { tab in
      switch tab {
      case .device: NotificationDevice(model: model)
      case .categories: NotificationCategories(model: model)
      }
    }
    .generalOpensItem($tab) { NotificationTab(rawValue: $0) }
  }
}

enum NotificationTab: String, Hashable {
  case device, categories
}

// MARK: - This Mac

private struct NotificationDevice: View {
  let model: Workspace
  @AppStorage("alerts") private var alerts = false
  @State private var permission: UNAuthorizationStatus?
  @State private var alertError: String?
  @State private var testing = false
  @State private var testResult: String?
  @State private var testFailed = false

  var body: some View {
    Form {
      Section {
        Toggle(isOn: Binding(get: { alerts }, set: { turn($0) })) {
          GeneralLabel(
            "Alerts while Rei is open",
            help: "Replies, approvals and browser requests show as Mac notifications when Rei is in the background.")
        }
        .toggleStyle(.switch)
        if permission == .denied {
          HStack {
            Text("Notifications are blocked for Rei. Allow them in System Settings, then come back.")
              .foregroundStyle(Ink.attention).fixedSize(horizontal: false, vertical: true)
            Spacer()
            Button("Open System Settings") { openSystemSettings() }
          }
        }
        InlineError(message: alertError)
      } header: {
        Text("While Rei is open")
      }

      NotificationPush(model: model)

      Section {
        HStack {
          GeneralLabel("Send a test notification", help: "Rei sends one to every device that gets notifications.")
          Spacer()
          Button(testing ? "Sending…" : "Send Test") { test() }.disabled(testing)
        }
        if let testResult {
          if testFailed {
            InlineError(message: testResult)
          } else {
            Label(testResult, systemImage: "checkmark").foregroundStyle(Ink.support)
          }
        }
      }
    }
    .generalForm()
    .task { await readPermission() }
    .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
      Task { await readPermission() }
    }
  }

  private func readPermission() async {
    permission = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
    if permission == .denied && alerts { alerts = false }
  }

  private func turn(_ on: Bool) {
    alertError = nil
    guard on else {
      alerts = false
      return
    }
    Task {
      do {
        let granted = try await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound])
        alerts = granted
        if !granted { alertError = "Allow alerts for Rei in System Settings." }
      } catch {
        alerts = false
        alertError = error.localizedDescription
      }
      await readPermission()
    }
  }

  private func openSystemSettings() {
    if let url = URL(string: "x-apple.systempreferences:com.apple.Notifications-Settings.extension") {
      NSWorkspace.shared.open(url)
    }
  }

  private func test() {
    testing = true
    testResult = nil
    Task {
      defer { testing = false }
      do {
        _ = try await model.api.call("notifications/test", method: "POST", body: [:])
        testFailed = false
        testResult = "Sent. It arrives on each device that has notifications on."
      } catch {
        testFailed = true
        testResult = model.generalMessage(error)
      }
    }
  }
}

/// Apple push for this Mac, so notifications arrive while Rei is closed. Uses the app delegate's enrollment.
private struct NotificationPush: View {
  let model: Workspace
  @State private var state: String?
  @State private var loaded = false
  @State private var busy = false
  @State private var error: String?

  var body: some View {
    Section {
      LabeledContent {
        if loaded {
          if model.channel != nil {
            Button("Turn Off") { remove() }.disabled(busy)
          } else {
            Button("Turn On") { enroll() }.disabled(busy)
          }
        } else {
          ProgressView().controlSize(.small)
        }
      } label: {
        GeneralLabel("Push notifications", help: status)
      }
      if let message = model.delivery, model.channel == nil || state == nil {
        Text(message).font(.callout).foregroundStyle(Ink.support).textSelection(.enabled)
      }
      InlineError(message: error)
    } header: {
      Text("While Rei is closed")
    } footer: {
      Text(
        "Needs an Apple-signed build of Rei with push enabled, and a server set up for Apple Push Notification service."
      ).font(.callout).foregroundStyle(Ink.support)
    }
    .task { await load() }
    .onChange(of: model.channel) { Task { await load() } }
  }

  private var status: String {
    guard model.channel != nil else { return "Off on this Mac." }
    switch state {
    case "active": return "On. Rei can reach this Mac while the app is closed."
    case "not_configured": return "Registered, but push is not set up on this server yet."
    case "failing": return "Registered, but the last notifications did not get through."
    default: return "Registered."
    }
  }

  private func load() async {
    do {
      let devices = try await model.api.call("devices")["devices"].list
      let channel = devices.first { $0["current"].flag }?["channels"].list.first { $0["kind"] == "apns" }
      model.channel = channel?["id"].text
      state = channel?["state"].text
      error = nil
    } catch { self.error = model.generalMessage(error) }
    loaded = true
  }

  private func enroll() {
    error = nil
    Task {
      do {
        guard try await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) else {
          error = "Allow notifications for Rei in System Settings."
          return
        }
        guard let delivery = Delivery.current else {
          error = "This copy of Rei can’t register for push."
          return
        }
        delivery.workspace = model
        delivery.enroll(model)
      } catch { self.error = error.localizedDescription }
    }
  }

  private func remove() {
    guard let channel = model.channel else { return }
    busy = true
    error = nil
    Task {
      defer { busy = false }
      do {
        _ = try await model.api.call("devices/current/channels/" + channel.segment, method: "DELETE")
        NSApp.unregisterForRemoteNotifications()
        model.channel = nil
        model.delivery = nil
        state = nil
      } catch { self.error = model.generalMessage(error) }
    }
  }
}

// MARK: - What to notify

private struct NotificationCategories: View {
  let model: Workspace
  @State private var preview: Bool?
  @State private var devices: Int?
  @State private var previewError: String?
  @State private var categories: Value?
  @State private var error: String?

  private static let text: [(String, String, String)] = [
    ("approvals", "Approvals", "An agent is waiting for you to approve something"),
    ("takeovers", "Browser help", "An agent needs you in its browser"),
    (
      "replies", "Replies",
      "A chat has a new reply, or a scheduled task that isn’t reported to the home chat has finished"
    ),
    ("trigger_results", "Scheduled task results", "A scheduled task has something to report"),
    ("trigger_problems", "Scheduled task problems", "A scheduled task failed or was paused"),
    ("backups", "Backup problems", "A backup needs attention"),
  ]

  var body: some View {
    Form {
      Section {
        Toggle(isOn: Binding(get: { preview ?? true }, set: { changePreview($0) })) {
          GeneralLabel(
            "Show previews",
            help: "Off, notifications on every device keep the chat title and leave out what was said.")
        }
        .toggleStyle(.switch).disabled(preview == nil)
        if let devices {
          Text(devices == 1 ? "1 device gets notifications." : "\(devices) devices get notifications.")
            .font(.callout).foregroundStyle(Ink.support)
        }
        InlineError(message: previewError)
      } header: {
        Text("Every device")
      }
      Section {
        if let categories {
          ForEach(Self.text, id: \.0) { key, title, help in
            Toggle(isOn: Binding(get: { categories[key] != .bool(false) }, set: { change(key, $0) })) {
              GeneralLabel(title, help: help)
            }
            .toggleStyle(.switch)
          }
        } else if error == nil {
          ProgressView().controlSize(.small)
        }
        InlineError(message: error)
      } header: {
        Text("Notify this Mac about")
      }
    }
    .generalForm()
    .task {
      do {
        let reply = try await model.api.call("notifications")
        preview = reply["preview"].flag
        devices = Int(reply["devices"].numeric)
      } catch { previewError = model.generalMessage(error) }
    }
    .task {
      do {
        categories = try await model.api.call("devices/current/notifications")["categories"]
        model.categories = categories ?? [:]
      } catch { self.error = model.generalMessage(error) }
    }
  }

  private func changePreview(_ next: Bool) {
    previewError = nil
    preview = next
    Task {
      do {
        preview = try await model.api.call(
          "notifications/preview", method: "PUT", body: ["preview": .bool(next)])["preview"].flag
      } catch {
        preview = !next
        previewError = model.generalMessage(error)
      }
    }
  }

  private func change(_ key: String, _ on: Bool) {
    error = nil
    categories?[key] = .bool(on)
    var patch: Value = [:]
    patch[key] = .bool(on)
    Task {
      do {
        let next = try await model.api.call(
          "devices/current/notifications", method: "PUT", body: ["categories": patch])["categories"]
        categories = next
        model.categories = next
      } catch {
        categories?[key] = .bool(!on)
        self.error = model.generalMessage(error)
      }
    }
  }
}
