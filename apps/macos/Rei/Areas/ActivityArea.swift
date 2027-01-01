import SwiftUI

/// Background Activity: memory reviews and chat titles Rei works on in the background, with retry and undo.
struct ActivityArea: View {
  let model: Workspace
  @State private var jobs: [Value]?
  @State private var next: String?
  @State private var kind = ""
  @State private var status = ""
  @State private var open: String?
  @State private var error: String?
  @State private var busy = false
  @State private var reload = 0
  @State private var loadingMore = false
  /// What the rows shown were loaded for.
  @State private var loaded = ""

  private var key: String { "\(kind)|\(status)|\(reload)" }

  static let kinds = ["memory.review": "Memory review", "session.title": "Chat title"]
  static let statuses = ["", "queued", "running", "succeeded", "no_changes", "skipped", "failed", "cancelled"]

  static func label(_ status: String) -> String { status == "no_changes" ? "No changes" : status.displayName }
  static func kindLabel(_ kind: String) -> String { kinds[kind] ?? kind }

  static func diagnostic(_ text: String) -> String {
    let words = [
      "MODEL_UNAVAILABLE": "The model is not available", "MODEL_CALL_FAILED": "The model call failed",
      "MODEL_TIMED_OUT": "The model took too long", "EMPTY_TITLE": "The model gave no usable title",
      "SOURCE_UNAVAILABLE": "The chat is no longer available",
      "SOURCE_MODEL_UNAVAILABLE": "The chat’s model is not available",
      "ATTEMPT_FAILED": "The attempt failed with no further detail", "CANCELLED": "Cancelled",
      "DISABLED": "Turned off in Settings", "SOURCE_DELETED": "The chat was deleted",
    ]
    let parts = text.components(separatedBy: ": ")
    let head = words[parts[0]] ?? parts[0]
    return parts.count > 1 ? head + ": " + parts.dropFirst().joined(separator: ": ") : head
  }

  static func tone(_ status: String) -> Tone {
    status == "failed" ? .error : status == "running" ? .accent : .neutral
  }

  var body: some View {
    Group {
      if let open {
        ActivityDetail(id: open, model: model) { self.open = nil; reload += 1 }.id(open)
      } else {
        list
      }
    }
    .background(Ink.canvas)
  }

  private var list: some View {
    AreaPage(title: "Background Activity", subtitle: "Memory reviews and chat titles Rei works on between your messages.") {
      Picker("Type", selection: $kind) {
        Text("All types").tag("")
        ForEach(Self.kinds.sorted(by: { $0.value < $1.value }), id: \.key) { Text($0.value).tag($0.key) }
      }.fixedSize()
      Picker("Status", selection: $status) {
        ForEach(Self.statuses, id: \.self) { Text($0.isEmpty ? "All statuses" : Self.label($0)).tag($0) }
      }.fixedSize()
      Button("Refresh", systemImage: "arrow.clockwise") { reload += 1 }.help("Refresh")
    } content: {
      InlineError(message: error)
      if let jobs {
        if jobs.isEmpty {
          EmptyState(title: "Nothing here", systemImage: "gearshape.2", message: "No background activity matches these filters.")
        } else {
          VStack(spacing: 0) {
            ForEach(jobs, key: "id") { job in row(job) }
          }
          if let next {
            Button(loadingMore ? "Loading…" : "Load More") { Task { await loadMore(before: next) } }
              .buttonStyle(.link).disabled(loadingMore)
          }
        }
      } else {
        ProgressView().frame(maxWidth: .infinity, minHeight: 160)
      }
    }
    .task(id: key) { await load() }
  }

