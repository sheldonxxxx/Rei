import Charts
import SwiftUI

/// Settings > Usage: Rei's own model, search and image usage, and what outside callers used through the gateway.
struct UsageSettings: View {
  let model: Workspace
  @State private var caller = "rei"
  @State private var callers: [Value] = []
  @State private var gatewayAvailable = false
  @State private var period = "30d"
  @State private var from = Calendar.current.date(byAdding: .day, value: -29, to: Date()) ?? Date()
  @State private var to = Date()
  @State private var data: Value?
  /// The busiest chats for the period: an extra beside the usage, so the page does not wait for it.
  @State private var topSessions: Value?
  @State private var error: String?
  @State private var attempt = 0

  private static let periods: [(String, String)] = [
    ("today", "Today"), ("7d", "Last 7 days"), ("30d", "Last 30 days"), ("month", "This month"),
    ("year", "This year"), ("all", "All time"), ("custom", "Custom range"),
  ]

  var body: some View {
    VStack(spacing: 0) {
      HStack(spacing: 12) {
        Text("Usage").font(.title2.bold())
        Spacer()
        if gatewayAvailable {
          Picker("Caller", selection: $caller) {
            Text("Rei").tag("rei")
            ForEach(callers.filter { $0["revokedAt"] == .null }, key: "id") { Text($0["id"].text).tag($0["id"].text) }
            Text("All callers").tag("all")
          }.fixedSize()
        }
        Picker("Period", selection: $period) {
          ForEach(Self.periods, id: \.0) { Text($0.1).tag($0.0) }
        }.fixedSize()
        if period == "custom" {
          DatePicker("From", selection: $from, displayedComponents: .date).labelsHidden()
          Text("to").foregroundStyle(Ink.support)
          DatePicker("To", selection: $to, in: from..., displayedComponents: .date).labelsHidden()
        }
      }
      .padding(.horizontal, 24).padding(.vertical, 14)
      Divider()
      Scroller {
        VStack(alignment: .leading, spacing: 18) {
          if let error {
            FailureState(message: error) { attempt += 1 }
          } else if let data {
            if caller == "rei" {
              UsageRei(data: data, topSessions: topSessions) { model.openChat($0) }
            } else { UsageGateway(data: data) { caller = $0 } }
          } else {
            ProgressView().frame(maxWidth: .infinity, minHeight: 200)
          }
        }
        .padding(24).frame(maxWidth: 960, alignment: .leading).frame(maxWidth: .infinity)
      }
    }
    .background(Ink.canvas)
    .task {
      if let result = try? await model.api.call("usage/callers") {
        gatewayAvailable = result["available"].flag
        callers = result["callers"].list
      }
    }
    .task(id: "\(caller)|\(period)|\(day(from))|\(day(to))|\(attempt)") { await load() }
  }

  private func day(_ date: Date) -> String {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = TimeZone(identifier: "UTC")!
    let c = calendar.dateComponents([.year, .month, .day], from: date)
    return String(format: "%04d-%02d-%02d", c.year ?? 0, c.month ?? 0, c.day ?? 0)
  }

  private func load() async {
    data = nil
    topSessions = nil
    error = nil
    var query = ["period": period]
    if period == "custom" {
      query["from"] = day(from)
      query["to"] = day(to)
    }
    do {
      if caller == "rei" {
        data = try await model.api.call("usage", query: query)
        topSessions = try? await model.api.call("usage/sessions", query: query)
      } else {
        if caller != "all" { query["caller"] = caller }
        data = try await model.api.call("usage/gateway", query: query)
      }
    } catch {
      if !Task.isCancelled { self.error = error.localizedDescription }
    }
  }
}

// MARK: - Shared pieces

enum UsageText {
  static func tokens(_ v: Value) -> String {
    v == .null ? "Unavailable" : Format.number(v.numeric.rounded())
  }
  static func cacheHit(_ v: Value) -> String {
    v == .null ? "Unavailable" : String(format: "%.1f%%", v.numeric)
  }
  static func ms(_ v: Value) -> String { v == .null ? "–" : Format.duration(ms: v.numeric) }
  static func count(_ v: Value) -> String { Format.number(v.numeric) }

