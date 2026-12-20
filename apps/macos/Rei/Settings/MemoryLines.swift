import SwiftUI

/// One memory doc: "About you" or an agent's notes, with its budget, lines and a way to add one.
struct MemoryDocSection: View {
  let model: Workspace
  let title: String
  let lead: String
  let doc: String
  var agentID: String? = nil
  let lines: [APIModels.MemoryLine]
  let used: Double
  let limit: Double
  let changed: () -> Void

  var body: some View {
    Section {
      MemoryBudget(label: title, used: used, limit: limit)
      if lines.isEmpty {
        Text(doc == "profile" ? "Nothing yet. Add a line, or tell an assistant something worth remembering." : "No notes yet.")
          .foregroundStyle(Ink.support)
      }
      ForEach(lines, id: \.id) { line in
        MemoryLineRow(model: model, line: line, changed: changed)
      }
      MemoryAddLine(model: model, doc: doc, agentID: agentID, label: title, added: changed)
    } header: {
      VStack(alignment: .leading, spacing: 2) {
        Text(title).font(.headline)
        Text(lead).font(.callout).foregroundStyle(Ink.support).textCase(nil)
      }
    }
  }
}

/// How much of a doc's token budget is used, as a meter with words.
private struct MemoryBudget: View {
  let label: String
  let used: Double
  let limit: Double

  var body: some View {
    let share = limit > 0 ? used / limit : 0
    let full = used >= limit
    let near = !full && share >= 0.85
    VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 4) {
        Text("\(Int(used).formatted()) of \(Int(limit).formatted()) tokens used").monospacedDigit()
        if full {
          Text("· Full. Delete or shorten a line before adding more.").foregroundStyle(Ink.error)
        } else if near {
          Text("· Nearly full.").foregroundStyle(Ink.attention)
        }
      }
      .font(.callout).foregroundStyle(Ink.support)
      ProgressView(value: min(used, limit), total: max(limit, 1))
        .tint(full ? Ink.error : near ? Ink.attention : Ink.accent)
        .accessibilityLabel("\(label) budget")
        .accessibilityValue("\(Int(used)) of \(Int(limit)) tokens")
    }
  }
}

/// A line's editor: the text, a character count, Cancel and Save. Return saves, Escape cancels.
private struct MemoryEditor: View {
  let label: String
  @Binding var text: String
  let busy: Bool
  let error: String?
  let save: String
  let canSave: Bool
  let onSave: () -> Void
  let onCancel: () -> Void
  @FocusState private var focused: Bool

  static let maxChars = 500

  var body: some View {
    let count = text.trimmingCharacters(in: .whitespacesAndNewlines).count
    let over = count > Self.maxChars
    VStack(alignment: .leading, spacing: 6) {
      TextField(label, text: $text, axis: .vertical)
        .lineLimit(2...8).labelsHidden().focused($focused).disabled(busy)
        .onSubmit { if canSave && !over && !busy { onSave() } }
        .onExitCommand(perform: onCancel)
        .accessibilityLabel(label)
      HStack(spacing: 10) {
        Text("\(count) / \(Self.maxChars)").font(.caption).monospacedDigit()
          .foregroundStyle(over ? Ink.error : Ink.support)
        InlineError(message: error).font(.callout)
        Spacer()
        Button("Cancel", action: onCancel).disabled(busy)
        Button(busy ? "Saving…" : save, action: onSave)
          .buttonStyle(.borderedProminent).disabled(busy || !canSave || over)
      }
    }
    .onAppear { focused = true }
  }
}

private struct MemoryAddLine: View {
  let model: Workspace
  let doc: String
  let agentID: String?
  let label: String
  let added: () -> Void
  @State private var open = false
  @State private var text = ""
  @State private var busy = false
  @State private var error: String?

  var body: some View {
    if open {
      MemoryEditor(
        label: "New line for \(label)", text: $text, busy: busy, error: error, save: "Add",
        canSave: !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, onSave: submit,
        onCancel: {
          open = false
          text = ""
          error = nil
        })
    } else {
      Button("Add a Line", systemImage: "plus") { open = true }
        .accessibilityLabel("Add a line to \(label)")
    }
  }