  private func row(_ job: Value) -> some View {
    let summary = job["summary"]
    return HStack(alignment: .top, spacing: 12) {
      VStack(alignment: .leading, spacing: 3) {
        Text(Self.kindLabel(job["kind"].text)).font(.body.weight(.medium))
        Text(
          Format.dateTime(job["created_at"].numeric) + " · "
            + (summary["sessionTitle"].text.isEmpty
              ? (job["session_id"].text.isEmpty ? "Source deleted" : job["session_id"].text) : summary["sessionTitle"].text)
        ).font(.caption).foregroundStyle(Ink.support)
        if summary != .null {
          Text(activitySummaryLine(job: job, summary: summary)).font(.caption).foregroundStyle(Ink.support)
        }
        if !job["diagnostic"].text.isEmpty {
          Text(Self.diagnostic(job["diagnostic"].text)).font(.caption)
            .foregroundStyle(job["status"] == "failed" ? Ink.error : Ink.support)
        }
      }
      Spacer()
      if job["status"] == "failed" {
        Button("Try Again") { Task { await retry(job["id"].text) } }.controlSize(.small).disabled(busy)
      }
      Badge(text: Self.label(job["status"].text), tone: Self.tone(job["status"].text),
        systemImage: job["status"] == "succeeded" ? "checkmark" : nil)
    }
    .padding(.vertical, 10).padding(.horizontal, 8)
    .contentShape(Rectangle())
    .onTapGesture { open = job["id"].text }
    .accessibilityElement(children: .combine).accessibilityAddTraits(.isButton)
    .accessibilityAction { open = job["id"].text }
    .overlay(alignment: .bottom) { Divider() }
  }

  private var filters: [String: String] {
    var query: [String: String] = [:]
    if !kind.isEmpty { query["kind"] = kind }
    if !status.isEmpty { query["status"] = status }
    return query
  }

  private func load() async {
    let asked = key
    do {
      let result = try await model.api.call("background", query: filters)
      try Task.checkCancellation()
      jobs = result["jobs"].list
      next = result["next"] == .null ? nil : result["next"].text
      loaded = asked
      error = nil
    } catch { if !Task.isCancelled { self.error = error.localizedDescription } }
  }

  private func loadMore(before: String) async {
    let asked = key
    guard loaded == asked, !loadingMore else { return }
    loadingMore = true
    defer { loadingMore = false }
    do {
      let result = try await model.api.call("background", query: filters.merging(["before": before]) { _, new in new })
      // Other filters, or a fresh list, are showing by now: this page is not part of them.
      guard key == asked, loaded == asked, next == before else { return }
      jobs = (jobs ?? []) + result["jobs"].list
      next = result["next"] == .null ? nil : result["next"].text
      error = nil
    } catch { if key == asked { self.error = error.localizedDescription } }
  }

  private func retry(_ id: String) async {
    busy = true
    defer { busy = false }
    do {
      _ = try await model.api.call("background/\(id.segment)/retry", method: "POST", body: [:])
      reload += 1
    } catch { self.error = error.localizedDescription }
  }
}

// The joined lines are built here, not inline in the views: a long `+` chain of conditionals can exceed the Swift
// type checker's time limit on slower machines.
private func activitySummaryLine(job: Value, summary: Value) -> String {
  var parts: [String] = [summary["agentName"].text.isEmpty ? "Agent removed" : summary["agentName"].text]
  if job["kind"] == "memory.review" { parts.append("\(Int(summary["eligibleTurns"].numeric)) user messages") }
  if !summary["model"].text.isEmpty { parts.append(summary["model"].text) }
  if summary["durationMs"] != .null { parts.append(Format.duration(ms: summary["durationMs"].numeric)) }
  return parts.joined(separator: " · ")
}

private func attemptLine(_ attempt: Value) -> String {
  var model: String = attempt["provider"].text.isEmpty ? "Model pending" : attempt["provider"].text
  if !attempt["model"].text.isEmpty { model += " / " + attempt["model"].text }
  if attempt["finished_at"] == .null { return model + " · In progress" }
  let elapsed: Double = max(0, attempt["finished_at"].numeric - attempt["started_at"].numeric)
  return model + " · " + Format.duration(ms: elapsed)
}

private struct ActivityDetail: View {
  let id: String
  let model: Workspace
  let close: () -> Void
  @State private var detail: Value?
  @State private var error: String?
  @State private var busy = false