  static let purposes = [
    "chat": "Chat", "memory": "Memory maintenance", "title": "Titles", "agent_task": "Agent tasks", "other": "Other",
  ]

  static let unreliable =
    "Unavailable means no reliable report. Totals count only calls with reliable reports. Cache hit leaves out calls that lack an input or cached count. Interrupted calls without a completion report are excluded."
  static let cacheHitHelp =
    "The share of input tokens served from the provider’s prompt cache, counted over calls that reported both input and cached tokens. Other calls are left out."
  static let throughputHelp =
    "Reported output tokens divided by total measured model call time, including the wait for the first response. Only successful calls with usable measurements contribute."
}

/// One figure: a label (with its explanation, if any) over a large number.
private struct UsageTile: View {
  let label: String
  let value: String
  var help: String? = nil
  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 4) {
        Text(label).font(.callout).foregroundStyle(Ink.support).lineLimit(1)
        if let help { InfoTip(text: help, label: "About \(label.lowercased())") }
      }
      UsageValue(text: value).font(.title2.weight(.semibold)).lineLimit(1).minimumScaleFactor(0.6)
    }
    .frame(maxWidth: .infinity, alignment: .leading).card(padding: 14)
  }
}

private struct UsageTiles<Content: View>: View {
  @ViewBuilder var content: () -> Content
  var body: some View {
    LazyVGrid(columns: [GridItem(.adaptive(minimum: 160), spacing: 10, alignment: .top)], spacing: 10) { content() }
  }
}

/// A number, or a quiet dash when the server had no reliable report.
private struct UsageValue: View {
  let text: String
  var body: some View {
    if text == "Unavailable" || text == "–" {
      Text("—").foregroundStyle(Ink.support).help("Unavailable: no reliable report")
        .accessibilityLabel("Unavailable")
    } else {
      Text(text).monospacedDigit()
    }
  }
}

/// A section title with an optional one-line summary under it.
private struct UsageSection<Content: View>: View {
  let title: String
  var help: String? = nil
  @ViewBuilder var content: () -> Content
  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack(spacing: 4) {
        Text(title).font(.headline)
        if let help { InfoTip(text: help, label: "About \(title.lowercased())") }
      }
      content()
    }
  }
}

struct UsageColumn {
  let title: String
  var help: String? = nil
}

struct UsageCell {
  let text: String
  var note: String? = nil
}

struct UsageRow {
  let label: String
  var detail: String? = nil
  let values: [UsageCell]
  /// Makes the label a link, such as "show only this caller".
  var open: (() -> Void)? = nil
  /// What the link's tooltip says; "Show only <label>" when not set.
  var openHelp: String? = nil

  init(
    _ label: String, detail: String? = nil, _ values: [String], open: (() -> Void)? = nil, openHelp: String? = nil
  ) {
    self.label = label
    self.detail = detail
    self.values = values.map { UsageCell(text: $0) }
    self.open = open
    self.openHelp = openHelp
  }

  init(_ label: String, detail: String? = nil, cells: [UsageCell]) {
    self.label = label
    self.detail = detail
    self.values = cells
  }
}

