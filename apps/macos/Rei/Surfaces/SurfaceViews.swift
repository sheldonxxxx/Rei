import Charts
import MapKit
import SwiftUI

// The catalog views a surface draws after its bindings are resolved (web `components/surface/*View.tsx`).

private func surfaceTone(_ light: Int, _ dark: Int) -> Color {
  Color(
    nsColor: NSColor(name: nil) { appearance in
      let hex = appearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua ? dark : light
      return NSColor(
        srgbRed: CGFloat(hex >> 16) / 255, green: CGFloat((hex >> 8) & 255) / 255, blue: CGFloat(hex & 255) / 255,
        alpha: 1)
    })
}

/// The chart palette from Engawa (`--chart-1…8`); more series or slices cycle.
let surfaceChartColors: [Color] = [
  Ink.accent, surfaceTone(0x935d55, 0xce9b91), surfaceTone(0x5b6d83, 0x9eaec1), surfaceTone(0x896277, 0xc5a0b6),
  surfaceTone(0x67724e, 0xa9b187), surfaceTone(0x4b787b, 0x88b4b5), surfaceTone(0x706486, 0xb1a3c3),
  surfaceTone(0x82683c, 0xc3ad84),
]

/// A titled block, like web's `UiFrame`.
private struct SurfaceFrame<Content: View>: View {
  let title: String
  @ViewBuilder var content: () -> Content
  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      if !title.isEmpty { Text(title).font(.headline) }
      content()
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .accessibilityElement(children: .contain)
  }
}

/// Wraps its children onto new lines, like tags or chips.
struct SurfaceFlow: Layout {
  var spacing: CGFloat = 6

  func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
    let width = proposal.width ?? .infinity
    var x: CGFloat = 0, y: CGFloat = 0, line: CGFloat = 0, widest: CGFloat = 0
    for view in subviews {
      let size = view.sizeThatFits(.unspecified)
      if x > 0 && x + size.width > width {
        y += line + spacing
        x = 0
        line = 0
      }
      x += size.width + spacing
      line = max(line, size.height)
      widest = max(widest, x - spacing)
    }
    return CGSize(width: proposal.width ?? widest, height: y + line)
  }

  func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
    var x = bounds.minX, y = bounds.minY, line: CGFloat = 0
    for view in subviews {
      let size = view.sizeThatFits(.unspecified)
      if x > bounds.minX && x + size.width > bounds.maxX {
        y += line + spacing
        x = bounds.minX
        line = 0
      }
      view.place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(size))
      x += size.width + spacing
      line = max(line, size.height)
    }
  }
}

// MARK: - Table

struct SurfaceTable: View {
  let title: String
  let columns: [Value]
  let rows: [Value]
  let caption: String
  let sortable: Bool
  let filterable: Bool
  let pageSize: Int?
  @State private var filter = ""
  @State private var sort: (key: String, ascending: Bool)?
  @State private var page = 0
  @State private var all = false

  private var visible: [Value] {
    let query = filter.trimmingCharacters(in: .whitespaces).lowercased()
    var kept = query.isEmpty ? rows : rows.filter { row in
      columns.contains { row[$0["key"].text].plain.lowercased().contains(query) }
    }
    if let sort {
      kept.sort { a, b in
        let order = Self.compare(a[sort.key], b[sort.key])
        return sort.ascending ? order == .orderedAscending : order == .orderedDescending
      }
    }
    return kept
  }

  private static func compare(_ a: Value, _ b: Value) -> ComparisonResult {
    if a == b { return .orderedSame }
    if a == .null || a == "" { return .orderedDescending }
    if b == .null || b == "" { return .orderedAscending }
    if case .number(let x) = a, case .number(let y) = b { return x < y ? .orderedAscending : .orderedDescending }
    return a.plain.localizedStandardCompare(b.plain)
  }

  private func alignment(_ column: Value) -> Alignment {
    switch column["align"].text {
    case "center": return .center
    case "end": return .trailing
    case "start": return .leading
    default:
      let key = column["key"].text
      let numeric = rows.contains { $0[key] != .null }
        && rows.allSatisfy { if case .number = $0[key] { true } else { $0[key] == .null } }
      return numeric ? .trailing : .leading
    }
  }

