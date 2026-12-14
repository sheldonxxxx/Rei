import Carbon.HIToolbox

/// The global shortcut that stops lending (⌃⌥⌘. by default), registered only while lending is on.
@MainActor
final class HotKey {
  private var hotKey: EventHotKeyRef?
  private var handler: EventHandlerRef?
  private static var action: (@MainActor () -> Void)?

  func register(_ shortcut: LinkShortcut, action: @escaping @MainActor () -> Void) {
    unregister()
    Self.action = action
    var pressed = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
    InstallEventHandler(
      GetApplicationEventTarget(),
      { _, _, _ in
        DispatchQueue.main.async { MainActor.assumeIsolated { HotKey.action?() } }
        return noErr
      }, 1, &pressed, nil, &handler)
    // "REIL"
    let id = EventHotKeyID(signature: OSType(0x5245_494C), id: 1)
    RegisterEventHotKey(shortcut.keyCode, shortcut.modifiers, id, GetApplicationEventTarget(), 0, &hotKey)
  }

  func unregister() {
    if let hotKey { UnregisterEventHotKey(hotKey) }
    if let handler { RemoveEventHandler(handler) }
    hotKey = nil
    handler = nil
    Self.action = nil
  }
}