/// A breakdown table as on web: a bordered card with a tinted header, a line between rows and numbers aligned on the
/// right. It fills the width it is given and scrolls sideways when the columns need more.
struct UsageTable: View {
  var title = ""
  let header: String
  let columns: [UsageColumn]
  let rows: [UsageRow]
  @State private var width: CGFloat = 0
  private static let headerHeight: CGFloat = 34

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      if !title.isEmpty { Text(title).font(.headline) }
      Scroller(.horizontal) {
        Grid(alignment: .trailing, horizontalSpacing: 0, verticalSpacing: 0) {
          GridRow {
            headerCell(header, help: nil).padding(.leading, 4).frame(maxWidth: .infinity, alignment: .leading)
              .gridColumnAlignment(.leading)
            ForEach(columns.indices, id: \.self) { index in
              headerCell(columns[index].title, help: columns[index].help)
            }
          }
          .frame(height: Self.headerHeight)
          ForEach(rows.indices, id: \.self) { index in
            if index > 0 { Divider().gridCellUnsizedAxes(.horizontal) }
            row(rows[index])
          }
        }
        .background(alignment: .top) {
          VStack(spacing: 0) {
            Ink.inset.frame(height: Self.headerHeight)
            Divider()
          }
        }
        .frame(minWidth: width, alignment: .leading)
      }
      .scrollIndicators(.automatic, axes: .horizontal)
      .background {
        GeometryReader { geometry in
          Color.clear
            .onAppear { width = geometry.size.width }
            .onChange(of: geometry.size.width) { width = geometry.size.width }
        }
      }
      .background(Ink.card)
      .clipShape(RoundedRectangle(cornerRadius: 14))
      .overlay { RoundedRectangle(cornerRadius: 14).strokeBorder(Ink.divider).allowsHitTesting(false) }
    }
  }

  private func headerCell(_ title: String, help: String?) -> some View {
    HStack(spacing: 3) {
      Text(title)
      if let help { InfoTip(text: help, label: "About \(title.lowercased())") }
    }
    .font(.caption.weight(.semibold)).foregroundStyle(Ink.support).lineLimit(1)
    .padding(.horizontal, 10)
  }

  private func row(_ row: UsageRow) -> some View {
    GridRow {
      VStack(alignment: .leading, spacing: 2) {
        if let open = row.open {
          Button(row.label, action: open).buttonStyle(.link).help(row.openHelp ?? "Show only \(row.label)")
        } else {
          Text(row.label).foregroundStyle(Ink.primary)
        }
        if let detail = row.detail, !detail.isEmpty {
          Text(detail).font(.caption).foregroundStyle(Ink.support)
        }
      }
      .lineLimit(2).textSelection(.enabled)
      .frame(minWidth: 140, maxWidth: .infinity, alignment: .leading)
      .padding(.leading, 14).padding(.trailing, 10).padding(.vertical, 10)
      ForEach(row.values.indices, id: \.self) { index in
        let cell = row.values[index]
        VStack(alignment: .trailing, spacing: 2) {
          UsageValue(text: cell.text)
          if let note = cell.note { Text(note).font(.caption).foregroundStyle(Ink.support) }
        }
        .frame(minWidth: 52, alignment: .trailing)
        .padding(.horizontal, 10).padding(.vertical, 10)
      }
    }
    .font(.callout)
  }
}

// MARK: - Rei

private struct UsageRei: View {
  let data: Value
  let topSessions: Value?
  /// Opens a chat by id, for the rows of the top sessions.
  let openChat: (String) -> Void