  var body: some View {
    let visible = visible
    let pages = pageSize.map { max(1, Int((Double(visible.count) / Double($0)).rounded(.up))) } ?? 1
    let current = min(page, pages - 1)
    let shown: [Value] =
      if let pageSize { Array(visible.dropFirst(current * pageSize).prefix(pageSize)) } else if all { visible } else {
        Array(visible.prefix(10))
      }
    SurfaceFrame(title: title) {
      if filterable {
        HStack {
          SearchField(prompt: "Filter rows", text: $filter).frame(maxWidth: 280)
            .onChange(of: filter) { page = 0 }
          if !filter.isEmpty { Text("\(visible.count) of \(rows.count)").font(.callout).foregroundStyle(Ink.support) }
        }
      }
      SidewaysScroll {
        Grid(alignment: .leading, horizontalSpacing: 18, verticalSpacing: 8) {
          GridRow {
            ForEach(columns, id: \.self) { column in
              let key = column["key"].text
              Group {
                if sortable {
                  Button {
                    sort = sort?.key != key ? (key, true) : sort!.ascending ? (key, false) : nil
                    page = 0
                  } label: {
                    HStack(spacing: 3) {
                      Text(column["label"].text)
                      Image(systemName: sort?.key == key ? (sort!.ascending ? "chevron.up" : "chevron.down") : "chevron.up.chevron.down")
                        .font(.caption2).foregroundStyle(sort?.key == key ? Ink.primary : Ink.support)
                    }
                  }.buttonStyle(.plain)
                    .accessibilityValue(sort?.key == key ? (sort!.ascending ? "Ascending" : "Descending") : "")
                } else {
                  Text(column["label"].text)
                }
              }
              .fontWeight(.semibold).gridColumnAlignment(alignment(column).horizontal)
            }
          }
          Divider().gridCellUnsizedAxes(.horizontal)
          ForEach(shown.indices, id: \.self) { i in
            GridRow {
              ForEach(columns, id: \.self) { column in
                Text(shown[i][column["key"].text].plain).monospacedDigit().textSelection(.enabled)
              }
            }
          }
          if shown.isEmpty {
            GridRow { Text("No rows match.").foregroundStyle(Ink.support).gridCellColumns(max(1, columns.count)) }
          }
        }.padding(.vertical, 4)
      }
      if !caption.isEmpty { Text(caption).font(.callout).foregroundStyle(Ink.support) }
      if pageSize != nil && pages > 1 {
        HStack {
          IconButton("Previous page", systemImage: "chevron.left") { page = current - 1 }.disabled(current == 0)
          Text("Page \(current + 1) of \(pages)").font(.callout).foregroundStyle(Ink.support)
          IconButton("Next page", systemImage: "chevron.right") { page = current + 1 }.disabled(current >= pages - 1)
        }
      } else if pageSize == nil && visible.count > 10 {
        Button(all ? "Show fewer" : "Show all \(visible.count)") { all.toggle() }.buttonStyle(.borderless)
      }
    }
  }
}

// MARK: - Chart

struct SurfaceChart: View {
  let title: String
  let variant: String
  let labels: [String]
  let series: [Value]
  let unit: String
  @State private var hidden = Set<Int>()
  @State private var showData = false

  private struct Point: Identifiable {
    let id: String
    let label: String
    let series: String
    let color: Int
    let value: Double
  }

  private struct Slice: Identifiable {
    var id: String { label }
    let label: String
    let value: Double
  }

  private func format(_ value: Double?) -> String {
    guard let value else { return "no data" }
    let number = Format.number(value)
    if unit.isEmpty { return number }
    return unit.hasPrefix("°") || unit.hasPrefix("%") ? number + unit : number + " " + unit
  }

  private func number(_ value: Value) -> Double? {
    if case .number(let n) = value, n.isFinite { return n }
    return nil
  }

  private var points: [Point] {
    series.indices.filter { !hidden.contains($0) }.flatMap { s in
      let values = series[s]["values"].list
      return labels.indices.compactMap { i -> Point? in
        guard values.indices.contains(i), let y = number(values[i]) else { return nil }
        let name = series[s]["name"].text.isEmpty ? "Series \(s + 1)" : series[s]["name"].text
        return Point(id: "\(s)-\(i)", label: labels[i], series: name, color: s, value: y)
      }
    }
  }

