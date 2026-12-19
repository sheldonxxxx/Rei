import AppKit
import SwiftUI

/// The built-in bots an agent can wear (`bot:<id>`). The first is the default; an id this app does not know shows it.
struct AgentBot: Identifiable, Hashable {
  let id, name: String
  var value: String { "bot:" + id }

  static let all = [
    AgentBot(id: "sprout", name: "Bonsai"),
    AgentBot(id: "round", name: "River Stone"),
    AgentBot(id: "antenna", name: "Lantern"),
    AgentBot(id: "cat", name: "Lucky Cat"),
    AgentBot(id: "ghost", name: "Paper Crane"),
    AgentBot(id: "astro", name: "Moon Rabbit"),
  ]

  static func of(_ value: String) -> AgentBot {
    let id = value.hasPrefix("bot:") ? String(value.dropFirst(4)) : value
    return all.first { $0.id == id } ?? all[0]
  }
}

/// Web's built-in bot colours (`--bot-*` in `apps/web/src/index.css`) and sRGB mixes (`apps/web/src/styles/app.css`).
private enum BotPalette {
  static let ink = rgb(0x292725)
  static let paper = rgb(0xede5d8)
  static let tints: [String: (CGFloat, CGFloat, CGFloat)] = [
    "sprout": components(0x81846e),
    "round": components(0xab9f91),
    "antenna": components(0xcfb288),
    "cat": components(0xb99a68),
    "ghost": components(0xc3b2a1),
    "astro": components(0xbfb19e),
  ]

  static func components(_ hex: Int) -> (CGFloat, CGFloat, CGFloat) {
    (CGFloat(hex >> 16) / 255, CGFloat((hex >> 8) & 255) / 255, CGFloat(hex & 255) / 255)
  }

  static func rgb(_ hex: Int) -> Color {
    let (r, g, b) = components(hex)
    return Color(.sRGB, red: r, green: g, blue: b, opacity: 1)
  }

  /// Matches CSS `color-mix(in srgb, tint (weight * 100)%, --bot-ink)`.
  static func mix(_ tint: (CGFloat, CGFloat, CGFloat), weight: CGFloat) -> Color {
    let inkRGB = components(0x292725)
    let w = 1 - weight
    return Color(
      .sRGB,
      red: tint.0 * weight + inkRGB.0 * w,
      green: tint.1 * weight + inkRGB.1 * w,
      blue: tint.2 * weight + inkRGB.2 * w,
      opacity: 1)
  }
}

/// Renders one of the six cut-paper bots on a 64 x 64 grid, matching web's `BotAvatar`.
private struct BotAvatarCanvas: View {
  let id: String
  @Environment(\.colorScheme) private var colorScheme

  var body: some View {
    let tint = BotPalette.tints[id] ?? BotPalette.tints["sprout"]!
    let main = Color(.sRGB, red: tint.0, green: tint.1, blue: tint.2, opacity: 1)
    let shade = BotPalette.mix(tint, weight: 0.58)
    let edge = BotPalette.mix(tint, weight: 0.38)
    let fold = BotPalette.mix(tint, weight: 0.55)
    let disc = colorScheme == .dark ? Color(.sRGB, red: 0x30 / 255, green: 0x2c / 255, blue: 0x29 / 255, opacity: 1)
                                    : Color(.sRGB, red: 0xee / 255, green: 0xea / 255, blue: 0xe5 / 255, opacity: 1)
    let shapes = BotArt.shapes[id] ?? BotArt.shapes["sprout"] ?? []
    Canvas { context, size in
      let side = min(size.width, size.height)
      let scale = side / 64
      context.translateBy(x: (size.width - side) / 2, y: (size.height - side) / 2)
      context.scaleBy(x: scale, y: scale)
      context.fill(Path(ellipseIn: CGRect(x: 0, y: 0, width: 64, height: 64)), with: .color(disc))
      for shape in shapes {
        let path = shape.makePath()
        if let fill = shape.fill {
          let color: Color = switch fill {
          case .main: main
          case .shade: shade
          case .paper: BotPalette.paper
          case .eye: BotPalette.ink
          }
          context.fill(path, with: .color(color))
          if shape.edge {
            context.stroke(path, with: .color(edge), style: StrokeStyle(lineWidth: 1.5, lineJoin: .round))
          }
        } else if let line = shape.line {
          let (color, width): (Color, CGFloat) = switch line {
          case .ink: (BotPalette.ink, 1.8)
          case .strong: (BotPalette.ink, 3.0)
          case .light: (BotPalette.paper, 1.8)
          case .fold: (fold, 1.8)
          }
          context.stroke(
            path, with: .color(color), style: StrokeStyle(lineWidth: width, lineCap: .round, lineJoin: .round))
        }
      }
    }
  }
}

