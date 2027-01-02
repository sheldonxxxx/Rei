import Foundation

/// Draft text with inline mentions. Offsets are UTF-16, as the server and Rei web count them, and a mention is one
/// indivisible range: editing inside it removes it whole (web lib/composer.ts).
enum ChatDraftText {
  struct Edit {
    var text: String
    var mentions: [Value]
    /// The caret after the edit, in UTF-16.
    var cursor: Int
  }

  static func replace(_ text: String, _ mentions: [Value], _ start: Int, _ end: Int, _ inserted: String) -> Edit {
    var start = start
    var end = end
    for m in mentions {
      let ms = Int(m["start"].numeric)
      let me = Int(m["end"].numeric)
      if (start > ms && start < me) || (start <= ms && end > ms) { start = min(start, ms) }
      if (end > ms && end < me) || (start < me && end >= me) { end = max(end, me) }
    }
    let ns = text as NSString
    start = max(0, min(start, ns.length))
    end = max(start, min(end, ns.length))
    let insertedLength = (inserted as NSString).length
    let delta = insertedLength - (end - start)
    let next = ns.replacingCharacters(in: NSRange(location: start, length: end - start), with: inserted)
    let kept = mentions.compactMap { m -> Value? in
      let ms = Int(m["start"].numeric)
      let me = Int(m["end"].numeric)
      if me <= start { return m }
      if ms >= end {
        var moved = m
        moved["start"] = .number(Double(ms + delta))
        moved["end"] = .number(Double(me + delta))
        return moved
      }
      return nil
    }
    return Edit(text: next, mentions: kept, cursor: start + insertedLength)
  }

  /// Inserts dictated text cleanly into an existing draft with smart boundary spaces (mirrors web `spliceVoiceText`).
  static func spliceVoice(_ text: String, _ start: Int, _ end: Int, _ spoken: String) -> String {
    let trimmed = spoken.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return "" }
    let ns = text as NSString
    let safeStart = max(0, min(start, ns.length))
    let safeEnd = max(safeStart, min(end, ns.length))
    let before = ns.substring(to: safeStart)
    let after = ns.substring(from: safeEnd)
    let needLead = !before.isEmpty && !(before.last?.isWhitespace ?? false)
    let needTrail = !after.isEmpty && !(after.first?.isWhitespace ?? false)
    return "\(needLead ? " " : "")\(trimmed)\(needTrail ? " " : "")"
  }

  /// Applies whatever changed between `old` and `new` (one typed or pasted span) to the mentions.
  static func changed(_ old: String, _ mentions: [Value], _ new: String) -> Edit {
    let a = Array(old.utf16)
    let b = Array(new.utf16)
    var start = 0
    while start < a.count && start < b.count && a[start] == b[start] { start += 1 }
    var end = a.count
    var nextEnd = b.count
    while end > start && nextEnd > start && a[end - 1] == b[nextEnd - 1] {
      end -= 1
      nextEnd -= 1
    }
    let inserted = String(utf16CodeUnits: Array(b[start..<nextEnd]), count: nextEnd - start)
    return replace(old, mentions, start, end, inserted)
  }

  /// The `@word` the caret is in, if any: where it starts (the `@`) and what follows it.
  static func mentionQuery(_ text: String, cursor: Int) -> (start: Int, query: String)? {
    let ns = text as NSString
    let before = ns.substring(to: max(0, min(cursor, ns.length)))
    guard let match = before.firstMatch(of: /(?:^|\s)@([^@\n]*)$/) else { return nil }
    let query = String(match.1)
    return (cursor - (query as NSString).length - 1, query)
  }

  /// The slash token at the start of the draft that the caret is in (`/compact`, `/skill`).
  static func slashQuery(_ text: String, cursor: Int) -> (start: Int, end: Int, query: String)? {
    let ns = text as NSString
    var lead = 0
    while lead < ns.length, let scalar = UnicodeScalar(ns.character(at: lead)),
      CharacterSet.whitespacesAndNewlines.contains(scalar)
    {
      lead += 1
    }
    guard lead < ns.length, ns.character(at: lead) == 47 else { return nil }  // "/"
    var end = lead
    while end < ns.length, let scalar = UnicodeScalar(ns.character(at: end)),
      !CharacterSet.whitespacesAndNewlines.contains(scalar)
    {
      end += 1
    }
    guard cursor > lead, cursor <= end else { return nil }
    return (lead, end, ns.substring(with: NSRange(location: lead + 1, length: end - lead - 1)))
  }

  /// A complete `/compact [guidance]` draft.
  static func compact(_ text: String) -> (instructions: String?, Void)? {
    guard let match = text.wholeMatch(of: /(?i)\s*\/compact(?:\s+([\s\S]*))?/) else { return nil }
    let guidance = match.1.map { String($0).trimmingCharacters(in: .whitespacesAndNewlines) }
    return (guidance?.isEmpty == false ? guidance : nil, ())
  }

  /// The row to highlight for what was typed: a name that starts with it, then a later word, then anywhere.
  static func best(_ labels: [(label: String, disabled: Bool)], query: String) -> Int {
    let wanted = query.lowercased()
    var best = 0
    var rank = Int.max
    for (i, choice) in labels.enumerated() {
      let name = choice.label.lowercased().replacingOccurrences(of: #"^/"#, with: "", options: .regularExpression)
      let value =
        choice.disabled
        ? Int.max
        : name.hasPrefix(wanted)
          ? 0
          : name.split(whereSeparator: { " /_.:-".contains($0) }).contains { $0.hasPrefix(wanted) }
            ? 1 : name.contains(wanted) ? 2 : 3
      if value < rank {
        best = i
        rank = value
      }
    }
    return best
  }
}