  /// Positive values only; past 12 slices the smallest merge into “Other”.
  private var slices: [Slice] {
    let values = series.first?["values"].list ?? []
    var items = labels.indices.compactMap { i -> Slice? in
      guard values.indices.contains(i), let v = number(values[i]), v > 0 else { return nil }
      return Slice(label: labels[i], value: v)
    }
    if items.count > 12 {
      let keep = Set(items.sorted { $0.value > $1.value }.prefix(11).map(\.label))
      let other = items.filter { !keep.contains($0.label) }.reduce(0) { $0 + $1.value }
      items = items.filter { keep.contains($0.label) } + [Slice(label: "Other", value: other)]
    }
    return items
  }

  var body: some View {
    let names = series.indices.map { series[$0]["name"].text.isEmpty ? "Series \($0 + 1)" : series[$0]["name"].text }
    SurfaceFrame(title: title) {
      Group {
        if variant == "pie" {
          let slices = slices
          let total = slices.reduce(0) { $0 + $1.value }
          Chart(slices) { slice in
            SectorMark(angle: .value("Value", slice.value), angularInset: 1)
              .foregroundStyle(by: .value("Label", slice.label))
              .accessibilityLabel(slice.label)
              .accessibilityValue("\(format(slice.value)), \(Int((slice.value / max(total, 1) * 100).rounded()))%")
          }
          .chartForegroundStyleScale(domain: slices.map(\.label), range: slices.indices.map { surfaceChartColors[$0 % 8] })
        } else {
          Chart(points) { point in
            if variant == "line" {
              LineMark(x: .value("Label", point.label), y: .value("Value", point.value))
                .foregroundStyle(by: .value("Series", point.series))
                .accessibilityValue(format(point.value))
              PointMark(x: .value("Label", point.label), y: .value("Value", point.value))
                .foregroundStyle(by: .value("Series", point.series))
            } else {
              BarMark(x: .value("Label", point.label), y: .value("Value", point.value))
                .foregroundStyle(by: .value("Series", point.series))
                .position(by: .value("Series", point.series))
                .accessibilityValue(format(point.value))
            }
          }
          .chartForegroundStyleScale(domain: names, range: names.indices.map { surfaceChartColors[$0 % 8] })
          .chartLegend(.hidden)
          .chartXScale(domain: labels)
        }
      }
      .frame(height: 230)
      .accessibilityLabel("\(variant) chart\(title.isEmpty ? "" : ": " + title)")
      HStack(spacing: 10) {
        if variant != "pie" && series.count > 1 {
          ForEach(series.indices, id: \.self) { i in
            Button {
              if hidden.contains(i) { hidden.remove(i) } else if series.count - hidden.count > 1 { hidden.insert(i) }
            } label: {
              HStack(spacing: 5) {
                Circle().fill(surfaceChartColors[i % 8]).frame(width: 9, height: 9).opacity(hidden.contains(i) ? 0.3 : 1)
                Text(names[i]).strikethrough(hidden.contains(i))
              }
            }
            .buttonStyle(.plain).font(.callout).help(hidden.contains(i) ? "Show \(names[i])" : "Hide \(names[i])")
          }
        }
        Spacer()
        if !unit.isEmpty { Text(unit).font(.caption).foregroundStyle(Ink.support) }
        Button(showData ? "Hide data" : "Show data") { showData.toggle() }.buttonStyle(.borderless).font(.callout)
      }
      if showData {
        Grid(alignment: .leading, horizontalSpacing: 16, verticalSpacing: 6) {
          GridRow {
            Text("Label").fontWeight(.semibold)
            ForEach(variant == "pie" ? Array(names.prefix(1)) : names, id: \.self) { Text($0).fontWeight(.semibold) }
          }
          ForEach(labels.indices, id: \.self) { i in
            GridRow {
              Text(labels[i])
              ForEach(variant == "pie" ? Array(series.prefix(1)) : series, id: \.self) { s in
                Text(format(s["values"].list.indices.contains(i) ? number(s["values"].list[i]) : nil)).monospacedDigit()
              }
            }
          }
        }.font(.callout).textSelection(.enabled)
      }
    }
  }
}

// MARK: - Map

struct SurfaceMap: View {
  let title: String
  let places: [Value]
  @State private var active: Int?

