import SwiftUI

/// Block Markdown as Rei renders it (docs/rendering.md): headings, lists and task lists, tables, code with copy, quotes,
/// callouts, footnote citations, images and Rei links (page:, space:, file:). Diagram and math fences show their source.
struct Reading: View {
  let text: String
  let model: Workspace
  var tick: ((Int, Bool) -> Void)?
  var anchor: String?
  /// As wide as the text needs instead of the whole column, for a chat bubble.
  var fits = false
  @State private var link: Destination?
  private struct Destination: Identifiable {
    let id: String
    let kind: String
    let version: String?
  }

  var body: some View {
    let blocks = MarkdownBlock.parse(text)
    let notes = ReadingNotes(blocks: blocks)
    VStack(alignment: .leading, spacing: 12) {
      ForEach(blocks) { block in
        ReadingBlock(block: block, notes: notes, model: model, tick: tick)
      }
    }
    .font(.system(size: 16)).textSelection(.enabled).lineSpacing(3)
    .frame(maxWidth: fits ? nil : .infinity, alignment: .leading)
    .environment(\.readingWell, fits ? Ink.card : Ink.inset)
    .environment(
      \.openURL,
      OpenURLAction { url in
        if ["https", "http", "mailto"].contains(url.scheme?.lowercased() ?? "") { return .systemAction }
        let string = url.absoluteString.removingPercentEncoding ?? url.absoluteString
        guard let match = string.wholeMatch(of: /(page|file|space):([a-zA-Z0-9_-]+)(?:[@#](.+))?/) else {
          return .discarded
        }
        let kind = String(match.1)
        let extra = match.3.map(String.init)
        if kind == "file" && (string.contains("#") || (extra != nil && extra?.wholeMatch(of: /[a-zA-Z0-9_-]+/) == nil))
        {
          return .discarded
        }
        link = Destination(id: String(match.2), kind: kind, version: extra)
        return .handled
      }
    )
    .sheet(item: $link) { target in
      switch target.kind {
      case "page": KnowledgeQuickView(id: target.id, model: model, anchor: target.version)
      case "file":
        let version = target.version.map { "/versions/" + $0 } ?? ""
        DocumentPreview(
          item: PreviewItem(path: "files/" + target.id + version + "/content", name: target.id), model: model)
      default: SpaceSheet(id: target.id, model: model)
      }
    }
  }
}

extension EnvironmentValues {
  /// What code and callouts sit on: one step away from the surface around them.
  @Entry fileprivate var readingWell: Color = Ink.inset
}

/// Footnotes as citations: each reference becomes a small chip naming its first source, and opens the note.
struct ReadingNotes {
  struct Note {
    let number: Int
    let text: String
    let label: String
  }
  var notes: [Int: Note] = [:]
  var used = Set<Int>()

  init(blocks: [MarkdownBlock]) {
    guard let foot = blocks.last(where: { $0.kind == "footnotes" }) else { return }
    let parts = foot.text.matches(of: #/(?m)^〔(\d+)〕 /#)
    for (i, part) in parts.enumerated() {
      guard let n = Int(part.1) else { continue }
      let end = i + 1 < parts.count ? parts[i + 1].range.lowerBound : foot.text.endIndex
      let body = String(foot.text[part.range.upperBound..<end]).trimmingCharacters(in: .whitespacesAndNewlines)
      notes[n] = Note(number: n, text: body, label: Self.label(body))
    }
    for block in blocks where block.kind != "footnotes" && block.kind != "code" {
      for match in block.text.matches(of: /〔(\d+)〕/) { if let n = Int(match.1) { used.insert(n) } }
    }
  }

  /// The host of the first web source, or what kind of Rei link it is, and how many more sources follow.
  static func label(_ body: String) -> String {
    var sources: [String] = []
    for match in body.matches(of: /(https?:\/\/[^\s)\]>]+)|\b(page|space|file):[A-Za-z0-9_-]+/) {
      let label: String
      if let web = match.1, let host = URL(string: String(web))?.host() {
        label = host.replacingOccurrences(of: #"^www\."#, with: "", options: .regularExpression)
      } else {
        label = ["page": "Knowledge page", "space": "Space", "file": "File"][String(match.2 ?? "")] ?? "Source"
      }
      if !sources.contains(label) { sources.append(label) }
    }
    guard let first = sources.first else { return "Note" }
    return sources.count > 1 ? "\(first) +\(sources.count - 1)" : first
  }
}

private struct ReadingBlock: View {
  let block: MarkdownBlock
  let notes: ReadingNotes
  let model: Workspace
  let tick: ((Int, Bool) -> Void)?

  var body: some View {
    switch block.kind {
    case "h":
      let level = Int(block.info) ?? 2
      MessageText(text: block.text, notes: notes)
        .font(level == 1 ? .title2.bold() : level == 2 ? .title3.bold() : level == 3 ? .headline : .body.bold())
        .padding(.top, level <= 2 ? 6 : 2)
        .accessibilityAddTraits(.isHeader)
        .id(
          block.text.lowercased().replacingOccurrences(
            of: #"[^\p{L}\p{M}\d_ -]"#, with: "", options: .regularExpression
          ).replacingOccurrences(of: " ", with: "-"))
        .citations(notes, model: model)
    case "hr": Divider().padding(.vertical, 4)
    case "code": CodeBlock(block: block)
    case "table": PipeTable(text: block.text, notes: notes).citations(notes, model: model)
    case "list": ReadingList(block: block, notes: notes, tick: tick).citations(notes, model: model)
    case "callout": Callout(block: block, notes: notes, model: model)
    case "quote":
      HStack(alignment: .top, spacing: 12) {
        RoundedRectangle(cornerRadius: 1.5).fill(Ink.divider).frame(width: 3)
        AnyView(NestedReading(text: block.text, model: model)).foregroundStyle(Ink.support)
      }.fixedSize(horizontal: false, vertical: true)
    case "footnotes":
      let unused = notes.notes.values.filter { !notes.used.contains($0.number) }.sorted { $0.number < $1.number }
      if !unused.isEmpty {
        DisclosureGroup("Notes") {
          VStack(alignment: .leading, spacing: 6) {
            ForEach(unused, id: \.number) { note in MessageText(text: note.text).font(.callout) }
          }.padding(.top, 4)
        }.foregroundStyle(Ink.support)
      }
    default:
      let images = block.text.matches(of: /!\[([^\]]*)\]\(((?:file:|https?:\/\/)[^\s)]+)\)/)
      let rest = block.text.replacing(/!\[[^\]]*\]\((?:file:|https?:\/\/)[^\s)]+\)/, with: "")
      VStack(alignment: .leading, spacing: 8) {
        if !rest.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
          MessageText(text: rest, notes: notes).citations(notes, model: model)
        }
        ForEach(images.indices, id: \.self) { i in
          SurfaceImage(
            item: ["url": .string(String(images[i].2)), "description": .string(String(images[i].1))], model: model)
        }
      }
    }
  }
}