/// An agent's look (Agent.avatar): a built-in bot, your own picture, or a short text or emoji badge.
struct AgentAvatar: View {
  let value: String?
  var size: CGFloat = 28
  /// When set, the avatar is an image with this accessible name; otherwise it is hidden from VoiceOver.
  var label: String? = nil

  var body: some View {
    content
      .frame(width: size, height: size)
      .accessibilityElement()
      .accessibilityLabel(label ?? "")
      .accessibilityHidden(label == nil)
  }

  @ViewBuilder private var content: some View {
    let value = (value ?? "").trimmingCharacters(in: .whitespaces)
    if value.hasPrefix("data:"), let image = Self.picture(value) {
      Image(nsImage: image).resizable().scaledToFill().clipShape(Circle())
    } else if value.isEmpty || value.hasPrefix("bot:") || value.hasPrefix("data:") {
      BotAvatarCanvas(id: AgentBot.of(value.hasPrefix("bot:") ? value : "").id)
    } else {
      let text = String(value.prefix(2))
      ZStack {
        Circle().fill(Ink.mine)
        Text(text).font(.system(size: size * (text.count > 1 ? 0.42 : 0.5), weight: .semibold))
          .foregroundStyle(Ink.primary).minimumScaleFactor(0.5).lineLimit(1)
      }
    }
  }

  private static let cache = NSCache<NSString, NSImage>()

  /// Decodes a `data:image/png|jpeg|webp;base64,` avatar. Anything else draws the default bot.
  static func picture(_ value: String) -> NSImage? {
    let key = value as NSString
    if let hit = cache.object(forKey: key) { return hit }
    guard let comma = value.firstIndex(of: ","),
      ["data:image/png;base64", "data:image/jpeg;base64", "data:image/webp;base64"].contains(
        String(value[..<comma])),
      let data = Data(base64Encoded: String(value[value.index(after: comma)...])),
      let image = NSImage(data: data)
    else { return nil }
    cache.setObject(image, forKey: key)
    return image
  }

  /// A picture the user chose, cut to its centre square, scaled to 128 px and encoded small enough for an avatar
  /// (at most 65,536 characters). Nil when the file is not a readable image or will not fit.
  static func encode(_ url: URL) -> String? {
    let access = url.startAccessingSecurityScopedResource()
    defer { if access { url.stopAccessingSecurityScopedResource() } }
    guard let source = NSImage(contentsOf: url),
      let cg = source.cgImage(forProposedRect: nil, context: nil, hints: nil)
    else { return nil }
    let side = min(cg.width, cg.height)
    guard side > 0,
      let square = cg.cropping(
        to: CGRect(x: (cg.width - side) / 2, y: (cg.height - side) / 2, width: side, height: side)),
      let context = CGContext(
        data: nil, width: 128, height: 128, bitsPerComponent: 8, bytesPerRow: 0,
        space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)
    else { return nil }
    context.setFillColor(.white)
    context.fill(CGRect(x: 0, y: 0, width: 128, height: 128))
    context.interpolationQuality = .high
    context.draw(square, in: CGRect(x: 0, y: 0, width: 128, height: 128))
    guard let scaled = context.makeImage() else { return nil }
    let bitmap = NSBitmapImageRep(cgImage: scaled)
    for quality in [0.9, 0.78, 0.66, 0.54, 0.42, 0.3] {
      guard let data = bitmap.representation(using: .jpeg, properties: [.compressionFactor: quality]) else { continue }
      let url = "data:image/jpeg;base64," + data.base64EncodedString()
      if url.count <= 65_536 { return url }
    }
    return nil
  }
}