  var body: some View {
    let valid = places.indices.filter {
      if case .number = places[$0]["lat"], case .number = places[$0]["lon"] { return true }
      return false
    }
    SurfaceFrame(title: title) {
      Map {
        ForEach(valid, id: \.self) { i in
          let place = places[i]
          Annotation(place["name"].text, coordinate: .init(latitude: place["lat"].numeric, longitude: place["lon"].numeric)) {
            Button("\(i + 1)") { active = active == i ? nil : i }
              .buttonStyle(.plain).font(.caption.bold()).foregroundStyle(.white)
              .frame(width: 24, height: 24)
              .background(active == i ? Ink.attention : Ink.accent, in: Circle())
              .accessibilityLabel("Place \(i + 1): \(place["name"].text)")
          }
        }
      }
      .frame(height: 240).clipShape(RoundedRectangle(cornerRadius: 12))
      ForEach(places.indices, id: \.self) { i in
        let place = places[i]
        HStack(alignment: .top, spacing: 10) {
          Text("\(i + 1)").font(.caption.bold()).frame(width: 22, height: 22)
            .background((active == i ? Ink.attention : Ink.accent).opacity(0.18), in: Circle())
          VStack(alignment: .leading, spacing: 2) {
            Text(place["name"].text).fontWeight(.medium)
            if !place["note"].text.isEmpty { Text(place["note"].text).font(.callout).foregroundStyle(Ink.support) }
            if let url = Self.mapsURL(place) {
              Link(destination: url) { Label("Open in Maps", systemImage: "arrow.up.right.square") }.font(.callout)
            }
          }
          Spacer()
        }
        .contentShape(Rectangle()).onTapGesture { active = active == i ? nil : i }
      }
    }
  }

  static func mapsURL(_ place: Value) -> URL? {
    var parts = URLComponents(string: "https://maps.apple.com/")!
    parts.queryItems = [
      .init(name: "ll", value: "\(place["lat"].numeric),\(place["lon"].numeric)"), .init(name: "q", value: place["name"].text),
    ]
    return parts.url
  }
}

// MARK: - Timeline

struct SurfaceTimeline: View {
  let title: String
  let items: [Value]

  private static let icons = [
    "flight": "airplane", "train": "tram", "bus": "bus", "car": "car", "hotel": "bed.double", "meal": "fork.knife",
    "activity": "figure.walk", "meeting": "person.2", "other": "mappin",
  ]

  /// Consecutive items with the same date go under one heading; an item without a date stays with the one before.
  private var groups: [(date: String?, items: [Value])] {
    var out: [(date: String?, items: [Value])] = []
    for item in items {
      let date = item["date"] == .null ? nil : item["date"].text
      if !out.isEmpty && (date == nil || date == out[out.count - 1].date) {
        out[out.count - 1].items.append(item)
      } else {
        out.append((date, [item]))
      }
    }
    return out
  }

  static func heading(_ date: String) -> String {
    let parser = DateFormatter()
    parser.locale = Locale(identifier: "en_US_POSIX")
    parser.dateFormat = "yyyy-MM-dd"
    guard let day = parser.date(from: date) else { return date }
    let sameYear = Calendar.current.component(.year, from: day) == Calendar.current.component(.year, from: Date())
    return day.formatted(sameYear ? .dateTime.weekday(.abbreviated).month(.abbreviated).day()
      : .dateTime.weekday(.abbreviated).month(.abbreviated).day().year())
  }

  var body: some View {
    SurfaceFrame(title: title) {
      ForEach(groups.indices, id: \.self) { g in
        let group = groups[g]
        VStack(alignment: .leading, spacing: 8) {
          if let date = group.date { Text(Self.heading(date)).font(.subheadline.bold()).foregroundStyle(Ink.support) }
          ForEach(group.items.indices, id: \.self) { i in
            let item = group.items[i]
            HStack(alignment: .top, spacing: 10) {
              Image(systemName: Self.icons[item["kind"].text] ?? "mappin").foregroundStyle(Ink.accent).frame(width: 20)
                .accessibilityLabel(item["kind"].text.isEmpty ? "" : item["kind"].text)
              VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 8) {
                  if !item["time"].text.isEmpty { Text(item["time"].text).monospacedDigit().foregroundStyle(Ink.support) }
                  Text(item["title"].text).fontWeight(.medium)
                }
                if !item["detail"].text.isEmpty { Text(item["detail"].text).font(.callout).foregroundStyle(Ink.support) }
                if !item["location"].text.isEmpty {
                  Label(item["location"].text, systemImage: "mappin.and.ellipse").font(.callout).foregroundStyle(Ink.support)
                }
              }
            }.accessibilityElement(children: .combine)
          }
        }
      }
    }
  }
}

// MARK: - Gallery, links and images