/// A quote or callout body: Markdown again, one level down.
private struct NestedReading: View {
  let text: String
  let model: Workspace
  var body: some View {
    let blocks = MarkdownBlock.parse(text)
    let notes = ReadingNotes(blocks: blocks)
    VStack(alignment: .leading, spacing: 8) {
      ForEach(blocks) { ReadingBlock(block: $0, notes: notes, model: model, tick: nil) }
    }
  }
}

private struct Callout: View {
  let block: MarkdownBlock
  let notes: ReadingNotes
  let model: Workspace
  @State private var expanded = false
  @Environment(\.readingWell) private var well

  var body: some View {
    let fold = block.info.first.map { "+-".contains($0) } ?? false
    let title = fold ? String(block.info.dropFirst()) : block.info
    let symbol =
      switch block.note {
      case "tip": "lightbulb"
      case "important": "exclamationmark.circle"
      case "warning", "caution": "exclamationmark.triangle"
      default: "info.circle"
      }
    let tone = ["warning", "caution", "important"].contains(block.note) ? Ink.attention : Ink.accent
    VStack(alignment: .leading, spacing: 8) {
      if fold {
        DisclosureGroup(isExpanded: $expanded) {
          AnyView(NestedReading(text: block.text, model: model)).padding(.top, 4)
        } label: {
          Label(title, systemImage: symbol).font(.body.weight(.semibold)).foregroundStyle(tone)
        }
      } else {
        Label(title, systemImage: symbol).font(.body.weight(.semibold)).foregroundStyle(tone)
        AnyView(NestedReading(text: block.text, model: model))
      }
    }
    .padding(12).frame(maxWidth: .infinity, alignment: .leading)
    .background(well, in: RoundedRectangle(cornerRadius: 12))
    .overlay(alignment: .leading) {
      UnevenRoundedRectangle(topLeadingRadius: 12, bottomLeadingRadius: 12).fill(tone).frame(width: 3)
    }
    .onAppear { expanded = block.info.hasPrefix("+") }
  }
}