  var body: some View {
    let summary = data["summary"]
    VStack(alignment: .leading, spacing: 24) {
      Text("\(data["from"].text) to \(data["to"].text) · UTC · tracking since \(String(data["trackingSince"].text.prefix(10)))")
        .font(.caption).foregroundStyle(Ink.support)
      if summary["modelCalls"].numeric == 0 {
        EmptyState(title: "No usage recorded in this period", systemImage: "chart.bar")
      }
      VStack(alignment: .leading, spacing: 8) {
        UsageTiles {
          UsageTile(
            label: "Total input", value: UsageText.tokens(summary["tokens"]["inputTotal"]),
            help: "All input tokens, including cached input. Memory injected into chat is counted once as chat input.")
          UsageTile(
            label: "Cached input", value: UsageText.tokens(summary["tokens"]["inputCached"]),
            help: "Input tokens served from the provider’s prompt cache.")
          UsageTile(
            label: "Uncached input", value: UsageText.tokens(summary["tokens"]["inputUncached"]),
            help: "Input tokens that were not served from the provider’s prompt cache.")
          UsageTile(
            label: "Output", value: UsageText.tokens(summary["tokens"]["outputTotal"]),
            help: "All output tokens, including reasoning tokens.")
          UsageTile(
            label: "Total processed", value: UsageText.tokens(summary["tokens"]["totalProcessed"]),
            help: "Total input and output tokens processed by the model.")
          UsageTile(label: "Cache hit", value: UsageText.cacheHit(summary["cacheHitPercent"]), help: UsageText.cacheHitHelp)
          UsageTile(label: "Model calls", value: UsageText.count(summary["modelCalls"]))
        }
        HStack(spacing: 4) {
          Text("\(Format.number(summary["callsUnreported"].numeric)) calls with missing or unreliable reports")
          InfoTip(text: UsageText.unreliable, label: "About unreliable reports")
        }
        .font(.caption).foregroundStyle(Ink.support)
      }
      topSessionsTable
      daily
      UsageTable(
        title: "By purpose", header: "Purpose",
        columns: [UsageColumn(title: "Input"), UsageColumn(title: "Cached"), UsageColumn(title: "Output"), UsageColumn(title: "Calls")],
        rows: data["byPurpose"].list.map { row in
          UsageRow(
            UsageText.purposes[row["purpose"].text] ?? row["purpose"].text.displayName, tokenColumns(row["usage"], cacheHit: false))
        })
      if !data["byModel"].list.isEmpty {
        UsageTable(
          title: "By model", header: "Model",
          columns: [
            UsageColumn(title: "Input"), UsageColumn(title: "Cached"),
            UsageColumn(title: "Cache hit", help: UsageText.cacheHitHelp), UsageColumn(title: "Output"),
            UsageColumn(title: "Output tok/s", help: UsageText.throughputHelp), UsageColumn(title: "Calls"),
          ],
          rows: data["byModel"].list.map { row in
            var cells = tokenColumns(row["usage"], cacheHit: true).map { UsageCell(text: $0) }
            let throughput = row["outputThroughput"]
            let tps = throughput["tokensPerSecond"]
            cells.insert(
              UsageCell(
                text: tps == .null ? "Unavailable" : String(format: "%.1f", tps.numeric),
                note: tps == .null
                  ? nil
                  : "\(Format.number(throughput["measuredCalls"].numeric)) of \(Format.number(row["usage"]["modelCalls"].numeric)) measured"),
              at: 4)
            return UsageRow(row["model"].text, detail: row["providerName"].text, cells: cells)
          })
      }
      search
      images
      if data["embeddings"] != .null {
        UsageTable(
          title: "Embeddings", header: "Service",
          columns: ["Calls", "OK", "Errors", "Input tokens", "Average"].map { UsageColumn(title: $0) },
          rows: [UsageRow("Embeddings", [
            UsageText.count(data["embeddings"]["calls"]), UsageText.count(data["embeddings"]["ok"]),
            UsageText.count(data["embeddings"]["errors"]), UsageText.tokens(data["embeddings"]["inputTokens"]),
            UsageText.ms(data["embeddings"]["averageMs"]),
          ])])
      }
      if data["reads"] != .null {
        UsageTable(
          title: "Page reads", header: "Service",
          columns: ["Calls", "OK", "Errors", "Average"].map { UsageColumn(title: $0) },
          rows: [UsageRow("Web reader", [
            UsageText.count(data["reads"]["calls"]), UsageText.count(data["reads"]["ok"]),
            UsageText.count(data["reads"]["errors"]), UsageText.ms(data["reads"]["averageMs"]),
          ])])
      }
    }
  }

  /// The chats that processed the most tokens in the period, each opening the chat.
  @ViewBuilder private var topSessionsTable: some View {
    if let topSessions {
      let sessions = topSessions["sessions"].list
      if sessions.isEmpty {
        UsageSection(title: "Top sessions") {
          Text("No chat usage recorded in this period.").font(.callout).foregroundStyle(Ink.support)
        }
      } else {
        VStack(alignment: .leading, spacing: 8) {
          UsageTable(
            title: "Top sessions", header: "Session",
            columns: [
              UsageColumn(title: "Input"), UsageColumn(title: "Cached"),
              UsageColumn(title: "Cache hit", help: UsageText.cacheHitHelp), UsageColumn(title: "Output"),
              UsageColumn(title: "Calls"),
            ],
            rows: sessions.map { row in
              let title = row["title"].text.trimmingCharacters(in: .whitespacesAndNewlines)
              return UsageRow(
                title.isEmpty ? "Untitled chat" : title, tokenColumns(row["usage"], cacheHit: true),
                open: { openChat(row["sessionId"].text) }, openHelp: "Open this chat")
            })
          Text(
            "The ten chats with the most tokens processed, counted from their recorded model calls. Chats you have deleted are not listed, so these can add up to less than the totals above."
          ).font(.caption).foregroundStyle(Ink.support)
        }
      }
    }
  }