struct SurfaceGallery: View {
  let title: String
  let images: [Value]
  let engine: SurfaceEngine
  @State private var open: Int?

  var body: some View {
    SurfaceFrame(title: title) {
      LazyVGrid(columns: [GridItem(.adaptive(minimum: 150), spacing: 10)], alignment: .leading, spacing: 10) {
        ForEach(images.indices, id: \.self) { i in
          VStack(alignment: .leading, spacing: 4) {
            Button { open = i } label: {
              SurfaceImage(item: ["url": images[i]["url"], "description": images[i]["caption"]], model: engine.model, maxHeight: 150)
            }
            .buttonStyle(.plain).help(images[i]["caption"].text.isEmpty ? "Open image" : "Open image: " + images[i]["caption"].text)
            if !images[i]["caption"].text.isEmpty {
              Text(images[i]["caption"].text).font(.caption).foregroundStyle(Ink.support).lineLimit(2)
            }
          }
        }
      }
    }
    .sheet(isPresented: Binding(get: { open != nil }, set: { if !$0 { open = nil } })) {
      if let open, images.indices.contains(open) {
        SurfaceLightbox(images: images, index: Binding(get: { open }, set: { self.open = $0 }), engine: engine)
      }
    }
  }
}

private struct SurfaceLightbox: View {
  let images: [Value]
  @Binding var index: Int
  let engine: SurfaceEngine
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    let image = images[index]
    VStack(spacing: 12) {
      HStack {
        Text("Image \(index + 1) of \(images.count)").font(.headline)
        Spacer()
        Button("Done") { dismiss() }.keyboardShortcut(.cancelAction)
      }
      HStack {
        if images.count > 1 {
          IconButton("Previous image", systemImage: "chevron.left") { index = (index - 1 + images.count) % images.count }
            .keyboardShortcut(.leftArrow, modifiers: [])
        }
        SurfaceImage(item: ["url": image["url"], "description": image["caption"]], model: engine.model, maxHeight: 520)
          .id(index).frame(maxWidth: .infinity)
        if images.count > 1 {
          IconButton("Next image", systemImage: "chevron.right") { index = (index + 1) % images.count }
            .keyboardShortcut(.rightArrow, modifiers: [])
        }
      }
      HStack {
        if !image["caption"].text.isEmpty { Text(image["caption"].text) }
        let link = image["link"].text
        if link.hasPrefix("file:") {
          Button("Open in Library", systemImage: "doc") {
            dismiss()
            engine.open(link)
          }.buttonStyle(.borderless)
        } else if let url = URL(string: link), ["http", "https"].contains(url.scheme?.lowercased() ?? "") {
          Link(destination: url) { Label("Open source", systemImage: "arrow.up.right.square") }
        }
      }.font(.callout)
    }.padding(20).frame(minWidth: 560, idealWidth: 760, minHeight: 420, idealHeight: 620).background(Ink.canvas)
  }
}

struct SurfaceLinks: View {
  let title: String
  let links: [Value]
  let engine: SurfaceEngine

  var body: some View {
    SurfaceFrame(title: title) {
      ForEach(links.indices, id: \.self) { i in
        let link = links[i]
        let address = link["url"].text
        let file = address.hasPrefix("file:")
        let url = URL(string: address).flatMap { ["http", "https"].contains($0.scheme?.lowercased() ?? "") ? $0 : nil }
        HStack(alignment: .top, spacing: 10) {
          if !link["image"].text.isEmpty {
            SurfaceImage(item: ["url": link["image"]], model: engine.model, maxHeight: 56).frame(width: 72)
          }
          VStack(alignment: .leading, spacing: 2) {
            if file {
              Button { engine.open(address) } label: { Label(link.title, systemImage: "doc") }
                .buttonStyle(.link)
            } else if let url {
              Link(destination: url) {
                HStack(spacing: 4) { Text(link.title); Image(systemName: "arrow.up.right").font(.caption) }
              }.help(url.absoluteString)
            } else {
              Text(link.title).fontWeight(.medium)
            }
            let site = link["site"].text.isEmpty
              ? (file ? "Library" : (url?.host()?.replacingOccurrences(of: "www.", with: "") ?? "")) : link["site"].text
            if !site.isEmpty { Text(site).font(.caption).foregroundStyle(Ink.support) }
            if !link["description"].text.isEmpty {
              Text(link["description"].text).font(.callout).foregroundStyle(Ink.support).lineLimit(2)
            }
          }
        }
      }
    }
  }
}