private struct CodeBlock: View {
  let block: MarkdownBlock
  @Environment(\.readingWell) private var well
  var body: some View {
    let language = block.info.split(separator: " ").first.map { String($0).lowercased() } ?? ""
    let diagram = ["mermaid", "plantuml", "dot", "graphviz", "d2"].contains(language)
    let math = ["math", "latex", "tex", "katex"].contains(language)
    VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 6) {
        if diagram {
          Label("Diagram · \(language)", systemImage: "point.3.connected.trianglepath.dotted")
        } else if math {
          Label("Math", systemImage: "function")
        } else {
          Text(language.isEmpty ? "Code" : language)
        }
        Spacer()
        ChatCopyButton(text: block.text, label: diagram ? "Copy diagram source" : "Copy code")
      }
      .font(.caption).foregroundStyle(Ink.support).padding(.horizontal, 12).padding(.vertical, 6)
      Divider()
      if math {
        Text(verbatim: block.text).font(.system(.body, design: .serif).italic())
          .frame(maxWidth: .infinity).padding(14).textSelection(.enabled)
      } else {
        SidewaysScroll {
          Text(verbatim: block.text).font(.system(size: 13, design: .monospaced)).lineSpacing(2).fixedSize()
            .padding(12).textSelection(.enabled)
        }
      }
      if diagram {
        Text("Diagrams show as their source in Rei for Mac.").font(.caption).foregroundStyle(Ink.support)
          .padding([.horizontal, .bottom], 12)
      }
    }
    .background(well, in: RoundedRectangle(cornerRadius: 12))
    .overlay { RoundedRectangle(cornerRadius: 12).strokeBorder(Ink.divider) }
  }
}

private struct ReadingList: View {
  let block: MarkdownBlock
  let notes: ReadingNotes
  let tick: ((Int, Bool) -> Void)?

  private struct Item {
    var depth: Int
    var marker: String
    var task: Bool?
    var text: String
  }

  private var items: [Item] {
    var out: [Item] = []
    for line in block.text.components(separatedBy: "\n") {
      if let m = line.firstMatch(of: /^(\s*)([-*+]|\d+[.)]) +(?:\[([ xX])\] *)?(.*)$/) {
        let indent = m.1.replacingOccurrences(of: "\t", with: "    ").count
        let ordered = m.2.first?.isNumber == true
        out.append(
          Item(
            depth: min(indent / 2, 6), marker: ordered ? String(m.2).replacingOccurrences(of: ")", with: ".") : "•",
            task: m.3.map { $0 != " " }, text: String(m.4)))
      } else if !out.isEmpty, !line.trimmingCharacters(in: .whitespaces).isEmpty {
        out[out.count - 1].text += "\n" + line.trimmingCharacters(in: .whitespaces)
      }
    }
    return out
  }

  var body: some View {
    let all = items
    VStack(alignment: .leading, spacing: 5) {
      ForEach(all.indices, id: \.self) { i in
        let item = all[i]
        HStack(alignment: .firstTextBaseline, spacing: 8) {
          if let done = item.task {
            let number = block.task + all[..<i].filter { $0.task != nil }.count
            Button(done ? "Reopen" : "Complete", systemImage: done ? "checkmark.square.fill" : "square") {
              tick?(number, !done)
            }
            .labelStyle(.iconOnly).buttonStyle(.plain).foregroundStyle(done ? Ink.accent : Ink.support)
            .disabled(tick == nil).help(tick == nil ? (done ? "Done" : "To do") : done ? "Mark as not done" : "Mark as done")
            MessageText(text: item.text, notes: notes).strikethrough(done, color: Ink.support)
              .foregroundStyle(done ? Ink.support : Ink.primary)
          } else {
            Text(item.marker).monospacedDigit().foregroundStyle(Ink.support)
              .frame(minWidth: item.marker == "•" ? 10 : 18, alignment: .trailing)
            MessageText(text: item.text, notes: notes)
          }
        }
        .padding(.leading, CGFloat(item.depth) * 18)
      }
    }
  }
}

