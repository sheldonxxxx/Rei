import CoreGraphics
import Foundation
#if canImport(AppKit)
import AppKit
#endif

/// Geometry describing a display in AppKit coordinates (origin at bottom-left of primary screen).
struct ScreenBox: Equatable, Sendable {
  var frame: CGRect
  var visibleFrame: CGRect
  /// The camera strip at the top of a display with a notch. Fullscreen windows start below it.
  var topInset: CGFloat = 0
}

/// An on-screen window candidate converted into AppKit coordinates.
struct WindowCandidate: Equatable, Sendable {
  var ownerPID: Int32
  var layer: Int
  var alpha: CGFloat
  var frame: CGRect
}

enum PerchTarget: Equatable, Sendable {
  case point(CGPoint)
  case hiddenForFullscreen
}

/// Where Buddy's transparent panel goes, and the corner of it that holds the sprite.
struct SpriteLayout: Equatable, Sendable {
  var frame: CGRect
  /// The bubble shows under the sprite.
  var atTop: Bool
  /// The bubble shows to the right of the sprite's left edge.
  var atLeading: Bool
}

/// Pure positioning engine for Buddy's floating sprite and anchored quick-chat card.
enum BuddyPerchEngine {
  static let defaultEdgeInset: CGFloat = 20
  static let titlebarRightInset: CGFloat = 28
  static let trafficLightClearance: CGFloat = 96
  static let minWindowWidth: CGFloat = 260
  static let minWindowHeight: CGFloat = 140
  static let fullscreenCoverage: CGFloat = 0.98

  /// Converts Quartz screen coordinates (origin top-left of primary screen) to AppKit (origin bottom-left).
  static func quartzToAppKit(_ rect: CGRect, primaryHeight: CGFloat) -> CGRect {
    CGRect(
      x: rect.origin.x,
      y: primaryHeight - (rect.origin.y + rect.size.height),
      width: rect.size.width,
      height: rect.size.height
    )
  }

  /// Picks a safe perch on the frontmost standard window's top-right titlebar quiet zone, or falls back to a corner.
  static func activeWindowPerch(
    windows: [WindowCandidate],
    frontmostPID: Int32?,
    selfPID: Int32,
    screens: [ScreenBox],
    spriteSize: CGSize,
    hideInFullscreen: Bool
  ) -> PerchTarget {
    guard !screens.isEmpty else { return .point(.zero) }

    if let pid = frontmostPID, pid != selfPID {
      let matching = windows.first { win in
        win.ownerPID == pid
          && win.layer == 0
          && win.alpha > 0
          && win.frame.width >= minWindowWidth
          && win.frame.height >= minWindowHeight
      }

      if let win = matching {
        let host = screen(containing: win.frame, in: screens) ?? screens[0]
        let covered = fullscreenScreens(
          windows: windows, frontmostPID: frontmostPID, selfPID: selfPID, screens: screens)
        if covered.contains(host) {
          return hideInFullscreen
            ? .hiddenForFullscreen
            : .point(cornerPoint(in: host.visibleFrame, spriteSize: spriteSize))
        }

        // Perch on the top-right titlebar quiet zone, clearing macOS traffic lights on the left.
        let idealX = win.frame.maxX - spriteSize.width - titlebarRightInset
        let minX = win.frame.minX + trafficLightClearance
        let maxX = max(minX, win.frame.maxX - spriteSize.width - 8)
        let perchedX = min(max(idealX, minX), maxX)
        let perchedY = win.frame.maxY - 6

        if perchedY + spriteSize.height <= host.visibleFrame.maxY + 2 {
          let clamped = clampPoint(
            CGPoint(x: perchedX, y: perchedY),
            size: spriteSize,
            to: host.visibleFrame
          )
          return .point(clamped)
        }

        // If the window top edge is flush with the menu bar, tuck just inside the top-right corner.
        let insideY = win.frame.maxY - spriteSize.height - 6
        if insideY >= host.visibleFrame.minY {
          let clamped = clampPoint(
            CGPoint(x: perchedX, y: insideY),
            size: spriteSize,
            to: host.visibleFrame
          )
          return .point(clamped)
        }

        return .point(cornerPoint(in: host.visibleFrame, spriteSize: spriteSize))
      }
    }

    return .point(screenEdgeFallback(screens: screens, spriteSize: spriteSize))
  }

