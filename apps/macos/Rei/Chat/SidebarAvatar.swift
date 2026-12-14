import AppKit
import SwiftUI

/// The built-in bots an agent can wear (`bot:<id>`). The first is the default; an id this app does not know shows it.
struct AgentBot: Identifiable, Hashable {
  let id, name, symbol: String
  var value: String { "bot:" + id }

  static let all = [
    AgentBot(id: "sprout", name: "Bonsai", symbol: "leaf"),
    AgentBot(id: "round", name: "River Stone", symbol: "drop"),
    AgentBot(id: "antenna", name: "Lantern", symbol: "lamp.table"),
    AgentBot(id: "cat", name: "Lucky Cat", symbol: "cat"),
    AgentBot(id: "ghost", name: "Paper Crane", symbol: "bird"),
    AgentBot(id: "astro", name: "Moon Rabbit", symbol: "moon.stars"),
  ]

  static func of(_ value: String) -> AgentBot {
    let id = value.hasPrefix("bot:") ? String(value.dropFirst(4)) : value
    return all.first { $0.id == id } ?? all[0]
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
      .clipShape(Circle())
      .accessibilityElement()
      .accessibilityLabel(label ?? "")
      .accessibilityHidden(label == nil)
  }

  @ViewBuilder private var content: some View {
    let value = (value ?? "").trimmingCharacters(in: .whitespaces)
    if value.hasPrefix("data:"), let image = Self.picture(value) {
      Image(nsImage: image).resizable().scaledToFill()
    } else if value.isEmpty || value.hasPrefix("bot:") || value.hasPrefix("data:") {
      ZStack {
        Circle().fill(Ink.selected)
        Image(systemName: AgentBot.of(value.hasPrefix("bot:") ? value : "").symbol)
          .font(.system(size: size * 0.48, weight: .medium)).foregroundStyle(Ink.accent)
      }
    } else {
      let text = String(value.prefix(2))
      ZStack {
        Circle().fill(Ink.inset)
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
