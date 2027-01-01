import Carbon.HIToolbox

/// A sandbox-safe global shortcut using Carbon's `RegisterEventHotKey`. Multiple `HotKey` instances can be active
/// simultaneously within the same process (for example, summon and visibility toggles in Rei.app).
@MainActor
final class HotKey {
  private static var handler: EventHandlerRef?
  private static var actions: [UInt32: @MainActor () -> Void] = [:]
  private static var nextID: UInt32 = 1
  private static let signature = OSType(0x5245_4948) // "REIH"

  private var hotKey: EventHotKeyRef?
  private var registeredID: UInt32?

  @discardableResult
  func register(_ shortcut: LinkShortcut, action: @escaping @MainActor () -> Void) -> Bool {
    register(keyCode: shortcut.keyCode, modifiers: shortcut.modifiers, action: action)
  }

  /// False when the shortcut could not be taken, usually because another app holds it.
  @discardableResult
  func register(keyCode: UInt32, modifiers: UInt32, action: @escaping @MainActor () -> Void) -> Bool {
    unregister()
    Self.installHandlerIfNeeded()
    let id = Self.nextID
    Self.nextID &+= 1
    if Self.nextID == 0 { Self.nextID = 1 }
    Self.actions[id] = action
    let hotKeyID = EventHotKeyID(signature: Self.signature, id: id)
    var ref: EventHotKeyRef?
    let status = RegisterEventHotKey(keyCode, modifiers, hotKeyID, GetApplicationEventTarget(), 0, &ref)
    if status == noErr, let ref {
      hotKey = ref
      registeredID = id
      return true
    }
    Self.actions.removeValue(forKey: id)
    return false
  }

  func unregister() {
    if let hotKey { UnregisterEventHotKey(hotKey) }
    if let registeredID { Self.actions.removeValue(forKey: registeredID) }
    hotKey = nil
    registeredID = nil
  }

  deinit {
    // Callers on MainActor should unregister explicitly; defensive cleanup is avoided off-actor.
  }

  private static func installHandlerIfNeeded() {
    guard handler == nil else { return }
    var pressed = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
    InstallEventHandler(
      GetApplicationEventTarget(),
      { _, event, _ in
        guard let event else { return noErr }
        var hotKeyID = EventHotKeyID()
        let status = GetEventParameter(
          event,
          EventParamName(kEventParamDirectObject),
          EventParamType(typeEventHotKeyID),
          nil,
          MemoryLayout<EventHotKeyID>.size,
          nil,
          &hotKeyID
        )
        guard status == noErr, hotKeyID.signature == HotKey.signature else { return noErr }
        let id = hotKeyID.id
        DispatchQueue.main.async {
          MainActor.assumeIsolated {
            HotKey.actions[id]?()
          }
        }
        return noErr
      },
      1,
      &pressed,
      nil,
      &handler
    )
  }
}