  /// The screens the frontmost app fills with a fullscreen window.
  static func fullscreenScreens(
    windows: [WindowCandidate], frontmostPID: Int32?, selfPID: Int32, screens: [ScreenBox]
  ) -> [ScreenBox] {
    guard let pid = frontmostPID, pid != selfPID else { return [] }
    return screens.filter { box in
      windows.contains { $0.ownerPID == pid && $0.layer == 0 && $0.alpha > 0 && fills($0.frame, box) }
    }
  }

  private static func fills(_ window: CGRect, _ box: ScreenBox) -> Bool {
    let shown = window.intersection(box.frame)
    guard !shown.isNull, shown.width >= box.frame.width * fullscreenCoverage else { return false }
    if shown.height >= box.frame.height * fullscreenCoverage { return true }
    // Below a notch. A window that is only as large as it can be stops lower, at the menu bar.
    return box.topInset > 0 && shown.minY <= box.frame.minY + 2
      && shown.maxY >= box.frame.maxY - box.topInset - 2 && shown.maxY > box.visibleFrame.maxY + 1
  }

  /// A resting spot, unless a fullscreen app fills that screen.
  static func rest(at point: CGPoint, spriteSize: CGSize, screens: [ScreenBox], covered: [ScreenBox]) -> PerchTarget {
    guard !covered.isEmpty, let host = screen(containing: CGRect(origin: point, size: spriteSize), in: screens),
      covered.contains(host)
    else { return .point(point) }
    return .hiddenForFullscreen
  }

  /// Places the sprite's panel so the bubble above it stays on the screen: under the sprite when there is no room
  /// over it, and towards the right when there is none on the left. The sprite itself does not move.
  static func spriteLayout(origin: CGPoint, spriteSize: CGSize, panelSize: CGSize, screens: [ScreenBox]) -> SpriteLayout {
    let sprite = CGRect(x: origin.x - 4, y: origin.y - 4, width: spriteSize.width, height: spriteSize.height)
    let visible = screen(containing: sprite, in: screens)?.visibleFrame ?? .infinite
    let (below, right) = (sprite.maxY + 4 - panelSize.height, sprite.minX - 4)
    let atTop = sprite.minY + panelSize.height > visible.maxY && below >= visible.minY
    let atLeading = sprite.maxX + 4 - panelSize.width < visible.minX && right + panelSize.width <= visible.maxX
    return SpriteLayout(
      frame: CGRect(
        x: atLeading ? right : sprite.maxX + 4 - panelSize.width, y: atTop ? below : sprite.minY,
        width: panelSize.width, height: panelSize.height),
      atTop: atTop, atLeading: atLeading)
  }

  /// Bottom-right fallback inset from the primary visible screen edge.
  static func screenEdgeFallback(screens: [ScreenBox], spriteSize: CGSize) -> CGPoint {
    guard let first = screens.first else { return .zero }
    return cornerPoint(in: first.visibleFrame, spriteSize: spriteSize)
  }

  /// Gentle horizontal stroll along the bottom edge above the Dock.
  static func roamPoint(
    along visibleFrame: CGRect,
    current: CGPoint,
    spriteSize: CGSize,
    phase: CGFloat
  ) -> CGPoint {
    let minX = visibleFrame.minX + defaultEdgeInset
    let maxX = max(minX, visibleFrame.maxX - spriteSize.width - defaultEdgeInset)
    let span = maxX - minX
    let normalized = (sin(phase) + 1) * 0.5
    let x = span > 0 ? minX + span * min(max(normalized, 0), 1) : minX
    let y = visibleFrame.minY + defaultEdgeInset
    return CGPoint(x: x, y: max(visibleFrame.minY, min(y, visibleFrame.maxY - spriteSize.height)))
  }

  /// Anchors the quick-chat card beside the sprite, flipping automatically so it stays inside `visibleFrame`.
  static func cardFrame(
    anchoredTo spriteFrame: CGRect,
    cardSize: CGSize,
    in visibleFrame: CGRect,
    gap: CGFloat = 10
  ) -> CGRect {
    let width = min(cardSize.width, max(120, visibleFrame.width - 16))
    let height = min(cardSize.height, max(120, visibleFrame.height - 16))

    // Prefer aligning card's right edge with sprite's right edge; flip left if near left edge.
    var x = spriteFrame.maxX - width
    if x < visibleFrame.minX + 8 {
      x = spriteFrame.minX
    }
    x = min(max(x, visibleFrame.minX + 8), max(visibleFrame.minX + 8, visibleFrame.maxX - width - 8))

    // Prefer opening below the sprite if it is in the upper half of the screen, otherwise above.
    let spaceAbove = visibleFrame.maxY - (spriteFrame.maxY + gap)
    let spaceBelow = (spriteFrame.minY - gap) - visibleFrame.minY
    let y: CGFloat
    if spaceBelow >= height || (spriteFrame.midY >= visibleFrame.midY && spaceBelow >= spaceAbove) {
      y = spriteFrame.minY - gap - height
    } else if spaceAbove >= height || spaceAbove >= spaceBelow {
      y = spriteFrame.maxY + gap
    } else {
      y = visibleFrame.maxY - height - 8
    }

    let clampedY = min(max(y, visibleFrame.minY + 8), max(visibleFrame.minY + 8, visibleFrame.maxY - height - 8))
    return CGRect(x: x, y: clampedY, width: width, height: height)
  }