  private func submit() {
    busy = true
    error = nil
    var body: Value = ["doc": .string(doc), "text": .string(text.trimmingCharacters(in: .whitespacesAndNewlines))]
    if let agentID { body["agentId"] = .string(agentID) }
    Task {
      defer { busy = false }
      do {
        _ = try await model.api.call("memory/lines", method: "POST", body: body)
        open = false
        text = ""
        added()
      } catch { self.error = MemoryErrors.message(error, model: model) }
    }
  }
}

/// One line: its text, when it was last confirmed, where it came from, and Still true, Edit, History and Delete.
private struct MemoryLineRow: View {
  let model: Workspace
  let line: APIModels.MemoryLine
  let changed: () -> Void
  @Environment(\.openWindow) private var openWindow
  @State private var editing = false
  @State private var draft = ""
  @State private var busy = false
  @State private var error: String?
  @State private var history = false
  @State private var deleting: APIModels.MemoryLine?

  private static let staleDays = 180.0

  var body: some View {
    let confirmed = line.confirmedAt
    let stale = Date.now.timeIntervalSince(Format.date(confirmed)) > Self.staleDays * 86_400
    VStack(alignment: .leading, spacing: 6) {
      if editing {
        MemoryEditor(
          label: "Edit line", text: $draft, busy: busy, error: error, save: "Save",
          canSave: !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && draft.trimmingCharacters(in: .whitespacesAndNewlines) != line.text,
          onSave: { save(draft) },
          onCancel: {
            editing = false
            error = nil
          })
      } else {
        HStack(alignment: .top, spacing: 8) {
          Text(line.text).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
          if stale {
            Button("Still True") { save(line.text) }.controlSize(.small).disabled(busy)
              .help("Confirm this line is still right")
          }
          IconButton("Edit", systemImage: "pencil") {
            draft = line.text
            error = nil
            editing = true
          }
          IconButton(history ? "Hide earlier versions" : "Earlier versions", systemImage: "clock.arrow.circlepath") {
            history.toggle()
          }
          IconButton("Delete", systemImage: "trash", role: .destructive) { deleting = line }
        }
        HStack(spacing: 8) {
          Text("Confirmed \(Format.relative(confirmed))").help("Last confirmed \(Format.dateTime(confirmed))")
          if stale {
            Badge(text: "Stale", tone: .attention)
              .help("\(staleFor(confirmed)). Confirm it, or edit it if it changed.")
          }
          source
        }
        .font(.callout).foregroundStyle(Ink.support)
        InlineError(message: error)
      }
      if history {
        MemoryVersions(model: model, line: line, changed: changed)
      }
    }
    .padding(.vertical, 2)
    .background(stale && !editing ? Ink.attention.opacity(0.06) : .clear)
    .confirmDestructive(
      $deleting, title: { _ in "Delete this line?" },
      message: { "“\($0.text)” is removed from memory, and assistants stop seeing it." }
    ) { _ in remove() }
  }

  @ViewBuilder private var source: some View {
    if let from = line.source, from != .null {
      Button("From \(from["sessionTitle"].text)") {
        model.openChat(from["sessionId"].text, message: from["messageId"].text)
        model.panel = nil
        openWindow(id: "main")
      }
      .buttonStyle(.link).help("Open the message this came from")
    } else {
      Text(line.sourceDeleted ? "Chat deleted" : "Added by you")
    }
  }

  private func staleFor(_ confirmed: Double) -> String {
    let months = max(1, Int(Date.now.timeIntervalSince(Format.date(confirmed)) / (30 * 86_400)))
    return "Not confirmed for \(months) \(months == 1 ? "month" : "months")"
  }

