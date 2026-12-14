import AppKit
import Compression
import SwiftUI
import UniformTypeIdentifiers

// Helpers shared by the Capabilities, Triggers and Background Activity screens (workstream G).

/// A detail page inside a Settings pane: a back button, a title with optional badges and actions, then the content
/// in a grouped form.
struct CapabilityDetailPage<Actions: View, Content: View>: View {
  let back: String
  let title: String
  var subtitle: String? = nil
  let onBack: () -> Void
  @ViewBuilder var actions: () -> Actions
  @ViewBuilder var content: () -> Content

  var body: some View {
    VStack(spacing: 0) {
      HStack(spacing: 10) {
        Button(action: onBack) { Label(back, systemImage: "chevron.left") }
          .buttonStyle(.borderless).keyboardShortcut("[", modifiers: .command).help(back)
        Spacer(minLength: 8)
        HStack(spacing: 8) { actions() }
      }
      .padding(.horizontal, 20).padding(.vertical, 10)
      Divider()
      Form {
        Section {
          VStack(alignment: .leading, spacing: 4) {
            Text(title).font(.title2.bold()).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
            if let subtitle, !subtitle.isEmpty {
              Text(subtitle).foregroundStyle(Ink.support).fixedSize(horizontal: false, vertical: true)
            }
          }.listRowBackground(Color.clear).listRowInsets(EdgeInsets(top: 0, leading: 0, bottom: 4, trailing: 0))
        }
        content()
      }
      .formStyle(.grouped).scrollContentBackground(.hidden)
    }
    .background(Ink.canvas)
  }
}

extension CapabilityDetailPage where Actions == EmptyView {
  init(back: String, title: String, subtitle: String? = nil, onBack: @escaping () -> Void,
       @ViewBuilder content: @escaping () -> Content) {
    self.init(back: back, title: title, subtitle: subtitle, onBack: onBack, actions: { EmptyView() }, content: content)
  }
}

/// A row in a list inside a grouped form: title, badges, a description line and a meta line. The row opens an item.
struct CapabilityRow<Badges: View>: View {
  var systemImage: String? = nil
  var tint: Color = Ink.accent
  let title: String
  var detail: String? = nil
  var meta: [String] = []
  var metaTone: Color = Ink.support
  let open: () -> Void
  @ViewBuilder var badges: () -> Badges

  var body: some View {
    Button(action: open) {
      HStack(alignment: .center, spacing: 12) {
        if let systemImage { Image(systemName: systemImage).foregroundStyle(tint).frame(width: 18) }
        VStack(alignment: .leading, spacing: 4) {
          ViewThatFits(in: .horizontal) {
            HStack(spacing: 8) {
              Text(title).font(.body.weight(.medium)).lineLimit(1)
              badges()
            }
            VStack(alignment: .leading, spacing: 4) {
              Text(title).font(.body.weight(.medium)).lineLimit(2)
              HStack(spacing: 6) { badges() }
            }
          }
          if let detail, !detail.isEmpty {
            Text(detail).font(.callout).foregroundStyle(Ink.support).lineLimit(2).multilineTextAlignment(.leading)
          }
          let line = meta.filter { !$0.isEmpty }
          if !line.isEmpty {
            Text(line.joined(separator: " · ")).font(.caption).foregroundStyle(metaTone).lineLimit(2)
              .multilineTextAlignment(.leading)
          }
        }
        Spacer(minLength: 8)
        Image(systemName: "chevron.right").font(.caption).foregroundStyle(Ink.support).accessibilityHidden(true)
      }
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityElement(children: .combine)
    .accessibilityHint("Opens \(title)")
  }
}

extension CapabilityRow where Badges == EmptyView {
  init(systemImage: String? = nil, title: String, detail: String? = nil, meta: [String] = [],
       open: @escaping () -> Void) {
    self.init(systemImage: systemImage, title: title, detail: detail, meta: meta, open: open, badges: { EmptyView() })
  }
}

/// A one-line notice (green tick or error) shown after an action.
struct CapabilityNotice: View {
  let text: String
  var ok = true
  var body: some View {
    if ok {
      Label(text, systemImage: "checkmark.circle").foregroundStyle(Ink.support)
        .fixedSize(horizontal: false, vertical: true)
    } else {
      InlineError(message: text)
    }
  }
}

/// Lets a person choose every agent, or only some of them, as `null` or a list of agent ids.
struct CapabilityAgentPicker: View {
  let agents: [Agent]
  @Binding var selection: [String]?
  var disabled = false

  var body: some View {
    Picker("Who can use it", selection: Binding(
      get: { selection == nil },
      set: { every in selection = every ? nil : (selection ?? agents.map(\.id)) }
    )) {
      Text("Every agent").tag(true)
      Text("Only some agents").tag(false)
    }
    .pickerStyle(.radioGroup).disabled(disabled)
    if let chosen = selection {
      ForEach(agents) { agent in
        Toggle(agent.name, isOn: Binding(
          get: { chosen.contains(agent.id) },
          set: { on in
            var next = chosen.filter { $0 != agent.id }
            if on { next.append(agent.id) }
            selection = next
          }
        )).padding(.leading, 20).disabled(disabled)
      }
    }
  }
}

enum CapabilityText {
  /// Which agents may use something, in a few words. `nil` is every agent.
  static func agents(_ ids: [String]?, _ agents: [Agent]) -> String {
    guard let ids else { return "All agents" }
    let names = agents.filter { ids.contains($0.id) }.map(\.name)
    if names.isEmpty { return "No agents" }
    if agents.count > 1 && names.count == agents.count { return "All agents" }
    return names.formatted(.list(type: .and))
  }