  private func tokenColumns(_ usage: Value, cacheHit: Bool) -> [String] {
    var out = [UsageText.tokens(usage["tokens"]["inputTotal"]), UsageText.tokens(usage["tokens"]["inputCached"])]
    if cacheHit { out.append(UsageText.cacheHit(usage["cacheHitPercent"])) }
    out += [UsageText.tokens(usage["tokens"]["outputTotal"]), UsageText.count(usage["modelCalls"])]
    return out
  }

  @ViewBuilder private var daily: some View {
    let days = data["daily"].list
    if days.count > 1 { UsageDailyChart(days: days) }
  }

  @ViewBuilder private var search: some View {
    let s = data["search"]
    if s["searches"].numeric > 0 {
      UsageSection(title: "Web search") {
        UsageTiles {
          UsageTile(label: "Searches", value: UsageText.count(s["searches"]))
          UsageTile(label: "Answered", value: UsageText.count(s["answered"]), help: "A provider returned results or a cited answer.")
          UsageTile(label: "No results", value: UsageText.count(s["empty"]), help: "Providers answered but found nothing for the query.")
          UsageTile(
            label: "Failed", value: UsageText.count(s["failed"]),
            help: "No provider answered: every provider failed, was rate limited or was not configured.")
          UsageTile(
            label: "Used fallback", value: UsageText.count(s["searchesWithFallback"]),
            help: "Searches where a provider failed or came back empty, so a later provider was asked.")
        }
        UsageTable(
          header: "Provider",
          columns: ["Succeeded", "Empty", "Failed", "Skipped", "Fallback", "Average"].map { UsageColumn(title: $0) },
          rows: s["byProvider"].list.map { p in
            UsageRow(p["providerName"].text, [
              UsageText.count(p["succeeded"]), UsageText.count(p["empty"]), UsageText.count(p["failed"]),
              UsageText.count(p["skipped"]), UsageText.count(p["fallback"]), UsageText.ms(p["averageMs"]),
            ])
          })
      }
    }
  }

  @ViewBuilder private var images: some View {
    let i = data["images"]
    if i["requests"].numeric > 0 {
      UsageSection(title: "Images") {
        UsageTiles {
          UsageTile(label: "Requests", value: UsageText.count(i["requests"]))
          UsageTile(label: "Succeeded", value: UsageText.count(i["succeeded"]))
          UsageTile(label: "Failed", value: UsageText.count(i["failed"]))
          UsageTile(label: "Generated", value: UsageText.count(i["generated"]))
          UsageTile(label: "Edited", value: UsageText.count(i["edited"]), help: "Requests that sent reference images to edit.")
          UsageTile(label: "Average time", value: UsageText.ms(i["averageMs"]), help: "Mean time of successful requests.")
        }
        if !i["failures"].list.isEmpty {
          UsageTable(
            header: "Failure", columns: [UsageColumn(title: "Requests")],
            rows: i["failures"].list.map { UsageRow($0["reason"].text.displayName, [UsageText.count($0["calls"])]) })
        }
        UsageTable(
          header: "Model",
          columns: ["Requests", "Succeeded", "Failed", "Input tokens", "Output tokens", "Average"].map { UsageColumn(title: $0) },
          rows: i["byModel"].list.map { m in
            UsageRow(m["model"].text, [
              UsageText.count(m["requests"]), UsageText.count(m["succeeded"]), UsageText.count(m["failed"]),
              UsageText.count(m["inputTokens"]), UsageText.count(m["outputTokens"]), UsageText.ms(m["averageMs"]),
            ])
          })
      }
    }
  }
}

/// Tokens by day as stacked bars, with the day's figures beside the pointer.
private struct UsageDailyChart: View {
  let days: [Value]
  @State private var selected: String?

  private static let kinds: [(name: String, path: String)] = [
    ("Uncached input", "inputUncached"), ("Cached input", "inputCached"), ("Output", "outputTotal"),
  ]
  private static let colors: KeyValuePairs<String, Color> = [
    "Uncached input": Ink.accent, "Cached input": Ink.accent.opacity(0.45), "Output": Ink.attention,
  ]

