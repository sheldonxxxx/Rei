import SwiftUI

enum Ink {
  static let canvas = tone(0xf7f5f1, 0x1c1a19)
  static let inset = tone(0xeeeae5, 0x242120)
  static let card = tone(0xfffefc, 0x302c29)
  static let primary = tone(0x292725, 0xeee9e2)
  static let support = tone(0x716b65, 0xb3aaa1)
  static let selected = tone(0xded7cf, 0x544b45)
  static let accent = tone(0x736052, 0xae9680)
  static let attention = tone(0x927147, 0xc3a57b)
  static let attentionText = tone(0x755633, 0xdabd95)
  static let attentionSoft = tone(0xf6ecdd, 0x3a3027)
  static let divider = tone(0xdcd6ce, 0x49423d)
  /// The edge of something you type in or switch, where a divider would be too faint.
  static let control = tone(0x82776d, 0xa99a8e)
  /// Chat bubbles, as on web: yours is `secondary`, a reply is `muted`.
  static let mine = tone(0xeeeae5, 0x302c29)
  static let reply = tone(0xf2efeb, 0x242120)
  /// Your bubble on a card, whose dark tone `mine` would match.
  static let mineOnCard = tone(0xeeeae5, 0x49423d)
  static let error = tone(0xa93636, 0xed998f)
  /// Series colours for charts and breakdown bars, the same eight as web.
  static let chart = [
    accent, tone(0x935d55, 0xce9b91), tone(0x5b6d83, 0x9eaec1), tone(0x896277, 0xc5a0b6),
    tone(0x67724e, 0xa9b187), tone(0x4b787b, 0x88b4b5), tone(0x706486, 0xb1a3c3), tone(0x82683c, 0xc3ad84),
  ]

  private static func tone(_ light: Int, _ dark: Int) -> Color {
    Color(
      nsColor: NSColor(name: nil) { appearance in
        let hex = appearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua ? dark : light
        return NSColor(
          srgbRed: CGFloat(hex >> 16) / 255, green: CGFloat((hex >> 8) & 255) / 255,
          blue: CGFloat(hex & 255) / 255, alpha: 1)
      })
  }
}

extension View {
  func paper(_ tone: Color = Ink.card, edge: Color = Ink.divider) -> some View {
    background(tone, in: RoundedRectangle(cornerRadius: 16))
      .overlay { RoundedRectangle(cornerRadius: 16).strokeBorder(edge, lineWidth: 1).allowsHitTesting(false) }
  }

  @ViewBuilder func floatingControl() -> some View {
    if #available(macOS 26, *) {
      glassEffect(.regular, in: .rect(cornerRadius: 25))
    } else {
      background(.regularMaterial, in: RoundedRectangle(cornerRadius: 24))
        .overlay { RoundedRectangle(cornerRadius: 24).strokeBorder(Ink.divider).allowsHitTesting(false) }
    }
  }
}

struct Portrait: View {
  var size: CGFloat = 30
  var body: some View {
    Image(nsImage: NSApplication.shared.applicationIconImage)
      .resizable().frame(width: size, height: size)
      .clipShape(RoundedRectangle(cornerRadius: size / 5)).accessibilityHidden(true)
  }
}