/// An image a surface or message shows: an `https://` address, or a Library thumbnail (`file:<id>[@<version>]`).
/// Other addresses, or ones that fail to load, show a neutral placeholder.
struct SurfaceImage: View {
  let item: Value
  let model: Workspace?
  var maxHeight: CGFloat = 200
  @State private var image: NSImage?
  @State private var failed = false

  var body: some View {
    let source = item["url"].text
    let description = item["description"].text
    VStack(alignment: .leading, spacing: 4) {
      if let image {
        Image(nsImage: image).resizable().scaledToFit().frame(maxHeight: maxHeight)
          .clipShape(RoundedRectangle(cornerRadius: 8)).accessibilityLabel(description)
      } else if !failed, let url = URL(string: source), url.scheme?.lowercased() == "https" {
        AsyncImage(url: url) { phase in
          switch phase {
          case .success(let picture):
            picture.resizable().scaledToFit().frame(maxHeight: maxHeight).clipShape(RoundedRectangle(cornerRadius: 8))
              .accessibilityLabel(description)
          case .failure: placeholder(description)
          default: ProgressView().frame(maxWidth: .infinity, minHeight: min(maxHeight, 80))
          }
        }
      } else if !failed && source.hasPrefix("file:") && model != nil {
        ProgressView().frame(maxWidth: .infinity, minHeight: min(maxHeight, 80))
      } else {
        placeholder(description)
      }
      if !item["caption"].text.isEmpty { Text(item["caption"].text).font(.caption).foregroundStyle(Ink.support) }
    }
    .task(id: source) {
      image = nil
      failed = false
      guard let model, let match = source.wholeMatch(of: /file:([A-Za-z0-9_-]+)(?:@([A-Za-z0-9_-]+))?/) else { return }
      let tmp = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
      defer { try? FileManager.default.removeItem(at: tmp) }
      let version = match.output.2.map { "/versions/" + String($0) } ?? ""
      do {
        try await model.api.download(
          "files/" + String(match.output.1) + version + "/content", to: tmp, query: ["thumbnail": "1"])
        image = NSImage(contentsOf: tmp)
        failed = image == nil
      } catch { failed = !Task.isCancelled }
    }
  }

  init(item: Value, model: Workspace?, maxHeight: CGFloat = 200) {
    self.item = item
    self.model = model
    self.maxHeight = maxHeight
  }

  private func placeholder(_ description: String) -> some View {
    VStack(spacing: 4) {
      Image(systemName: "photo").font(.title2)
      if !description.isEmpty { Text(description).font(.caption).lineLimit(2) }
    }
    .foregroundStyle(Ink.support).frame(maxWidth: .infinity, minHeight: min(maxHeight, 80)).background(Ink.inset, in: RoundedRectangle(cornerRadius: 8))
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(description.isEmpty ? "Image not available" : "Image not available: " + description)
  }
}

// MARK: - Progress, checklist and metric

struct SurfaceProgress: View {
  let variant: String
  let value: Value
  let label: String
  let status: String

  private static let icons = ["done": "checkmark.circle", "failed": "exclamationmark.triangle", "skipped": "minus.circle", "pending": "clock"]

  var body: some View {
    let percent: Double? = if case .number(let n) = value, n.isFinite { min(100, max(0, n)) } else { nil }
    if variant == "status" {
      HStack(spacing: 8) {
        if status == "running" { ProgressView().controlSize(.small) } else if let icon = Self.icons[status] {
          Image(systemName: icon).foregroundStyle(status == "failed" ? Ink.error : Ink.support)
        }
        Text(label)
        if !status.isEmpty { Text(status.displayName).font(.callout).foregroundStyle(Ink.support) }
      }
    } else {
      VStack(alignment: .leading, spacing: 4) {
        HStack {
          Text(label)
          Spacer()
          Text([percent.map { "\(Int($0.rounded()))%" } ?? "", status.displayName].filter { !$0.isEmpty }.joined(separator: " · "))
            .font(.callout).foregroundStyle(Ink.support)
        }
        if let percent {
          ProgressView(value: percent, total: 100).accessibilityLabel(label.isEmpty ? "Progress" : label)
        } else if status == "done" {
          ProgressView(value: 1).accessibilityLabel(label.isEmpty ? "Progress" : label)
        } else {
          ProgressView().progressViewStyle(.linear).accessibilityLabel(label.isEmpty ? "Progress" : label)
        }
      }
    }
  }
}

