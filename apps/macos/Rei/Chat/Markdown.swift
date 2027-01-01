import Foundation

struct MarkdownEmbed: Equatable {
  let alt: String
  let url: String
  /// Library reference parsed from `file:<id>[@<version>]` (docs/rendering.md); nil for web image URLs.
  let fileID: String?
  let versionID: String?

  var isLibraryFile: Bool { fileID != nil }

  static func parseFileURI(_ raw: String) -> (fileID: String, versionID: String?)? {
    guard let match = raw.wholeMatch(of: /file:([A-Za-z0-9_-]+)(?:@([A-Za-z0-9_-]+))?/) else { return nil }
    return (String(match.1), match.2.map(String.init))
  }
}

enum MarkdownSegment: Equatable {
  case text(String)
  case embed(MarkdownEmbed)
}

struct MarkdownBlock: Identifiable, Equatable {
  let id: Int
  let kind: String
  var text: String
  let info: String
  let task: Int
  /// For a callout: its kind as written (`note`, `tip`, `warning` …), lowercased.
  var note = ""

  /// The marks around a footnote's number in a block's text. Private-use characters, so brackets the writer typed stay
  /// as they are.
  static let noteOpen: Character = "\u{E000}"
  static let noteClose: Character = "\u{E001}"

  /// A `#` heading and its text, without the closing marks. Walks the line once, so a long one stays quick.
  static func heading(_ line: String) -> (level: Int, text: String)? {
    var rest = Substring(line)
    for _ in 0..<3 where rest.first == " " { rest.removeFirst() }
    let level = rest.prefix { $0 == "#" }.count
    guard (1...6).contains(level) else { return nil }
    rest = rest.dropFirst(level)
    guard rest.first?.isWhitespace == true else { return nil }
    rest = Substring(rest.trimmingCharacters(in: .whitespacesAndNewlines))
    guard !rest.isEmpty else { return nil }
    while rest.last == "#" { rest.removeLast() }
    return (level, rest.trimmingCharacters(in: .whitespaces))
  }

