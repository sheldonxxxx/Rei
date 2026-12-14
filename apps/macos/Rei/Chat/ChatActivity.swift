import SwiftUI

/// A run's tool activity under the message that started it: "Working…" with its latest steps while it runs, then a
/// collapsed "Worked for 4.0 s" that expands to the steps. A step opens in the Inspector.
struct ChatToolActivity: View {
  let run: ChatRun
  let outcomes: [String: String]
  let waitingForApproval: Bool
  let parked: Set<String>
  let room: ChatRoom
  /// Called when the reader opens or closes the list by hand, so the transcript stops following the end.
  var toggled: ((Bool) -> Void)?
  @State private var expanded: Bool?
  @State private var wasLive: Bool?

  private static let liveRows = 5

  var body: some View {
    let steps = run.steps.filter { $0.type == "tool.call" && !($0.isSurface && $0.status != "error") }
    let top = steps.filter { step in step.parentStep.isEmpty || !steps.contains(where: { $0.id == step.parentStep }) }
    let calls = Dictionary(grouping: steps.filter { !$0.parentStep.isEmpty }, by: \.parentStep)
    let live = run.live
    let open = expanded ?? live
    let shown = live && expanded == nil ? Array(top.suffix(Self.liveRows)) : top
    let totals = run.totals
    let duration = totals["durationMs"] == .null ? nil : totals["durationMs"].numeric
    let wait = totals["approvalWaitMs"].numeric
    if !top.isEmpty {
      VStack(alignment: .leading, spacing: 4) {
        HStack(spacing: 6) {
          Button {
            let next = !open
            toggled?(next)
            withAnimation(.snappy(duration: 0.2)) { expanded = next }
          } label: {
            HStack(spacing: 5) {
              Text(heading(top: top, live: live, duration: duration, wait: wait))
              Image(systemName: "chevron.right").font(.caption2.weight(.semibold))
                .rotationEffect(.degrees(open ? 90 : 0))
            }.contentShape(Rectangle())
          }
          .buttonStyle(.plain).foregroundStyle(Ink.support).monospacedDigit()
          .accessibilityLabel(heading(top: top, live: live, duration: duration, wait: wait))
          .accessibilityValue(open ? "Expanded" : "Collapsed")
          .accessibilityHint("Shows the steps of this run")
          if !live && wait > 0 {
            Text("Waited for approval " + ChatWords.duration(wait)).font(.caption).foregroundStyle(Ink.support)
          }
          if live { ProgressView().controlSize(.mini) }
        }
        if open {
          VStack(alignment: .leading, spacing: 2) {
            if live && expanded == nil && top.count > shown.count {
              Text("\(top.count - shown.count) earlier steps").font(.caption).foregroundStyle(Ink.support)
                .padding(.leading, 26)
            }
            ForEach(shown) { step in
              ChatStepRow(
                step: step, outcomes: outcomes, waiting: waitingForApproval, parked: parked,
                calls: step.isScript ? calls[step.id]?.count : nil
              ) { room.openInspector(run: run.id, step: step.id) }
            }
          }
          .transition(.opacity)
        }
      }
      .font(.callout)
      .onChange(of: live, initial: true) {
        if wasLive == true && !live { expanded = nil }
        wasLive = live
      }
    }
  }

  private func heading(top: [ChatStep], live: Bool, duration: Double?, wait: Double) -> String {
    if live {
      if waitingForApproval { return "Waiting for approval" }
      return top.contains { $0.status == "running" && parked.contains($0.callID) } ? "Waiting…" : "Working…"
    }
    let verb =
      run.status == "failed" && run.value["continued"].flag
      ? "Interrupted"
      : run.status == "failed" ? "Failed" : run.status == "cancelled" ? "Stopped" : "Worked"
    guard let duration, run.status != "cancelled" || wait == 0 else { return verb }
    return verb + (verb == "Worked" ? " for " : " after ") + ChatWords.duration(max(0, duration - wait))
  }
}

/// One step: icon, what it did, and its status when that is not plain success. Opens the step in the Inspector.
struct ChatStepRow: View {
  let step: ChatStep
  let outcomes: [String: String]
  var waiting = false
  var parked: Set<String> = []
  var calls: Int?
  var detail = false
  let open: () -> Void
  @State private var hover = false

  var body: some View {
    let status = step.statusWord(outcomes, waiting: waiting, parked: parked)
    let label = step.label + (calls.map { " · \($0) \($0 == 1 ? "call" : "calls")" } ?? "")
    Button(action: open) {
      HStack(alignment: .firstTextBaseline, spacing: 8) {
        Image(systemName: step.symbol(outcomes)).frame(width: 18).foregroundStyle(step.tone(outcomes))
        VStack(alignment: .leading, spacing: 2) {
          Text(label).lineLimit(detail ? 3 : 1).truncationMode(.tail)
          if detail {
            HStack(spacing: 6) {
              Text(step.line).font(.caption).foregroundStyle(Ink.support)
              if step.sideEffect { Badge(text: "acted outside", tone: .attention) }
            }
          }
        }
        Spacer(minLength: 6)
        if step.status != "ok" {
          Text(status).font(.caption).foregroundStyle(step.tone(outcomes))
        }
        Image(systemName: "chevron.right").font(.caption2).foregroundStyle(Ink.support).opacity(hover ? 1 : 0)
      }
      .padding(.horizontal, 8).padding(.vertical, 4)
      .background(hover ? Ink.inset : .clear, in: RoundedRectangle(cornerRadius: 8))
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain).foregroundStyle(step.status == "ok" ? Ink.support : Ink.primary)
    .onHover { hover = $0 }
    .help(step.label)
    .accessibilityLabel("Inspect step: \(label), \(status)")
  }
}
