import SwiftUI

/// "Search your history": everything said in every chat, by words and by meaning (GET /api/history/search).
/// Searches as you type once you pause; the shown results keep the query they are for.
@MainActor @Observable
final class HistorySearchModel {
  let model: Workspace
  let limit: Int
  var query = "" { didSet { if query != oldValue { schedule() } } }
  var from: Date? { didSet { if from != oldValue { schedule() } } }
  var to: Date? { didSet { if to != oldValue { schedule() } } }
  /// "" is every agent.
  var agent = "" { didSet { if agent != oldValue { schedule() } } }
  private(set) var busy = false
  private(set) var error: String?
  /// The results and the query they are for; nil while nothing is typed.
  private(set) var result: (query: String, hits: [Value])?
  private var pending: Task<Void, Never>?
  private var latest = 0
  /// The search the results are from.
  private var shown = 0

  init(model: Workspace, query: String = "", limit: Int = 20) {
    self.model = model
    self.limit = limit
    self.query = query
    if !trimmed.isEmpty { schedule(delay: 0) }
  }

  /// The results shown are for another search than what is typed and picked now.
  var stale: Bool { !trimmed.isEmpty && (result?.query != trimmed || shown != latest) }

  /// Searches for what is typed now, at once, and waits for the answer.
  func finish() async {
    runNow()
    await pending?.value
  }

  var trimmed: String { query.trimmingCharacters(in: .whitespacesAndNewlines) }
  var filtered: Bool { from != nil || to != nil || !agent.isEmpty }
  var several: Bool { model.agents.count > 1 }

  /// Searches at once (Return).
  func runNow() { schedule(delay: 0) }

  private func schedule(delay: Int = 350) {
    pending?.cancel()
    latest += 1
    let mine = latest
    let q = trimmed
    guard !q.isEmpty else {
      result = nil
      busy = false
      error = nil
      return
    }
    pending = Task { [weak self] in
      if delay > 0 { try? await Task.sleep(for: .milliseconds(delay)) }
      guard !Task.isCancelled, let self else { return }
      await self.run(q, mine: mine)
    }
  }

  private func run(_ q: String, mine: Int) async {
    busy = true
    error = nil
    var params = ["q": q, "limit": String(limit)]
    let calendar = Calendar.current
    if let from { params["from"] = String(Int64(calendar.startOfDay(for: from).timeIntervalSince1970 * 1000)) }
    if let to, let end = calendar.date(byAdding: DateComponents(day: 1, second: -1), to: calendar.startOfDay(for: to)) {
      params["to"] = String(Int64(end.timeIntervalSince1970 * 1000) + 999)
    }
    if several && !agent.isEmpty { params["agent"] = agent }
    do {
      let response = try await model.api.call("history/search", query: params)
      guard mine == latest else { return }
      result = (q, response["hits"].list)
      shown = mine
    } catch {
      guard mine == latest, !Task.isCancelled else { return }
      if case ClientError.expired = error { model.expired = true }
      self.error = error.localizedDescription
    }
    if mine == latest { busy = false }
  }

  /// Chats whose title matches what is typed, for jumping straight to one (newest first).
  func titleMatches(_ count: Int) -> [Chat] {
    let q = trimmed
    guard !q.isEmpty else { return [] }
    return recent(Int.max).filter { $0.name.localizedCaseInsensitiveContains(q) }.prefix(count).map { $0 }
  }

  /// The newest chats of every agent (Home chats stay with the agents).
  func recent(_ count: Int) -> [Chat] {
    let homes = Set(model.agents.map(\.homeSessionId))
    return model.chats.filter { $0.origin != "home" && !homes.contains($0.id) && $0.hideInList != true }
      .sorted { ($0.updatedAt ?? 0) > ($1.updatedAt ?? 0) }.prefix(count).map { $0 }
  }
}

enum HistoryText {
  /// "You", "Assistant", "Report", "Tool: name".
  static func role(_ hit: Value) -> String {
    switch hit["kind"].text {
    case "user": "You"
    case "assistant": "Assistant"
    case "report": "Report"
    case "tool": hit["toolName"].text.isEmpty ? "Tool result" : "Tool: " + hit["toolName"].text
    default: hit["kind"].text.displayName
    }
  }

  /// "keyword #2 · meaning #1, 0.71": which side found it, and how close in meaning.
  static func why(_ hit: Value) -> String {
    var parts: [String] = []
    if hit["keywordRank"] != .null { parts.append("keyword #" + hit["keywordRank"].text) }
    if hit["vectorRank"] != .null { parts.append("meaning #" + hit["vectorRank"].text) }
    let line = parts.isEmpty ? "matched" : parts.joined(separator: " · ")
    return hit["cosine"] == .null ? line : line + ", " + String(format: "%.2f", hit["cosine"].numeric)
  }

  /// A time today, otherwise the date and time.
  static func when(_ ms: Double) -> String {
    let date = Format.date(ms)
    if Calendar.current.isDateInToday(date) { return date.formatted(date: .omitted, time: .shortened) }
    let sameYear = Calendar.current.component(.year, from: date) == Calendar.current.component(.year, from: .now)
    let day = sameYear ? date.formatted(.dateTime.month(.abbreviated).day()) : date.formatted(.dateTime.month(.abbreviated).day().year())
    return day + ", " + date.formatted(date: .omitted, time: .shortened)
  }

