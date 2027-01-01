import CoreGraphics
import Foundation
import Observation

/// How the floating buddy picks its resting spot on screen.
enum BuddyPerchMode: String, CaseIterable, Identifiable, Codable, Sendable {
  case activeWindow
  case screenEdge
  case pinned

  var id: String { rawValue }

  var title: String {
    switch self {
    case .activeWindow: "Active window"
    case .screenEdge: "Screen edge"
    case .pinned: "Pinned spot"
    }
  }

  var help: String {
    switch self {
    case .activeWindow: "Perches on the top-right titlebar of the active window, falling back to the screen corner."
    case .screenEdge: "Rests along the bottom edge above the Dock and strolls gently when idle."
    case .pinned: "Stays where you drag it, clamped to visible screens."
    }
  }
}

/// How long Buddy stays awake before settling into a calm nap.
enum BuddySleepDelay: Int, CaseIterable, Identifiable, Sendable {
  case fiveMinutes = 300
  case fifteenMinutes = 900
  case never = 0

  var id: Int { rawValue }

  var title: String {
    switch self {
    case .fiveMinutes: "5 minutes"
    case .fifteenMinutes: "15 minutes"
    case .never: "Never"
    }
  }
}

/// A Carbon virtual key code + modifier mask used for global Buddy shortcuts.
struct BuddyShortcut: Codable, Equatable, Hashable, Sendable {
  var keyCode: UInt32
  var modifiers: UInt32

  // Carbon modifier masks (Carbon.HIToolbox).
  static let controlMask: UInt32 = 0x1000
  static let optionMask: UInt32 = 0x0800
  static let shiftMask: UInt32 = 0x0200
  static let commandMask: UInt32 = 0x0100

  /// ⌥Space — summons/dismisses the Buddy quick-chat card.
  static let summon = BuddyShortcut(keyCode: 0x31, modifiers: optionMask)
  /// ⌥⌘B — shows or hides the floating Buddy sprite.
  static let toggleVisibility = BuddyShortcut(keyCode: 0x0B, modifiers: optionMask | commandMask)

  /// No system-wide shortcut: Buddy opens with a click.
  static let off = BuddyShortcut(keyCode: .max, modifiers: 0)
  var isOff: Bool { self == .off }

  static let keyNames: [UInt32: String] = [
    0x31: "Space",
    0x0B: "B",
    0x0F: "R",
    0x60: "F5",
    0x61: "F6",
    0x62: "F7",
    0x64: "F8",
  ]

  static let presets: [BuddyShortcut] = [
    BuddyShortcut(keyCode: 0x31, modifiers: optionMask),
    BuddyShortcut(keyCode: 0x31, modifiers: controlMask),
    BuddyShortcut(keyCode: 0x31, modifiers: optionMask | commandMask),
    BuddyShortcut(keyCode: 0x0F, modifiers: optionMask),
    BuddyShortcut(keyCode: 0x0F, modifiers: controlMask | optionMask),
    BuddyShortcut(keyCode: 0x0F, modifiers: optionMask | commandMask),
    BuddyShortcut(keyCode: 0x60, modifiers: 0),
    BuddyShortcut(keyCode: 0x61, modifiers: 0),
    .off,
  ]

  var label: String {
    if isOff { return "Off" }
    var parts = ""
    if modifiers & Self.controlMask != 0 { parts += "⌃" }
    if modifiers & Self.optionMask != 0 { parts += "⌥" }
    if modifiers & Self.shiftMask != 0 { parts += "⇧" }
    if modifiers & Self.commandMask != 0 { parts += "⌘" }
    return parts + (Self.keyNames[keyCode] ?? "Key \(keyCode)")
  }
}

/// Persisted local preferences for Floating Buddy on this Mac.
@MainActor @Observable
final class BuddyPreferences {
  private enum Keys {
    static let enabled = "buddyEnabled"
    static let perchMode = "buddyPerchMode"
    static let hideInFullscreen = "buddyHideInFullscreen"
    static let sleepSeconds = "buddySleepSeconds"
    static let summonShortcut = "buddySummonShortcut"
    static let pinnedX = "buddyPinnedX"
    static let pinnedY = "buddyPinnedY"
    static let hasPinnedPoint = "buddyHasPinnedPoint"
    static let snoozed = "buddySnoozed"
  }

  private let defaults: UserDefaults

  var enabled: Bool {
    didSet { defaults.set(enabled, forKey: Keys.enabled) }
  }
  var perchMode: BuddyPerchMode {
    didSet { defaults.set(perchMode.rawValue, forKey: Keys.perchMode) }
  }
  var hideInFullscreen: Bool {
    didSet { defaults.set(hideInFullscreen, forKey: Keys.hideInFullscreen) }
  }
  var sleepSeconds: Int {
    didSet { defaults.set(sleepSeconds, forKey: Keys.sleepSeconds) }
  }
  var summonShortcut: BuddyShortcut {
    didSet {
      if let data = try? JSONEncoder().encode(summonShortcut) {
        defaults.set(data, forKey: Keys.summonShortcut)
      }
    }
  }
  var pinnedPoint: CGPoint? {
    didSet {
      if let pinnedPoint {
        defaults.set(true, forKey: Keys.hasPinnedPoint)
        defaults.set(Double(pinnedPoint.x), forKey: Keys.pinnedX)
        defaults.set(Double(pinnedPoint.y), forKey: Keys.pinnedY)
      } else {
        defaults.set(false, forKey: Keys.hasPinnedPoint)
        defaults.removeObject(forKey: Keys.pinnedX)
        defaults.removeObject(forKey: Keys.pinnedY)
      }
    }
  }
  var snoozed: Bool {
    didSet { defaults.set(snoozed, forKey: Keys.snoozed) }
  }

  init(defaults: UserDefaults = .standard) {
    self.defaults = defaults
    if defaults.object(forKey: Keys.enabled) != nil {
      enabled = defaults.bool(forKey: Keys.enabled)
    } else {
      enabled = true
    }
    if let raw = defaults.string(forKey: Keys.perchMode), let mode = BuddyPerchMode(rawValue: raw) {
      perchMode = mode
    } else {
      perchMode = .activeWindow
    }
    if defaults.object(forKey: Keys.hideInFullscreen) != nil {
      hideInFullscreen = defaults.bool(forKey: Keys.hideInFullscreen)
    } else {
      hideInFullscreen = true
    }
    if defaults.object(forKey: Keys.sleepSeconds) != nil {
      sleepSeconds = defaults.integer(forKey: Keys.sleepSeconds)
    } else {
      sleepSeconds = BuddySleepDelay.fiveMinutes.rawValue
    }
    if let data = defaults.data(forKey: Keys.summonShortcut),
      let decoded = try? JSONDecoder().decode(BuddyShortcut.self, from: data)
    {
      summonShortcut = decoded
    } else {
      summonShortcut = .summon
    }
    if defaults.bool(forKey: Keys.hasPinnedPoint) {
      pinnedPoint = CGPoint(x: defaults.double(forKey: Keys.pinnedX), y: defaults.double(forKey: Keys.pinnedY))
    } else {
      pinnedPoint = nil
    }
    snoozed = defaults.bool(forKey: Keys.snoozed)
  }

  func resetPosition() {
    pinnedPoint = nil
    perchMode = .activeWindow
  }
}