  /// Clamps a sprite origin to the nearest visible screen so pinned positions survive display hot-plugs.
  static func clamp(_ origin: CGPoint, size: CGSize, to screens: [ScreenBox]) -> CGPoint {
    guard !screens.isEmpty else { return origin }
    let rect = CGRect(origin: origin, size: size)
    let best = screen(containing: rect, in: screens) ?? nearestScreen(to: origin, in: screens)
    return clampPoint(origin, size: size, to: best.visibleFrame)
  }

  static func cornerPoint(in visibleFrame: CGRect, spriteSize: CGSize) -> CGPoint {
    CGPoint(
      x: max(visibleFrame.minX, visibleFrame.maxX - spriteSize.width - defaultEdgeInset),
      y: min(visibleFrame.maxY - spriteSize.height, visibleFrame.minY + defaultEdgeInset)
    )
  }

  private static func clampPoint(_ origin: CGPoint, size: CGSize, to frame: CGRect) -> CGPoint {
    let minX = frame.minX + 4
    let maxX = max(minX, frame.maxX - size.width - 4)
    let minY = frame.minY + 4
    let maxY = max(minY, frame.maxY - size.height - 4)
    return CGPoint(
      x: min(max(origin.x, minX), maxX),
      y: min(max(origin.y, minY), maxY)
    )
  }

  private static func screen(containing rect: CGRect, in screens: [ScreenBox]) -> ScreenBox? {
    var best: (box: ScreenBox, area: CGFloat)?
    for box in screens {
      let overlap = box.frame.intersection(rect)
      guard !overlap.isNull else { continue }
      let area = overlap.width * overlap.height
      if best == nil || area > best!.area {
        best = (box, area)
      }
    }
    return best?.box
  }

  private static func nearestScreen(to point: CGPoint, in screens: [ScreenBox]) -> ScreenBox {
    screens.min { a, b in
      distanceSquared(point, to: a.visibleFrame) < distanceSquared(point, to: b.visibleFrame)
    } ?? screens[0]
  }

  private static func distanceSquared(_ point: CGPoint, to rect: CGRect) -> CGFloat {
    let cx = min(max(point.x, rect.minX), rect.maxX)
    let cy = min(max(point.y, rect.minY), rect.maxY)
    let dx = point.x - cx
    let dy = point.y - cy
    return dx * dx + dy * dy
  }

  #if canImport(AppKit)
  @MainActor
  static func currentScreens() -> (boxes: [ScreenBox], primaryHeight: CGFloat) {
    let nsScreens = NSScreen.screens
    let primary = nsScreens.first { $0.frame.origin == .zero } ?? nsScreens.first
    let primaryHeight = primary?.frame.height ?? 0
    let boxes = nsScreens.map {
      ScreenBox(frame: $0.frame, visibleFrame: $0.visibleFrame, topInset: $0.safeAreaInsets.top)
    }
    return (boxes, primaryHeight)
  }

  @MainActor
  static func currentWindows(primaryHeight: CGFloat) -> [WindowCandidate] {
    guard
      let info = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
        as? [[String: Any]]
    else { return [] }
    return info.compactMap { entry in
      guard
        let pid = entry[kCGWindowOwnerPID as String] as? Int32,
        let layer = entry[kCGWindowLayer as String] as? Int,
        let boundsDict = entry[kCGWindowBounds as String] as? NSDictionary,
        let quartzRect = CGRect(dictionaryRepresentation: boundsDict)
      else { return nil }
      let alpha = (entry[kCGWindowAlpha as String] as? CGFloat) ?? 1
      let frame = quartzToAppKit(quartzRect, primaryHeight: primaryHeight)
      return WindowCandidate(ownerPID: pid, layer: layer, alpha: alpha, frame: frame)
    }
  }
  #endif
}
