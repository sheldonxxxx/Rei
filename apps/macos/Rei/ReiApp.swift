import SwiftUI

@main
struct ReiApp: App {
  @NSApplicationDelegateAdaptor(Delivery.self) private var delegate
  @State private var app = AppModel.shared

  init() { AppearanceChoice.applySaved() }

  var body: some Scene {
    Window("Rei", id: "main") {
      ContentView()
        .frame(minWidth: 740, minHeight: 510)
        .environment(app)
    }
    .defaultSize(width: 1200, height: 780)
    .commands {
      SidebarCommands()
      NewChatCommand()
      SettingsCommand()
      BuddyCommands()
    }

    Window("Settings", id: "settings") {
      SettingsWindow().environment(app).appearance().windowOpensSmoothly()
    }
    .defaultSize(width: 980, height: 680)
    .windowResizability(.contentMinSize)
  }
}

private struct NewChatCommand: Commands {
  @Environment(\.openWindow) private var openWindow
  var body: some Commands {
    CommandGroup(replacing: .newItem) {
      Button("New Chat") {
        AppModel.shared.openMainWindow = { openWindow(id: "main") }
        AppModel.shared.openSettingsWindow = { openWindow(id: "settings") }
        guard let workspace = AppModel.shared.workspace, !workspace.working else { return }
        AppModel.shared.showMainWindow()
        Task { await workspace.create() }
      }
      .keyboardShortcut("n")
      .disabled(AppModel.shared.workspace == nil || AppModel.shared.workspace?.working == true)
    }
  }
}

private struct SettingsCommand: Commands {
  @Environment(\.openWindow) private var openWindow
  var body: some Commands {
    CommandGroup(replacing: .appSettings) {
      Button("Settings…") {
        AppModel.shared.openSettingsWindow = { openWindow(id: "settings") }
        AppModel.shared.openMainWindow = { openWindow(id: "main") }
        openWindow(id: "settings")
      }.keyboardShortcut(",")
    }
  }
}

private struct BuddyCommands: Commands {
  @Environment(\.openWindow) private var openWindow
  var body: some Commands {
    CommandMenu("Buddy") {
      Button("Summon Buddy") {
        bindWindows()
        BuddyController.shared.summonCard()
      }
      .disabled(AppModel.shared.workspace == nil)
      Button(BuddyController.shared.preferences.enabled ? "Hide Floating Buddy" : "Show Floating Buddy") {
        bindWindows()
        BuddyController.shared.toggleEnabled()
      }
      Button(BuddyController.shared.preferences.snoozed ? "Wake Buddy" : "Snooze Buddy") {
        BuddyController.shared.preferences.snoozed.toggle()
      }
      .disabled(AppModel.shared.workspace == nil)
      Divider()
      Button("Open Main Window") {
        bindWindows()
        AppModel.shared.showMainWindow()
      }
      Button("Buddy Settings…") {
        bindWindows()
        AppModel.shared.openBuddySettings()
      }
    }
  }

  private func bindWindows() {
    AppModel.shared.openMainWindow = { openWindow(id: "main") }
    AppModel.shared.openSettingsWindow = { openWindow(id: "settings") }
  }
}

extension View {
  /// Applies the Appearance choice in General settings ("System", "Light" or "Dark").
  func appearance() -> some View { modifier(AppearanceChoice()) }
}

/// Sets the choice on the whole app, so a window opens already in it instead of drawing once in the system's
/// look and then switching, which flickered.
private struct AppearanceChoice: ViewModifier {
  @AppStorage("appearance") private var appearance = "System"
  func body(content: Content) -> some View {
    content
      .onAppear { Self.apply(appearance) }
      .onChange(of: appearance) { Self.apply(appearance) }
  }

  static func apply(_ choice: String) {
    let name: NSAppearance.Name? = choice == "Light" ? .aqua : choice == "Dark" ? .darkAqua : nil
    NSApplication.shared.appearance = name.flatMap(NSAppearance.init(named:))
  }
}

extension AppearanceChoice {
  /// Before any window opens.
  static func applySaved() { apply(UserDefaults.standard.string(forKey: "appearance") ?? "System") }
}

extension View {
  /// Fades the window in once its first frames are drawn, instead of popping in and then restyling: a new
  /// window's sidebar settled its icon colours a moment after appearing, which flickered.
  func windowOpensSmoothly() -> some View { background(SmoothOpening()) }
}

private struct SmoothOpening: NSViewRepresentable {
  func makeNSView(context: Context) -> Probe { Probe() }
  func updateNSView(_ view: Probe, context: Context) {}

  final class Probe: NSView {
    private var faded = Set<ObjectIdentifier>()

    override func viewWillMove(toWindow window: NSWindow?) {
      super.viewWillMove(toWindow: window)
      // SwiftUI orders a new window front just before its content joins it, in the same turn, so the screen
      // has not shown it yet. Each window fades once; a reopened window that kept its content stays as it is.
      guard let window, faded.insert(ObjectIdentifier(window)).inserted else { return }
      window.animationBehavior = .none
      window.alphaValue = 0
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.12) { [weak window] in
        guard let window else { return }
        NSAnimationContext.runAnimationGroup { context in
          context.duration = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion ? 0 : 0.18
          context.timingFunction = CAMediaTimingFunction(name: .easeOut)
          window.animator().alphaValue = 1
        }
      }
    }
  }
}