  var body: some View {
    UsageSection(title: "Tokens by day") {
      Chart {
        ForEach(KeyedValue.rows(days, key: "day")) { row in
          let day = row.value
          ForEach(Self.kinds, id: \.name) { kind in
            BarMark(
              x: .value("Day", day["day"].text),
              y: .value("Tokens", day["usage"]["tokens"][kind.path].numeric))
            .foregroundStyle(by: .value("Kind", kind.name))
            .opacity(selected == nil || selected == day["day"].text ? 1 : 0.45)
          }
        }
        if let selected, let day = days.first(where: { $0["day"].text == selected }) {
          RuleMark(x: .value("Day", selected))
            .foregroundStyle(Ink.divider.opacity(0.0))
            .annotation(position: .top, spacing: 4, overflowResolution: .init(x: .fit(to: .chart), y: .disabled)) {
              readout(day)
            }
        }
      }
      .chartXSelection(value: $selected)
      .chartXAxis {
        AxisMarks(values: .automatic(desiredCount: 6)) { value in
          AxisValueLabel { if let day = value.as(String.self) { Text(String(day.suffix(5))) } }
        }
      }
      .chartYAxis {
        AxisMarks { value in
          AxisGridLine().foregroundStyle(Ink.divider)
          AxisValueLabel { if let n = value.as(Double.self) { Text(Self.compact(n)) } }
        }
      }
      .chartForegroundStyleScale(Self.colors)
      .chartLegend(position: .bottom, alignment: .leading)
      .frame(height: 220).card(padding: 14)
    }
  }

  private func readout(_ day: Value) -> some View {
    let tokens = day["usage"]["tokens"]
    return VStack(alignment: .leading, spacing: 4) {
      Text(day["day"].text).font(.caption.weight(.semibold))
      ForEach(Self.kinds, id: \.name) { kind in
        HStack(spacing: 6) {
          Circle().fill(Self.colors.first { $0.key == kind.name }?.value ?? Ink.accent).frame(width: 7, height: 7)
          Text(kind.name).foregroundStyle(Ink.support)
          Spacer(minLength: 12)
          UsageValue(text: UsageText.tokens(tokens[kind.path]))
        }
      }
      Divider()
      HStack {
        Text("Calls").foregroundStyle(Ink.support)
        Spacer(minLength: 12)
        Text(UsageText.count(day["usage"]["modelCalls"])).monospacedDigit()
      }
    }
    .font(.caption).frame(width: 200)
    .padding(10)
    .background(Ink.card, in: RoundedRectangle(cornerRadius: 10))
    .overlay { RoundedRectangle(cornerRadius: 10).strokeBorder(Ink.divider) }
    .shadow(color: .black.opacity(0.15), radius: 6, y: 2)
  }

  /// 1.2M, 340K, 900.
  static func compact(_ n: Double) -> String {
    n.formatted(.number.notation(.compactName).precision(.significantDigits(1...3)))
  }
}

// MARK: - Gateway callers

private struct UsageGateway: View {
  let data: Value
  let pick: (String) -> Void

