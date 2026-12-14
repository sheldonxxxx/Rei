import AppKit

/// Closes a sheet when you click the window behind it, as Esc would, for every sheet in the app (previews, forms,
/// pickers). Popovers already close this way.
@MainActor
enum OutsideClick {
  private static var monitor: Any?

  static func install() {
    guard monitor == nil else { return }
    monitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) { event in
      guard let window = event.window, let sheet = window.attachedSheet, sheet.isVisible else { return event }
      // A sheet that is itself showing a sheet (a confirmation) closes only its own top sheet.
      close(top(of: sheet))
      return nil
    }
  }

  private static func top(of sheet: NSWindow) -> NSWindow {
    var current = sheet
    while let next = current.attachedSheet { current = next }
    return current
  }

  /// Esc, which runs the sheet's Cancel or Done button, or SwiftUI's own dismissal, so its state stays in step.
  private static func close(_ sheet: NSWindow) {
    guard
      let down = NSEvent.keyEvent(
        with: .keyDown, location: .zero, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
        windowNumber: sheet.windowNumber, context: nil, characters: "\u{1b}", charactersIgnoringModifiers: "\u{1b}",
        isARepeat: false, keyCode: 53),
      let up = NSEvent.keyEvent(
        with: .keyUp, location: .zero, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
        windowNumber: sheet.windowNumber, context: nil, characters: "\u{1b}", charactersIgnoringModifiers: "\u{1b}",
        isARepeat: false, keyCode: 53)
    else { return }
    sheet.makeKey()
    sheet.sendEvent(down)
    sheet.sendEvent(up)
  }
}
