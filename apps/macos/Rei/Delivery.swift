import SwiftUI
import UserNotifications

/// APNs enrollment is opt-in. The service can accept a channel before delivery is configured.
@MainActor
final class Delivery: NSObject, NSApplicationDelegate {
  static weak var current: Delivery?
  weak var workspace: Workspace?
  private var enrollment: UUID?

  func applicationDidFinishLaunching(_ notification: Notification) {
    Self.current = self
    UNUserNotificationCenter.current().delegate = Alerts.shared
    OutsideClick.install()
    NSApp.servicesProvider = BuddyServicesProvider.shared
    BuddyFiles.clear()
  }

  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
    let hasStandardWindow = sender.windows.contains {
      $0.isVisible && !($0 is BuddySpritePanel) && !($0 is BuddyCardPanel) && $0.level == .normal
    }
    if !hasStandardWindow {
      AppModel.shared.showMainWindow()
    }
    return true
  }

  func applicationWillTerminate(_ notification: Notification) {
    BuddyController.shared.teardown()
  }

  /// When "Quit Rei Link with Rei" is on, close the helper before Rei exits so both quit together.
  func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
    guard LinkHelper.shared.quitsWithRei else { return .terminateNow }
    Task { @MainActor in
      await LinkHelper.shared.quitForApp()
      sender.reply(toApplicationShouldTerminate: true)
    }
    return .terminateLater
  }

  func enroll(_ model: Workspace) {
    enrollment = model.id
    model.delivery = "Registering this device…"
    NSApp.registerForRemoteNotifications()
  }

  func application(_ application: NSApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
    guard let model = workspace, model.id == enrollment else { return }
    let token = deviceToken.map { String(format: "%02x", $0) }.joined()
    Task {
      do {
        let reply = try await model.api.call(
          "devices/current/channels", method: "POST", body: ["kind": "apns", "token": .string(token)])
        let channel = reply["channel"]
        model.delivery =
          channel["state"] == "active"
          ? "Push delivery is active." : "Rei accepted this device. Push delivery is not configured on the server."
        model.channel = channel["id"].text
      } catch { model.delivery = error.localizedDescription }
    }
  }

  func application(_ application: NSApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
    if workspace?.id == enrollment { workspace?.delivery = error.localizedDescription }
  }
}

struct PushPreferences: View {
  let model: Workspace
  var body: some View {
    DisclosureGroup("Push while Rei is closed") {
      VStack(alignment: .leading, spacing: 10) {
        Text(
          "Requires an Apple-signed build with push enabled and a server configured for Apple Push Notification service."
        )
        .foregroundStyle(Ink.support)
        if let message = model.delivery { Text(message).textSelection(.enabled) }
        if let channel = model.channel {
          Button("Remove push channel") {
            Task {
              if await model.perform("devices/current/channels/" + channel, method: "DELETE") != nil {
                NSApp.unregisterForRemoteNotifications()
                model.channel = nil
                model.delivery = nil
              }
            }
          }
        } else {
          Button("Register this Mac") {
            Task {
              do {
                guard try await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound])
                else {
                  model.delivery = "Allow notifications in System Settings."
                  return
                }
                Delivery.current?.enroll(model)
              } catch { model.delivery = error.localizedDescription }
            }
          }
        }
      }.padding(.top, 8)
    }.padding().paper()
      .task {
        if let devices = try? await model.api.call("devices") {
          let device = devices["devices"].list.first { $0["current"].flag }
          let channel = device?["channels"].list.first { $0["kind"] == "apns" }
          model.channel = channel?["id"].text
          if let channel { model.delivery = channel["state"].text.displayName }
        }
      }
  }
}