  var body: some View {
    let models = data["models"]["summary"]
    VStack(alignment: .leading, spacing: 24) {
      Text("\(data["from"].text) to \(data["to"].text) · UTC · recorded by the gateway").font(.caption)
        .foregroundStyle(Ink.support)
      if data["caller"] != .null {
        let caller = data["caller"]
        VStack(alignment: .leading, spacing: 2) {
          Text(caller["id"].text).font(.headline)
          if !caller["note"].text.isEmpty { Text(caller["note"].text).foregroundStyle(Ink.support) }
          Text(
            "Scopes: " + caller["scopes"].list.map(\.text).joined(separator: ", ")
              + (caller["lastUsedAt"] == .null ? " · never used" : " · last used " + Format.relative(caller["lastUsedAt"].numeric))
          ).font(.caption).foregroundStyle(Ink.support)
        }
      }
      UsageTiles {
        UsageTile(label: "Total input", value: UsageText.tokens(models["inputTotal"]), help: "All input tokens, including cached input.")
        UsageTile(label: "Cached input", value: UsageText.tokens(models["inputCached"]), help: "Input tokens served from the provider’s prompt cache.")
        UsageTile(label: "Output", value: UsageText.tokens(models["outputTotal"]), help: "All output tokens, including reasoning tokens.")
        UsageTile(label: "Cache hit", value: UsageText.cacheHit(models["cacheHitPercent"]), help: UsageText.cacheHitHelp)
        UsageTile(label: "Model calls", value: UsageText.count(models["calls"]))
        UsageTile(label: "Errors", value: UsageText.count(models["errors"]))
        UsageTile(
          label: "Upstream limited", value: UsageText.count(models["upstreamLimited"]),
          help: "Calls the model provider refused because of its own rate limits.")
      }
      if !data["byCaller"].list.isEmpty {
        UsageTable(
          title: "By caller", header: "Caller",
          columns: ["Input", "Cached", "Output", "Model calls", "Searches", "Embeddings", "Reads", "Errors"].map {
            UsageColumn(title: $0)
          },
          rows: data["byCaller"].list.map { c in
            let id = c["caller"].text
            return UsageRow(id, [
              UsageText.tokens(c["inputTotal"]), UsageText.tokens(c["inputCached"]), UsageText.tokens(c["outputTotal"]),
              UsageText.count(c["modelCalls"]), UsageText.count(c["searchCalls"]),
              UsageText.count(c["embeddingCalls"]), UsageText.count(c["readCalls"]), UsageText.count(c["errors"]),
            ], open: { pick(id) })
          })
      }
      if !data["models"]["byModel"].list.isEmpty {
        UsageTable(
          title: "By model", header: "Model",
          columns: [
            UsageColumn(title: "Input"), UsageColumn(title: "Cached"),
            UsageColumn(title: "Cache hit", help: UsageText.cacheHitHelp), UsageColumn(title: "Output"),
            UsageColumn(title: "Calls"), UsageColumn(title: "Errors"),
          ],
          rows: data["models"]["byModel"].list.map { m in
            UsageRow(m["model"].text, detail: m["providerName"].text, [
              UsageText.tokens(m["inputTotal"]), UsageText.tokens(m["inputCached"]), UsageText.cacheHit(m["cacheHitPercent"]),
              UsageText.tokens(m["outputTotal"]), UsageText.count(m["calls"]), UsageText.count(m["errors"]),
            ])
          })
      }
      UsageTable(
        title: "Services", header: "Service",
        columns: ["Calls", "OK", "Errors", "Average"].map { UsageColumn(title: $0) },
        rows: [
          UsageRow("Web search", [
            UsageText.count(data["search"]["calls"]), UsageText.count(data["search"]["ok"]),
            UsageText.count(data["search"]["errors"]), UsageText.ms(data["search"]["averageMs"]),
          ]),
          UsageRow("Embeddings", [
            UsageText.count(data["embeddings"]["calls"]), UsageText.count(data["embeddings"]["ok"]),
            UsageText.count(data["embeddings"]["errors"]), UsageText.ms(data["embeddings"]["averageMs"]),
          ]),
          UsageRow("Page reads", [
            UsageText.count(data["reads"]["calls"]), UsageText.count(data["reads"]["ok"]),
            UsageText.count(data["reads"]["errors"]), UsageText.ms(data["reads"]["averageMs"]),
          ]),
        ] + data["search"]["byProvider"].list.map { p in
          UsageRow(p["providerName"].text, detail: "Web search provider", [
            UsageText.count(p["calls"]), UsageText.count(p["ok"]), UsageText.count(p["errors"]), UsageText.ms(p["averageMs"]),
          ])
        })
      if !data["refusals"].list.isEmpty || !data["errorBreakdown"].list.isEmpty {
        UsageTable(
          title: "Refusals and errors", header: "Reason", columns: [UsageColumn(title: "Count")],
          rows: data["refusals"].list.map { UsageRow($0["code"].text.displayName, detail: "Refused", [UsageText.count($0["count"])]) }
            + data["errorBreakdown"].list.map { UsageRow($0["code"].text.displayName, detail: "Error", [UsageText.count($0["count"])]) })
      }
    }
  }
}