struct SurfaceChecklist: View {
  let title: String
  let items: [Value]
  var body: some View {
    SurfaceFrame(title: title) {
      ForEach(items.indices, id: \.self) { i in
        let item = items[i]
        let status = item["status"].text.isEmpty ? "pending" : item["status"].text
        HStack(alignment: .top, spacing: 8) {
          Group {
            switch status {
            case "running": ProgressView().controlSize(.small)
            case "done": Image(systemName: "checkmark.circle.fill").foregroundStyle(Ink.accent)
            case "failed": Image(systemName: "exclamationmark.triangle").foregroundStyle(Ink.error)
            case "skipped": Image(systemName: "minus.circle").foregroundStyle(Ink.support)
            default: Image(systemName: "circle").foregroundStyle(Ink.support)
            }
          }.frame(width: 18)
          VStack(alignment: .leading, spacing: 2) {
            Text(item["title"].plain).strikethrough(status == "skipped")
            if !item["detail"].text.isEmpty { Text(item["detail"].text).font(.callout).foregroundStyle(Ink.support) }
          }
        }
        .accessibilityElement(children: .combine).accessibilityValue(status.displayName)
      }
    }
  }
}

struct SurfaceMetric: View {
  let label: String
  let value: String
  let delta: String
  let tone: String
  var body: some View {
    let color: Color =
      switch tone {
      case "positive": Ink.accent
      case "attention": Ink.attention
      case "negative": Ink.error
      default: Ink.support
      }
    VStack(alignment: .leading, spacing: 3) {
      Text(label).font(.callout).foregroundStyle(Ink.support)
      Text(value).font(.title.bold()).monospacedDigit()
      if !delta.isEmpty { Text(delta).font(.callout.weight(.medium)).foregroundStyle(color) }
    }
    .padding(12).frame(maxWidth: .infinity, alignment: .leading).paper(Ink.inset)
    .accessibilityElement(children: .combine)
  }
}

// MARK: - Board

struct SurfaceBoardNode: View {
  let engine: SurfaceEngine
  let c: Value
  let scope: String?
  let index: Int?
  @State private var moving: Int?
  @State private var error: String?
  @State private var target: String?

  var body: some View {
    let columns = engine.data.dynamic(c["columns"], scope: scope, index: index).list
    let items = engine.data.dynamic(c["items"], scope: scope, index: index).list
    let itemsPath: String? = if case .string(let p) = c["items"]["@path"] { Value.absolute(p, scope: scope) } else { nil }
    let movable = itemsPath != nil && engine.interactive && engine.host.mutate != nil && columns.count > 1
    SurfaceFrame(title: engine.data.text(c["title"], scope: scope, index: index)) {
      Scroller(.horizontal) {
        HStack(alignment: .top, spacing: 12) {
          ForEach(columns, id: \.self) { column in
            let id = column["id"].plain
            let cards = items.indices.filter { items[$0]["columnId"].plain == id }
            VStack(alignment: .leading, spacing: 8) {
              HStack {
                Text(column["title"].text).font(.headline)
                Spacer()
                Text("\(cards.count)").font(.callout).monospacedDigit().foregroundStyle(Ink.support)
              }
              if cards.isEmpty {
                Text("Empty").font(.callout).foregroundStyle(Ink.support).frame(maxWidth: .infinity, minHeight: 40)
              }
              ForEach(cards, id: \.self) { i in
                card(items[i], index: i, column: id, columns: columns, movable: movable, path: itemsPath)
              }
            }
            .padding(10).frame(width: 230, alignment: .topLeading).frame(minHeight: 120, alignment: .top)
            .paper(Ink.inset, edge: target == id ? Ink.accent : Ink.divider)
            .accessibilityElement(children: .contain).accessibilityLabel(column["title"].text)
            .dropDestination(for: String.self) { dropped, _ in
              guard movable, let drag = dropped.first.flatMap({ BoardDrag($0) }),
                let i = drag.index(in: items, surface: engine.surface["surfaceId"].text, path: itemsPath),
                items[i]["columnId"].plain != id
              else { return false }
              Task { await move(i, to: id, path: itemsPath) }
              return true
            } isTargeted: { target = $0 ? id : (target == id ? nil : target) }
          }
        }.padding(.bottom, 4)
      }
      InlineError(message: error)
    }
  }

