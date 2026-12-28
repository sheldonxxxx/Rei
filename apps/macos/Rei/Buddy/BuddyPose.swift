import CoreGraphics
import Foundation

/// Semantic animation layer for each shape in `BotArt.shapes`, keeping the generated `BotArt.swift` untouched.
enum BotPart: Equatable, Sendable {
  case base
  case body
  case accent
  case eyes
  case mouth
}

/// Extracted eye geometry on the 64 × 64 `BotArt` canvas.
struct BotEyeSpec: Equatable, Sendable {
  let cx: CGFloat
  let cy: CGFloat
  let rx: CGFloat
  let ry: CGFloat
}

/// Rig metadata pairing each shape index in `BotArt.shapes[id]` with a semantic layer and secondary-motion pivot.
struct BotRigSpec: Sendable {
  let parts: [BotPart]
  let accentPivot: CGPoint
}

enum BuddyPose {
  static let rigs: [String: BotRigSpec] = [
    "sprout": BotRigSpec(
      parts: [.accent, .accent, .accent, .body, .body, .eyes, .eyes, .mouth],
      accentPivot: CGPoint(x: 29, y: 34)
    ),
    "round": BotRigSpec(
      parts: [.base, .body, .body, .eyes, .eyes, .mouth],
      accentPivot: CGPoint(x: 32, y: 44)
    ),
    "antenna": BotRigSpec(
      parts: [.accent, .body, .body, .body, .eyes, .eyes, .mouth],
      accentPivot: CGPoint(x: 32, y: 15)
    ),
    "cat": BotRigSpec(
      parts: [.accent, .body, .body, .body, .body, .eyes, .eyes, .mouth],
      accentPivot: CGPoint(x: 21, y: 42)
    ),
    "ghost": BotRigSpec(
      parts: [.accent, .accent, .body, .body, .body, .eyes],
      accentPivot: CGPoint(x: 33, y: 27)
    ),
    "astro": BotRigSpec(
      parts: [.accent, .body, .body, .eyes, .eyes, .mouth, .body],
      accentPivot: CGPoint(x: 39, y: 22)
    ),
  ]

  static func rig(for id: String) -> BotRigSpec {
    rigs[id] ?? rigs["sprout"]!
  }

  /// Extracts eye ellipses directly from `BotArt.shapes[id]` where `shape.eye == true`.
  static func eyes(for id: String) -> [BotEyeSpec] {
    let shapes = BotArt.shapes[id] ?? BotArt.shapes["sprout"] ?? []
    var result: [BotEyeSpec] = []
    for shape in shapes where shape.eye {
      for op in shape.ops {
        if case .ellipse(let cx, let cy, let rx, let ry) = op {
          result.append(BotEyeSpec(cx: cx, cy: cy, rx: rx, ry: ry))
        }
      }
    }
    return result
  }
}