private struct PipeTable: View {
  let text: String
  let notes: ReadingNotes
  @Environment(\.readingWell) private var well
  private func cells(_ line: String) -> [String] {
    var row = line.trimmingCharacters(in: .whitespaces)
    if row.hasPrefix("|") { row.removeFirst() }
    if row.hasSuffix("|") { row.removeLast() }
    return row.replacingOccurrences(of: "\\|", with: "\u{0}").components(separatedBy: "|").map {
      $0.replacingOccurrences(of: "\u{0}", with: "|").trimmingCharacters(in: .whitespaces)
    }
  }
  var body: some View {
    let rows = text.components(separatedBy: "\n").map(cells)
    let body = rows.indices.filter { $0 != 1 }
    SidewaysScroll {
      Grid(alignment: .leading, horizontalSpacing: 0, verticalSpacing: 0) {
        ForEach(body, id: \.self) { i in
          GridRow {
            ForEach(rows[0].indices, id: \.self) { j in
              let spec = rows.count > 1 && rows[1].indices.contains(j) ? rows[1][j] : ""
              MessageText(text: rows[i].indices.contains(j) ? rows[i][j] : "", notes: notes)
                .font(.system(size: 15)).fontWeight(i == 0 ? .semibold : .regular)
                .frame(maxWidth: 360, alignment: .leading)
                .padding(.horizontal, 12).padding(.vertical, 7)
                .gridColumnAlignment(spec.hasSuffix(":") ? spec.hasPrefix(":") ? .center : .trailing : .leading)
            }
          }
          .background(i == 0 ? well : Color.clear)
          if i != body.last { Divider().gridCellUnsizedAxes(.horizontal) }
        }
      }
      .overlay { RoundedRectangle(cornerRadius: 10).strokeBorder(Ink.divider) }
      .clipShape(RoundedRectangle(cornerRadius: 10))
      .padding(1)
    }
  }
}

/// Inline Markdown: emphasis, code, links (web and Rei), and citation chips for footnote references.
struct MessageText: View, Equatable {
  let text: String
  var notes: [Int: String] = [:]

  init(text: String, notes: ReadingNotes? = nil) {
    self.text = text
    self.notes = notes?.notes.mapValues(\.label) ?? [:]
  }

  var body: some View { Text(Self.render(text, notes: notes)) }

  static func render(_ text: String, notes: [Int: String] = [:]) -> AttributedString {
    var result =
      (try? AttributedString(markdown: text, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)))
      ?? AttributedString(text)
    for run in result.runs {
      if let url = run.link,
        !["https", "http", "mailto", "file", "page", "space"].contains(url.scheme?.lowercased() ?? "")
      {
        result[run.range].link = nil
      }
      if run.inlinePresentationIntent?.contains(.code) == true {
        result[run.range].swiftUI.backgroundColor = Ink.primary.opacity(0.07)
      }
    }
    while let range = result.range(of: "〔", options: []),
      let close = result[range.upperBound...].range(of: "〕")
    {
      let number = String(result[range.upperBound..<close.lowerBound].characters)
      var chip = AttributedString("\u{2009}" + (notes[Int(number) ?? -1] ?? number) + "\u{2009}")
      chip.swiftUI.font = .system(size: 12, weight: .medium)
      chip.swiftUI.foregroundColor = Ink.support
      chip.swiftUI.backgroundColor = Ink.primary.opacity(0.07)
      chip.link = URL(string: "rei-note:" + number)
      chip.swiftUI.baselineOffset = 1
      result.replaceSubrange(range.lowerBound..<close.upperBound, with: chip)
    }
    return result
  }
}

extension View {
  /// Opens a footnote's note in a popover from its citation chip.
  fileprivate func citations(_ notes: ReadingNotes, model: Workspace) -> some View {
    modifier(CitationHost(notes: notes, model: model))
  }
}

private struct CitationHost: ViewModifier {
  let notes: ReadingNotes
  let model: Workspace
  @State private var open: Int?
  @Environment(\.openURL) private var parent

  func body(content: Content) -> some View {
    if notes.notes.isEmpty {
      content
    } else {
      content
        .environment(
          \.openURL,
          OpenURLAction { url in
            if url.scheme == "rei-note", let n = Int(url.absoluteString.dropFirst("rei-note:".count)) {
              open = n
              return .handled
            }
            parent(url)
            return .handled
          }
        )
        .popover(item: Binding(get: { open.map(NoteID.init) }, set: { open = $0?.id }), arrowEdge: .top) { note in
          AnyView(Reading(text: notes.notes[note.id]?.text ?? "", model: model)).font(.callout)
            .padding(14).frame(width: 340)
        }
    }
  }

  private struct NoteID: Identifiable { let id: Int }
}