  private func save(_ text: String) {
    busy = true
    error = nil
    Task {
      defer { busy = false }
      do {
        _ = try await model.api.call(
          "memory/lines/" + line.id.segment, method: "PATCH",
          body: ["text": .string(text.trimmingCharacters(in: .whitespacesAndNewlines))])
        editing = false
        changed()
      } catch { self.error = MemoryErrors.message(error, model: model) }
    }
  }

  private func remove() {
    busy = true
    error = nil
    Task {
      defer { busy = false }
      do {
        _ = try await model.api.call("memory/lines/" + line.id.segment, method: "DELETE")
        changed()
      } catch { self.error = MemoryErrors.message(error, model: model) }
    }
  }
}

/// A line's versions, newest first, each with Undo while nothing later touched the line.
private struct MemoryVersions: View {
  let model: Workspace
  let line: APIModels.MemoryLine
  let changed: () -> Void
  @State private var changes: [APIModels.MemoryChange]?
  @State private var busyID: String?
  @State private var error: String?

  private static let verbs = ["add": "Added", "replace": "Edited", "remove": "Removed", "confirm": "Confirmed"]

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      Divider()
      if let changes {
        if changes.isEmpty { Text("No earlier versions.").foregroundStyle(Ink.support) }
        ForEach(Array(changes.reversed()), id: \.id) { change in
          HStack(alignment: .top, spacing: 8) {
            VStack(alignment: .leading, spacing: 2) {
              HStack(spacing: 6) {
                Text(Self.verbs[change.op] ?? change.op.displayName).fontWeight(.medium)
                  .foregroundStyle(Ink.primary)
                Text("by \(change.by == "user" ? "you" : "the assistant") · \(Format.dateTime(change.at))")
                if change.undoneAt != nil { Badge(text: "Undone") }
              }
              .font(.caption).foregroundStyle(Ink.support)
              if change.op == "confirm" {
                Text("Confirmed again; the text did not change.").font(.callout).foregroundStyle(Ink.support)
              } else {
                MemoryDiff(before: change.before, after: change.after)
                  .opacity(change.undoneAt != nil ? 0.6 : 1)
              }
            }
            Spacer()
            if change.undoable {
              Button("Undo", systemImage: "arrow.uturn.backward") { undo(change) }
                .controlSize(.small).disabled(busyID != nil)
                .accessibilityLabel("Undo \((Self.verbs[change.op] ?? "").lowercased())")
            }
          }
        }
      } else if error == nil {
        ProgressView().controlSize(.small)
      }
      InlineError(message: error)
    }
    .task(id: line.updatedAt) { await load() }
  }

  private func load() async {
    do {
      changes = try await model.api.call("memory/lines/" + line.id.segment + "/changes")["changes"]
        .decoded([APIModels.MemoryChange].self)
      error = nil
    } catch { self.error = MemoryErrors.message(error, model: model) }
  }

  private func undo(_ change: APIModels.MemoryChange) {
    busyID = change.id
    error = nil
    Task {
      defer { busyID = nil }
      do {
        _ = try await model.api.call("memory/changes/" + change.id.segment + "/undo", method: "POST", body: [:])
        changed()
        await load()
      } catch { self.error = MemoryErrors.message(error, model: model) }
    }
  }
}

/// Old text struck through, then the new: how an edit reads. Plain text only.
struct MemoryDiff: View {
  let before: String?
  let after: String?
  var body: some View {
    let old = before ?? ""
    let new = after ?? ""
    Group {
      if before != nil && after != nil && old != new {
        Text(old).strikethrough().foregroundStyle(Ink.support) + Text("  →  ").foregroundStyle(Ink.support)
          + Text(new)
      } else if after == nil && before != nil {
        Text(old).strikethrough().foregroundStyle(Ink.support)
      } else {
        Text(after == nil ? old : new)
      }
    }
    .font(.callout).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
  }
}

enum MemoryErrors {
  /// The memory endpoints answer with their own sentences; the window signs out on an expired session.
  @MainActor static func message(_ error: Error, model: Workspace) -> String {
    model.generalMessage(error)
  }
}