  var body: some View {
    AreaPage(title: "Background Task", back: close) {
      InlineError(message: error)
      if let detail {
        let job = detail["job"]
        let review = job["kind"] == "memory.review"
        HStack(spacing: 10) {
          Badge(text: ActivityArea.label(job["status"].text), tone: ActivityArea.tone(job["status"].text))
          Text(ActivityArea.kindLabel(job["kind"].text) + " · " + Format.dateTime(job["created_at"].numeric))
            .foregroundStyle(Ink.support)
        }
        if job["session_id"].text.isEmpty {
          Text("Source chat deleted. Source details have been removed.").foregroundStyle(Ink.support)
        } else {
          Button("Open Source Chat") { model.openChat(job["session_id"].text) }.buttonStyle(.link)
        }
        if !job["diagnostic"].text.isEmpty {
          Text(ActivityArea.diagnostic(job["diagnostic"].text))
            .foregroundStyle(job["status"] == "failed" ? Ink.error : Ink.primary)
        }
        if review {
          Text("\(detail["sources"].list.count) eligible user messages").foregroundStyle(Ink.support)
        } else if !job["result"].text.isEmpty {
          LabeledContent("Generated title") { Text(titleFrom(job["result"].text)).textSelection(.enabled) }
        }
        if job["status"] == "failed" {
          Button(review ? "Retry Review" : "Try Again") { Task { await retry() } }.disabled(busy)
        }
        if review {
          Text("Memory changes").font(.headline)
          if detail["changes"].list.isEmpty { Text("No memory changes.").foregroundStyle(Ink.support) }
          ForEach(detail["changes"].list, key: "id") { change in
            HStack(alignment: .top) {
              VStack(alignment: .leading, spacing: 2) {
                if !change["before"].text.isEmpty {
                  Text("− " + change["before"].text).foregroundStyle(Ink.error).strikethrough()
                }
                if !change["after"].text.isEmpty { Text("+ " + change["after"].text).foregroundStyle(Ink.primary) }
              }.font(.callout).textSelection(.enabled)
              Spacer()
              if change["undoneAt"] != .null {
                Badge(text: "Undone")
              } else if change["undoable"].flag {
                Button("Undo") { Task { await undo(change["id"].text) } }.disabled(busy)
              }
            }
            .padding(.vertical, 6).overlay(alignment: .bottom) { Divider() }
          }
          if !detail["sources"].list.isEmpty {
            Text("Reviewed messages").font(.headline)
            ForEach(Array(detail["sources"].list.enumerated()), id: \.offset) { index, source in
              Button("Source message \(index + 1)") {
                model.openChat(job["session_id"].text)
                model.targetMessage = source["messageId"].text
              }.buttonStyle(.link)
            }
          }
        }
        Text("Attempts").font(.headline)
        ForEach(detail["attempts"].list, key: "attempt") { attempt in
          VStack(alignment: .leading, spacing: 2) {
            Text("Attempt \(Int(attempt["attempt"].numeric)) · " + ActivityArea.label(attempt["outcome"].text.isEmpty ? "running" : attempt["outcome"].text))
            Text(attemptLine(attempt)).font(.caption).foregroundStyle(Ink.support)
            if !attempt["usage"].text.isEmpty {
              Text(attempt["usage"].text).font(.caption.monospaced()).foregroundStyle(Ink.support).lineLimit(2)
            }
          }
          .padding(.vertical, 4)
        }
      } else if error == nil {
        ProgressView().frame(maxWidth: .infinity, minHeight: 160)
      }
    }
    .task { await load() }
  }

  /// A title job's result is JSON with a `title`, or the title itself.
  private func titleFrom(_ result: String) -> String {
    if let value = try? JSONDecoder().decode(Value.self, from: Data(result.utf8)), !value["title"].text.isEmpty {
      return value["title"].text
    }
    return result
  }

  private func load() async {
    do {
      detail = try await model.api.call("background/\(id.segment)")
      error = nil
    } catch { if !Task.isCancelled { self.error = error.localizedDescription } }
  }

  private func retry() async {
    busy = true
    defer { busy = false }
    do {
      _ = try await model.api.call("background/\(id.segment)/retry", method: "POST", body: [:])
      await load()
    } catch { self.error = error.localizedDescription }
  }

  private func undo(_ change: String) async {
    busy = true
    defer { busy = false }
    do {
      _ = try await model.api.call("memory/changes/\(change.segment)/undo", method: "POST")
      await load()
    } catch { self.error = error.localizedDescription }
  }
}