  static func host(_ url: String) -> String { URL(string: url)?.host() ?? url }

  /// "42 s", "3 min", "1 h 5 min".
  static func duration(ms: Double) -> String {
    let s = max(0, Int((ms / 1000).rounded()))
    if s < 60 { return "\(s) s" }
    let m = Int((Double(s) / 60).rounded())
    if m < 60 { return "\(m) min" }
    return m % 60 == 0 ? "\(m / 60) h" : "\(m / 60) h \(m % 60) min"
  }

  /// Today: "08:30"; otherwise "Mon 2 Nov, 08:30", with the year when it is not this one.
  static func nextRun(_ ms: Double) -> String {
    let date = Format.date(ms)
    let calendar = Calendar.current
    let time = date.formatted(.dateTime.hour(.twoDigits(amPM: .abbreviated)).minute(.twoDigits))
    if calendar.isDateInToday(date) { return time }
    var style = Date.FormatStyle().weekday(.abbreviated).day().month(.abbreviated)
    if !calendar.isDate(date, equalTo: .now, toGranularity: .year) { style = style.year() }
    return date.formatted(style) + ", " + time
  }
}

/// File helpers: read a picked file, and save a server download where the person chooses.
enum CapabilityFiles {
  static func read(_ url: URL) throws -> Data {
    let access = url.startAccessingSecurityScopedResource()
    defer { if access { url.stopAccessingSecurityScopedResource() } }
    return try Data(contentsOf: url)
  }

  /// Asks where to save, then downloads. Returns false when the person cancelled.
  @MainActor
  static func export(_ model: Workspace, path: String, name: String, query: [String: String] = [:]) async throws
    -> Bool
  {
    let panel = NSSavePanel()
    panel.nameFieldStringValue = name
    panel.allowedContentTypes = [.zip]
    guard panel.runModal() == .OK, let url = panel.url else { return false }
    try await model.api.download(path, to: url, query: query)
    return true
  }
}

/// Reads the entries of a small .zip (stored or deflated) without unpacking it to disk. Used to show what a plugin
/// contains before it is installed; the server checks the package again.
enum CapabilityZip {
  struct Entry {
    let path: String
    let data: Data
  }

  static func entries(_ zip: Data, limit: Int = 8_000_000) -> [Entry]? {
    let bytes = [UInt8](zip)
    func u16(_ i: Int) -> Int { i + 1 < bytes.count ? Int(bytes[i]) | Int(bytes[i + 1]) << 8 : 0 }
    func u32(_ i: Int) -> Int { i + 3 < bytes.count ? u16(i) | u16(i + 2) << 16 : 0 }
    guard bytes.count >= 22 else { return nil }
    var end = bytes.count - 22
    let floor = max(0, bytes.count - 22 - 65_535)
    while end >= floor, u32(end) != 0x0605_4b50 { end -= 1 }
    guard end >= floor else { return nil }
    let count = u16(end + 10)
    var at = u32(end + 16)
    var out: [Entry] = []
    var total = 0
    for _ in 0..<count {
      guard u32(at) == 0x0201_4b50 else { return nil }
      let method = u16(at + 10)
      let compressed = u32(at + 20)
      let size = u32(at + 24)
      let nameLength = u16(at + 28)
      let extra = u16(at + 30)
      let comment = u16(at + 32)
      let local = u32(at + 42)
      guard at + 46 + nameLength <= bytes.count else { return nil }
      let name = String(decoding: bytes[(at + 46)..<(at + 46 + nameLength)], as: UTF8.self)
      at += 46 + nameLength + extra + comment
      if name.hasSuffix("/") { continue }
      total += size
      guard total <= limit, u32(local) == 0x0403_4b50 else { return nil }
      let start = local + 30 + u16(local + 26) + u16(local + 28)
      guard start + compressed <= bytes.count else { return nil }
      let raw = Data(bytes[start..<(start + compressed)])
      switch method {
      case 0: out.append(Entry(path: name, data: raw))
      case 8:
        guard let data = inflate(raw, size: size) else { return nil }
        out.append(Entry(path: name, data: data))
      default: return nil
      }
    }
    return out
  }

  private static func inflate(_ data: Data, size: Int) -> Data? {
    if size == 0 { return Data() }
    var output = [UInt8](repeating: 0, count: size)
    let written = data.withUnsafeBytes { source -> Int in
      guard let base = source.bindMemory(to: UInt8.self).baseAddress else { return 0 }
      return compression_decode_buffer(&output, size, base, data.count, nil, COMPRESSION_ZLIB)
    }
    return written == size ? Data(output) : nil
  }

  /// The file at `name`, at the top or inside one folder.
  static func file(_ entries: [Entry], named name: String) -> (entry: Entry, prefix: String)? {
    if let top = entries.first(where: { $0.path == name }) { return (top, "") }
    let nested = entries.filter { $0.path.hasSuffix("/" + name) && $0.path.split(separator: "/").count == 2 }
    guard nested.count == 1, let found = nested.first else { return nil }
    return (found, String(found.path.dropLast(name.count)))
  }
}

extension Value {
  /// Decodes a list field, skipping items that don't match (a newer server may add shapes).
  func items<T: Decodable>(_ key: String, as type: T.Type) -> [T] {
    self[key].list.compactMap { try? $0.decoded(T.self) }
  }
}