  static func parse(_ source: String) -> [Self] {
    let lines = source.components(separatedBy: "\n")
    var blocks: [Self] = []
    var notes: [String: String] = [:]
    var labels: [String] = []
    var index = 0
    var task = 0
    func add(_ kind: String, _ body: String, _ info: String = "", note: String = "") {
      blocks.append(Self(id: blocks.count, kind: kind, text: body, info: info, task: task, note: note))
      if kind == "list" { task += body.matches(of: /(?m)^\s*(?:[-*+]|\d+[.)]) +\[[ xX]\]/).count }
    }
    func indented(_ line: String) -> Bool { line.hasPrefix("    ") || line.hasPrefix("\t") }
    func tableStart(_ at: Int) -> Bool {
      at + 1 < lines.count && lines[at].contains("|") && lines[at + 1].contains("|")
        && lines[at + 1].wholeMatch(of: /[|:\- ]+/) != nil
    }
    while index < lines.count {
      let line = lines[index]
      index += 1
      if line.trimmingCharacters(in: .whitespaces).isEmpty { continue }
      if let fence = line.firstMatch(of: /^ {0,3}(`{3,}|~{3,})\s*(.*)$/) {
        var content: [String] = []
        while index < lines.count {
          let next = lines[index]
          index += 1
          if next.trimmingCharacters(in: .whitespaces).hasPrefix(fence.1) { break }
          content.append(next)
        }
        add("code", content.joined(separator: "\n"), String(fence.2))
      } else if indented(line) {
        var content = [String(line.dropFirst(line.hasPrefix("\t") ? 1 : 4))]
        while index < lines.count, lines[index].isEmpty || indented(lines[index]) {
          content.append(String(lines[index].dropFirst(lines[index].hasPrefix("\t") ? 1 : 4)))
          index += 1
        }
        while content.last == "" { content.removeLast() }
        add("code", content.joined(separator: "\n"))
      } else if let note = line.firstMatch(of: /^\[\^([a-zA-Z0-9_-]+)\]:\s*(.*)$/), notes[String(note.1)] == nil {
        var text = String(note.2)
        while index < lines.count, lines[index].hasPrefix("  ") || lines[index].hasPrefix("\t") || lines[index].isEmpty
        {
          text += "\n" + lines[index].trimmingCharacters(in: .whitespaces)
          index += 1
        }
        notes[String(note.1)] = text
        labels.append(String(note.1))
      } else if let found = Self.heading(line) {
        add("h", found.text, String(found.level))
      } else if line.wholeMatch(of: /\s*(?:-{3,}|\*{3,}|_{3,})\s*/) != nil {
        add("hr", "")
      } else if line.hasPrefix(">") {
        var quote = [String(line.dropFirst()).trimmingCharacters(in: .whitespaces)]
        while index < lines.count, lines[index].hasPrefix(">") {
          quote.append(String(lines[index].dropFirst()).trimmingCharacters(in: .whitespaces))
          index += 1
        }
        if let marker = quote[0].firstMatch(of: /^\[!([a-zA-Z]+)\]([+-]?)\s*(.*)$/) {
          let name = marker.3.isEmpty ? String(marker.1).capitalized : String(marker.3)
          add("callout", quote.dropFirst().joined(separator: "\n"), String(marker.2) + name, note: marker.1.lowercased())
        } else {
          add("quote", quote.joined(separator: "\n"))
        }
      } else if tableStart(index - 1) {
        var rows = [line, lines[index]]
        index += 1
        while index < lines.count, lines[index].contains("|") {
          rows.append(lines[index])
          index += 1
        }
        add("table", rows.joined(separator: "\n"))
      } else if let start = line.firstMatch(of: /^\s*([-*+]|\d+[.)]) +/) {
        let numbered = start.1.first?.isNumber == true
        var items = [line]
        while index < lines.count {
          if lines[index].isEmpty {
            index += 1
            continue
          }
          if let match = lines[index].firstMatch(of: /^(\s*)([-*+]|\d+[.)]) +/),
            !match.1.isEmpty || (match.2.first?.isNumber == true) == numbered
          {
            items.append(lines[index])
          } else if lines[index].hasPrefix("  ") {
            items.append(lines[index])
          } else {
            break
          }
          index += 1
        }
        add("list", items.joined(separator: "\n"))
      } else {
        var content = [line]
        var level = ""
        while index < lines.count, !lines[index].isEmpty {
          let next = lines[index]
          if next.wholeMatch(of: /[ ]{0,3}(=+|-+)\s*/) != nil {
            level = next.contains("=") ? "1" : "2"
            index += 1
            break
          }
          if tableStart(index) { break }
          if next.firstMatch(of: /^ {0,3}(?:>|#{1,6} |`{3,}|~{3,}|[-*+] |\d+[.)] |\[\^.+?\]:|\*{3,}|_{3,})/) != nil {
            break
          }
          content.append(next)
          index += 1
        }
        add(level.isEmpty ? "p" : "h", content.joined(separator: "\n"), level)
      }
    }
    if !labels.isEmpty {
      var order: [String] = []
      for i in blocks.indices where blocks[i].kind != "code" {
        let text = blocks[i].text
        let matches = text.matches(of: /`[^`]*`|\\\[\^[^\]]+\]|\[[^\n]*?\]\([^)]*\)|\[\^([a-zA-Z0-9_-]+)\]/)
        var edits: [(Range<String.Index>, Int)] = []
        for match in matches {
          guard let key = match.1.map(String.init), notes[key] != nil else { continue }
          if !order.contains(key) { order.append(key) }
          edits.append((match.range, (order.firstIndex(of: key) ?? 0) + 1))
        }
        for (range, n) in edits.reversed() { blocks[i].text.replaceSubrange(range, with: "\(noteOpen)\(n)\(noteClose)") }
      }
      order += labels.filter { !order.contains($0) }
      add("footnotes", order.enumerated().map { i, key in "\(noteOpen)\(i+1)\(noteClose) " + (notes[key] ?? "") }.joined(separator: "\n"))
    }
    return blocks
  }

  /// Splits a paragraph block into ordered text and media embed segments (`![alt](file:...)` or `http(s)://`),
  /// skipping inline code spans, backslash escapes and invalid `file:` references (such as fragments).
  static func segments(_ source: String) -> [MarkdownSegment] {
    guard source.contains("![") else {
      let trimmed = source.trimmingCharacters(in: .whitespacesAndNewlines)
      return trimmed.isEmpty ? [] : [.text(source)]
    }
    var out: [MarkdownSegment] = []
    var cursor = source.startIndex
    var textStart = source.startIndex

    func flushText(upTo end: String.Index) {
      let chunk = source[textStart..<end].trimmingCharacters(in: .whitespacesAndNewlines)
      if !chunk.isEmpty { out.append(.text(chunk)) }
    }

    while cursor < source.endIndex {
      let ch = source[cursor]
      if ch == "\\" {
        let next = source.index(after: cursor)
        cursor = next < source.endIndex ? source.index(after: next) : next
        continue
      }
      if ch == "`" {
        var tickEnd = cursor
        while tickEnd < source.endIndex && source[tickEnd] == "`" { tickEnd = source.index(after: tickEnd) }
        let fence = source[cursor..<tickEnd]
        if let close = source[tickEnd...].range(of: fence) {
          cursor = close.upperBound
        } else {
          cursor = tickEnd
        }
        continue
      }
      if ch == "!", let next = source.index(cursor, offsetBy: 1, limitedBy: source.endIndex),
        next < source.endIndex, source[next] == "["
      {
        let altStart = source.index(after: next)
        if let altEnd = source[altStart...].firstIndex(of: "]") {
          let afterBracket = source.index(after: altEnd)
          if afterBracket < source.endIndex, source[afterBracket] == "(" {
            let urlStart = source.index(after: afterBracket)
            if let urlEnd = source[urlStart...].firstIndex(of: ")") {
              let alt = String(source[altStart..<altEnd])
              let rawURL = String(source[urlStart..<urlEnd])
              let validFile = rawURL.hasPrefix("file:") ? MarkdownEmbed.parseFileURI(rawURL) : nil
              let isWeb = rawURL.hasPrefix("https://") || rawURL.hasPrefix("http://")
              if !alt.contains("\n"), !rawURL.contains(where: \.isWhitespace), validFile != nil || isWeb {
                flushText(upTo: cursor)
                out.append(
                  .embed(
                    MarkdownEmbed(
                      alt: alt, url: rawURL, fileID: validFile?.fileID, versionID: validFile?.versionID)))
                cursor = source.index(after: urlEnd)
                textStart = cursor
                continue
              }
            }
          }
        }
      }
      cursor = source.index(after: cursor)
    }
    flushText(upTo: source.endIndex)
    return out
  }
}