  @ViewBuilder private func card(
    _ item: Value, index i: Int, column: String, columns: [Value], movable: Bool, path: String?
  ) -> some View {
    let view = VStack(alignment: .leading, spacing: 5) {
      HStack(alignment: .firstTextBaseline) {
        Text(item["title"].text).fontWeight(.medium)
        Spacer(minLength: 4)
        if !item["badge"].text.isEmpty { Badge(text: item["badge"].text, tone: .accent) }
      }
      if !item["subtitle"].text.isEmpty { Text(item["subtitle"].text).font(.callout).foregroundStyle(Ink.support) }
      if movable {
        Menu {
          ForEach(columns.filter { $0["id"].plain != column }, id: \.self) { next in
            Button(next["title"].text) { Task { await move(i, to: next["id"].plain, path: path) } }
          }
        } label: {
          if moving == i { ProgressView().controlSize(.small) } else { Text("Move to") }
        }
        .menuStyle(.borderlessButton).controlSize(.small).fixedSize().disabled(moving != nil)
        .accessibilityLabel("Move \(item["title"].text) to column")
      }
    }
    .padding(10).frame(maxWidth: .infinity, alignment: .leading).paper()
    .opacity(moving == i ? 0.6 : 1)
    if movable {
      view.draggable(BoardDrag(surface: engine.surface["surfaceId"].text, path: path ?? "", item: item).text) {
        Text(item["title"].text).padding(8).background(Ink.card, in: RoundedRectangle(cornerRadius: 8))
      }
    } else {
      view
    }
  }

  private func move(_ i: Int, to column: String, path: String?) async {
    guard let path, let mutate = engine.host.mutate, moving == nil else { return }
    moving = i
    error = nil
    defer { moving = nil }
    do { try await mutate(["op": "set", "path": .string(path + "/\(i)/columnId"), "value": .string(column)]) } catch {
      self.error = surfaceError(error)
    }
  }
}

// MARK: - Knowledge page embed

struct SurfacePageEmbed: View {
  let pageId: String
  let section: String
  let maxLines: Int
  let engine: SurfaceEngine
  @State private var page: Value?
  @State private var failed = false

  /// The named section (a heading and the lines under it), or the top of the page, at most `maxLines` lines.
  static func extract(_ body: String, section: String, maxLines: Int) -> String {
    let lines = body.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n")
    let target = section.trimmingCharacters(in: .whitespaces).lowercased()
    guard !target.isEmpty else { return lines.prefix(maxLines).joined(separator: "\n") }
    var start: Int?
    var level = 0
    for (i, line) in lines.enumerated() {
      guard line.hasPrefix("#"), let found = MarkdownBlock.heading(line) else { continue }
      if found.text.lowercased().contains(target) {
        start = i
        level = found.level
        break
      }
    }
    guard let start else { return lines.prefix(maxLines).joined(separator: "\n") }
    var out = [lines[start]]
    for line in lines[(start + 1)...] where out.count < maxLines {
      if let m = line.prefixMatch(of: /(#{1,6})\s+/), m.output.1.count <= level { break }
      out.append(line)
    }
    return out.joined(separator: "\n")
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      Button {
        engine.open("page:" + pageId)
      } label: {
        HStack(spacing: 6) {
          Image(systemName: "book")
          Text(page?["page"]["title"].text ?? pageId).fontWeight(.semibold)
          if !section.isEmpty { Text("· " + section).foregroundStyle(Ink.support) }
        }
      }.buttonStyle(.plain).foregroundStyle(Ink.accent).help("Open in Knowledge")
      if let page {
        if let model = engine.model {
          Reading(text: Self.extract(page["body"].text, section: section, maxLines: maxLines), model: model)
        }
      } else if failed {
        Text("Knowledge page unavailable.").font(.callout).foregroundStyle(Ink.support)
      } else if engine.model != nil && !pageId.isEmpty {
        Text("Loading page…").font(.callout).foregroundStyle(Ink.support)
      } else {
        Text("Open in Knowledge to view full page.").font(.callout).foregroundStyle(Ink.support)
      }
    }
    .padding(12).frame(maxWidth: .infinity, alignment: .leading).paper(Ink.inset)
    .task(id: pageId) {
      page = nil
      failed = false
      guard let model = engine.model, !pageId.isEmpty else { return }
      do { page = try await model.api.call("knowledge/pages/" + pageId.segment) } catch { failed = !Task.isCancelled }
    }
  }
}