  /// The pieces of the query worth marking: whole words, and for CJK also two-character runs.
  static func terms(_ query: String) -> [String] {
    var out = Set<String>()
    for word in query.split(whereSeparator: \.isWhitespace).map(String.init) {
      let chars = Array(word)
      if word.unicodeScalars.contains(where: isCJK) {
        out.insert(word)
        if chars.count > 1 { for i in 0..<(chars.count - 1) { out.insert(String(chars[i]) + String(chars[i + 1])) } }
      } else if chars.count >= 2 {
        out.insert(word)
      }
    }
    return out.sorted { $0.count > $1.count }
  }

  private static func isCJK(_ scalar: Unicode.Scalar) -> Bool {
    switch scalar.value {
    case 0x2E80...0x9FFF, 0xF900...0xFAFF, 0xAC00...0xD7AF, 0x3040...0x30FF: true
    default: false
    }
  }

  /// The snippet with the searched words marked. Plain text only.
  static func highlighted(_ text: String, query: String) -> AttributedString {
    var out = AttributedString(text)
    let terms = terms(query)
    guard !terms.isEmpty else { return out }
    var marked: [Range<String.Index>] = []
    for term in terms {
      var start = text.startIndex
      while let range = text.range(of: term, options: [.caseInsensitive, .diacriticInsensitive], range: start..<text.endIndex) {
        if !marked.contains(where: { $0.overlaps(range) }) { marked.append(range) }
        start = range.upperBound
      }
    }
    for range in marked {
      guard let lower = AttributedString.Index(range.lowerBound, within: out),
        let upper = AttributedString.Index(range.upperBound, within: out)
      else { continue }
      out[lower..<upper].backgroundColor = Ink.accent.opacity(0.22)
      out[lower..<upper].foregroundColor = Ink.primary
    }
    return out
  }
}

/// The date range and agent a history search is limited to.
struct HistoryFilters: View {
  @Bindable var search: HistorySearchModel

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 16) {
        bound("From", value: $search.from, range: Date.distantPast...(search.to ?? .distantFuture))
        bound("To", value: $search.to, range: (search.from ?? .distantPast)...Date.distantFuture)
        Spacer(minLength: 0)
      }
      if search.several {
        Picker("Search in", selection: $search.agent) {
          Text("All agents").tag("")
          ForEach(search.model.agents) { agent in Text(agent.name).tag(agent.id) }
        }.fixedSize()
      }
    }
  }

  /// An optional day bound: a checkbox turns it on, then a date picker sets it.
  private func bound(_ title: String, value: Binding<Date?>, range: ClosedRange<Date>) -> some View {
    HStack(spacing: 6) {
      Toggle(title, isOn: Binding(get: { value.wrappedValue != nil }, set: { value.wrappedValue = $0 ? Date.now : nil }))
      if let date = value.wrappedValue {
        DatePicker(title, selection: Binding(get: { date }, set: { value.wrappedValue = $0 }), in: range,
                   displayedComponents: .date).labelsHidden()
      }
    }
  }
}

/// One search result: chat title, who said it, when, the snippet with your words marked, and why it matched.
struct HistoryHitRow: View {
  let hit: Value
  let query: String
  /// Shown only when there is more than one agent.
  let agent: Agent?
  var highlighted = false
  let open: () -> Void
  @State private var why = false

  var body: some View {
    VStack(alignment: .leading, spacing: 4) {
      Button(action: open) {
        VStack(alignment: .leading, spacing: 4) {
          HStack(spacing: 8) {
            Text(hit["sessionTitle"].text.isEmpty ? "Untitled chat" : hit["sessionTitle"].text)
              .font(.body.weight(.medium)).lineLimit(1)
            Badge(text: HistoryText.role(hit))
            if hit["relevance"] == "related" { Badge(text: "Possible lead", tone: .attention) }
            if let agent {
              HStack(spacing: 4) {
                AgentAvatar(value: agent.avatar, size: 14)
                Text(agent.name)
              }.font(.caption).foregroundStyle(Ink.support).lineLimit(1)
            }
            Spacer(minLength: 8)
            Text(HistoryText.when(hit["createdAt"].numeric)).font(.caption).foregroundStyle(Ink.support)
              .lineLimit(1).fixedSize()
          }
          Text(HistoryText.highlighted(hit["snippet"].text, query: query))
            .font(.callout).foregroundStyle(Ink.support).lineLimit(4).multilineTextAlignment(.leading)
            .frame(maxWidth: .infinity, alignment: .leading)
        }.contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityHint("Opens the chat at this message")
      DisclosureGroup("Why this matched", isExpanded: $why) {
        Text(HistoryText.why(hit)).font(.caption.monospaced()).foregroundStyle(Ink.support)
          .frame(maxWidth: .infinity, alignment: .leading)
      }.font(.caption).foregroundStyle(Ink.support)
    }
    .padding(.horizontal, 12).padding(.vertical, 8)
    .background(highlighted ? Ink.selected : .clear, in: RoundedRectangle(cornerRadius: 10))
  }
}

/// What the result list says when there is nothing to show.
struct HistoryResultNotes: View {
  let search: HistorySearchModel
  var body: some View {
    InlineError(message: search.error)
    if let result = search.result {
      if result.hits.isEmpty {
        Text("No sufficiently relevant matches in your history.")
          .foregroundStyle(Ink.support).frame(maxWidth: .infinity).padding(24)
          .overlay { RoundedRectangle(cornerRadius: 12).strokeBorder(Ink.divider, style: StrokeStyle(lineWidth: 1, dash: [4])) }
      } else if result.hits.allSatisfy({ $0["relevance"] == "related" }) {
        Text("Possible matches").font(.caption.weight(.medium)).foregroundStyle(Ink.support)
      }
    }
  }
}
