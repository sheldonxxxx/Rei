import SwiftUI

/// Settings > Triggers: what agents do on their own, on a schedule or when an outside event arrives.
struct TriggerSettings: View {
  let model: Workspace
  @State private var triggers: [APIModels.Trigger]?
  @State private var sources: [APIModels.EventSource] = []
  @State private var error: String?
  @State private var query = ""
  @State private var status = "all"
  @State private var source: String?
  @State private var tab = "triggers"
  @State private var open: String?
  @State private var creating = false
  @State private var reload = 0

  var body: some View {
    Group {
      if let open {
        TriggerDetail(id: open, model: model, sources: sources) {
          self.open = nil
          reload += 1
        }
        .id(open)
      } else {
        list
      }
    }
    .background(Ink.canvas)
    .task(id: reload) { await load() }
    .sheet(isPresented: $creating) {
      TriggerForm(model: model, trigger: nil, sources: sources) { saved in
        reload += 1
        open = saved.id
      }
    }
  }

  private var list: some View {
    AreaPage(title: "Triggers", subtitle: "What agents do on their own, on a schedule or when an outside event arrives.") {
      Button("New Trigger", systemImage: "plus") { creating = true }
        .disabled(model.agents.isEmpty)
    } content: {
      InlineError(message: error)
      if !sources.isEmpty {
        Picker("Show", selection: $tab) {
          Text("Triggers").tag("triggers")
          Text("Event Sources").tag("sources")
        }.pickerStyle(.segmented).labelsHidden().frame(maxWidth: 320)
      }
      if tab == "sources" && !sources.isEmpty {
        sourceList
      } else if let triggers {
        filters(triggers)
        let shown = filtered(triggers)
        if triggers.isEmpty {
          EmptyState(
            title: "No triggers yet", systemImage: "clock.arrow.circlepath",
            message: "Ask an agent in a chat to do something on a schedule, or make one here with New Trigger.")
        } else if shown.isEmpty {
          EmptyState(title: "No triggers match", systemImage: "line.3.horizontal.decrease.circle")
        } else {
          VStack(spacing: 8) {
            ForEach(shown, id: \.id) { trigger in row(trigger) }
          }
        }
      } else {
        ProgressView().frame(maxWidth: .infinity, minHeight: 160)
      }
    }
    .searchable(text: $query, placement: .toolbar, prompt: "Search triggers")
  }

  @ViewBuilder private func filters(_ triggers: [APIModels.Trigger]) -> some View {
    let counts: [String: Int] = [
      "all": triggers.count, "attention": triggers.filter(TriggerText.needsAttention).count,
      "active": triggers.filter { $0.status == "active" }.count,
      "paused": triggers.filter { $0.status == "paused" }.count,
      "done": triggers.filter { $0.status == "done" }.count,
    ]
    HStack(spacing: 6) {
      ForEach([("all", "All"), ("attention", "Needs attention"), ("active", "Active"), ("paused", "Paused"), ("done", "Done")], id: \.0) { item in
        if item.0 == "all" || (counts[item.0] ?? 0) > 0 {
          Button("\(item.1) \(counts[item.0] ?? 0)") { status = item.0 }
            .buttonStyle(.bordered).controlSize(.small)
            .tint(status == item.0 ? (item.0 == "attention" ? Ink.attention : Ink.accent) : nil)
        }
      }
      if let source {
        Button("Source: \(sources.first { $0.id == source }?.name ?? source)", systemImage: "xmark") {
          self.source = nil
        }.controlSize(.small)
      }
    }
  }

  private func filtered(_ triggers: [APIModels.Trigger]) -> [APIModels.Trigger] {
    let q = query.lowercased()
    return triggers.filter { t in
      (status == "all" || (status == "attention" ? TriggerText.needsAttention(t) : t.status == status))
        && (source == nil || t.start["source"].text == source)
        && (q.isEmpty || (t.name + " " + t.startText + " " + TriggerText.action(t.action)).lowercased().contains(q))
    }
    .sorted { a, b in
      let ra = TriggerText.needsAttention(a) ? 0 : a.status == "active" ? 1 : a.status == "paused" ? 2 : 3
      let rb = TriggerText.needsAttention(b) ? 0 : b.status == "active" ? 1 : b.status == "paused" ? 2 : 3
      if ra != rb { return ra < rb }
      return a.name.localizedCaseInsensitiveCompare(b.name) == .orderedAscending
    }
  }

  private func row(_ t: APIModels.Trigger) -> some View {
    let attention = TriggerText.needsAttention(t)
    return HStack(alignment: .top, spacing: 12) {
      Image(systemName: t.start["kind"] == "event" ? "bolt" : "clock").foregroundStyle(attention ? Ink.attention : Ink.accent)
        .frame(width: 20)
      VStack(alignment: .leading, spacing: 3) {
        HStack(spacing: 6) {
          Text(t.name).font(.headline).lineLimit(1)
          if model.agents.count > 1, let agent = model.agents.first(where: { $0.id == t.agentId }) {
            Text(agent.name).font(.caption).foregroundStyle(Ink.support)
          }
        }
        Text(t.startText).font(.callout).foregroundStyle(Ink.support).lineLimit(1)
        Text(TriggerText.action(t.action)).font(.caption).foregroundStyle(Ink.support).lineLimit(1)
      }
      Spacer(minLength: 8)
      VStack(alignment: .trailing, spacing: 4) {
        TriggerStatusBadge(trigger: t)
        if t.status == "active" && t.nextRunAt != nil {
          Text("Next " + Format.relative(t.nextRunAt ?? 0)).font(.caption).foregroundStyle(Ink.support)
        } else if t.lastRun != nil {
          Text("Last " + Format.relative(t.lastRun?.scheduledAt ?? 0)).font(.caption).foregroundStyle(Ink.support)
        }
      }
    }
    .card(padding: 14)
    .overlay { if attention { RoundedRectangle(cornerRadius: 16).strokeBorder(Ink.attention.opacity(0.4)) } }
    .contentShape(Rectangle())
    .onTapGesture { open = t.id }
    .accessibilityElement(children: .combine).accessibilityAddTraits(.isButton)
    .accessibilityAction { open = t.id }
  }

  private var sourceList: some View {
    VStack(alignment: .leading, spacing: 8) {
      Text("Read-only here. Add or rotate sources with ./rei sources on the server.").font(.callout)
        .foregroundStyle(Ink.support)
      ForEach(sources, id: \.id) { s in
        let count = (triggers ?? []).filter { $0.start["source"].text == s.id }.count
        ObjectRow(
          systemImage: "antenna.radiowaves.left.and.right", title: s.name,
          subtitle: (s.lastEventAt.map { "Last event " + Format.relative($0) } ?? "No events yet")
            + (s.types.isEmpty ? "" : " · Types: " + s.types.joined(separator: ", "))
        ) {
          if count > 0 {
            Button("\(count) \(count == 1 ? "trigger" : "triggers")") {
              source = s.id
              status = "all"
              tab = "triggers"
            }.buttonStyle(.link)
          }
          Badge(text: s.status == "active" ? "Active" : "Disabled", tone: s.status == "active" ? .accent : .neutral)
        }
      }
    }
  }

  private func load() async {
    sources = (try? await model.api.call("event-sources")["sources"].decoded([APIModels.EventSource].self)) ?? []
    do {
      triggers = try await model.api.call("triggers")["triggers"].decoded([APIModels.Trigger].self)
      error = nil
    } catch {
      if !Task.isCancelled { self.error = error.localizedDescription }
    }
  }
}

// MARK: - Words

enum TriggerText {
  static func needsAttention(_ t: APIModels.Trigger) -> Bool {
    (t.status == "paused" && t.pausedReason == "failures") || t.lastRun?.status == "waiting"
      || (t.status == "active" && t.lastRun?.status == "failed")
  }

  static func action(_ a: Value) -> String {
    switch a["kind"].text {
    case "notify": "Message: " + a["message"].text
    case "prompt": "Prompt: " + a["prompt"].text
    default: "Skill: " + a["skill"].text + (a["args"].text.isEmpty ? "" : " (\(a["args"].text))")
    }
  }

  static let report = ["never": "Never", "on_change": "Only when something changed", "always": "Every run"]
  static let catchUp = ["once": "Run it once when back", "skip": "Skip it"]
  static let overlap = ["skip": "Skip this run", "queue": "Run it after"]
  static let landing = ["new": "A new chat each run", "ongoing": "One ongoing chat"]
  static let runStatus = [
    "queued": "Queued", "running": "Running", "waiting": "Waiting for you", "succeeded": "Done", "failed": "Failed",
    "skipped": "Skipped",
  ]
}

struct TriggerStatusBadge: View {
  let trigger: APIModels.Trigger
  var body: some View {
    if TriggerText.needsAttention(trigger) {
      Badge(
        text: trigger.pausedReason == "failures"
          ? "Paused after failures" : trigger.lastRun?.status == "waiting" ? "Waiting for you" : "Last run failed",
        tone: .attention)
    } else if trigger.status == "paused" {
      Badge(text: "Paused")
    } else if trigger.status == "done" {
      Badge(text: "Done")
    } else {
      Badge(text: "Active", tone: .accent)
    }
  }
}

// MARK: - Detail

private struct TriggerDetail: View {
  let id: String
  let model: Workspace
  let sources: [APIModels.EventSource]
  let close: () -> Void
  @State private var trigger: APIModels.Trigger?
  @State private var runs: [APIModels.TriggerRunSummary] = []
  @State private var next: String?
  @State private var loadError: String?
  @State private var error: String?
  @State private var busy = false
  @State private var editing = false
  @State private var deleting = false
  @State private var withChats = false
  @Environment(\.openWindow) private var openWindow

  var body: some View {
    Group {
      if let trigger {
        Scroller {
          VStack(alignment: .leading, spacing: 14) {
            InlineError(message: error)
            HStack {
              TriggerStatusBadge(trigger: trigger)
              Spacer()
            }
            if trigger.pausedReason == "failures" {
              Label(
                "Paused after \(trigger.failures) failed runs in a row. Check the runs below, then resume it.",
                systemImage: "exclamationmark.triangle"
              ).foregroundStyle(Ink.attention)
            }
            facts(trigger)
            Text("Runs").font(.headline)
            if runs.isEmpty { Text("No runs yet.").foregroundStyle(Ink.support) }
            ForEach(runs, id: \.id) { run in runRow(run) }
            if let next {
              Button("Load More") { Task { await load(before: next) } }.buttonStyle(.link)
            }
          }
          .padding(24).frame(maxWidth: 900, alignment: .leading).frame(maxWidth: .infinity)
        }
      } else if let loadError {
        FailureState(message: loadError) { Task { await load() } }
      } else {
        ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
      }
    }
    .navigationTitle(trigger?.name ?? "Trigger")
    .navigationSubtitle(trigger?.startText ?? "")
    .toolbar {
      ToolbarItem(placement: .navigation) {
        Button("All triggers", systemImage: "chevron.left", action: close).help("All triggers")
      }
      if let t = trigger {
        if t.status != "done" {
          ToolbarItem(placement: .automatic) {
            Button(t.status == "paused" ? "Resume" : "Pause") {
              Task { await patch(["paused": .bool(t.status != "paused")]) }
            }.disabled(busy)
          }
        }
        ToolbarItem(placement: .automatic) {
          Button("Run Now") { Task { await runNow() } }.disabled(busy)
        }
        ToolbarItem(placement: .automatic) {
          Button("Edit…") { editing = true }
        }
        ToolbarItem(placement: .automatic) {
          Menu {
            if let ongoing = t.ongoingSessionId, !ongoing.isEmpty {
              Button("Open Ongoing Chat") { openChat(ongoing) }
            }
            Button("Delete…", role: .destructive) { deleting = true }
          } label: {
            Label("More", systemImage: "ellipsis.circle")
          }
        }
      }
    }
    .task { await load() }
    .task(id: runs.contains { ["queued", "running"].contains($0.status) }) {
      guard runs.contains(where: { ["queued", "running"].contains($0.status) }) else { return }
      while !Task.isCancelled {
        try? await Task.sleep(for: .seconds(3))
        await load()
      }
    }
    .sheet(isPresented: $editing) {
      if let trigger {
        TriggerForm(model: model, trigger: trigger, sources: sources) { saved in self.trigger = saved }
      }
    }
    .alert("Delete “\(trigger?.name ?? "")”?", isPresented: $deleting) {
      Button("Cancel", role: .cancel) {}
      Button("Delete Trigger Only", role: .destructive) { Task { await delete(withSessions: false) } }
      Button("Delete With Its Chats", role: .destructive) { Task { await delete(withSessions: true) } }
    } message: {
      Text("Its run history is deleted. You can keep the chats its runs made, or delete them too. This can’t be undone.")
    }
  }

  private func facts(_ t: APIModels.Trigger) -> some View {
    Grid(alignment: .leading, horizontalSpacing: 16, verticalSpacing: 7) {
      ChatFact(label: "Agent", value: model.agents.first { $0.id == t.agentId }?.name ?? t.agentId)
      ChatFact(label: "Does", value: TriggerText.action(t.action))
      ChatFact(label: "Chat", value: TriggerText.landing[t.landing] ?? t.landing)
      ChatFact(label: "Report", value: TriggerText.report[t.report] ?? t.report)
      ChatFact(label: "Profile", value: t.profile.displayName)
      if t.start["kind"] == "schedule" {
        ChatFact(label: "If late", value: "Up to \(t.latenessMinutes) minutes late is fine")
        ChatFact(label: "If missed", value: TriggerText.catchUp[t.catchUp] ?? t.catchUp)
        ChatFact(label: "If still running", value: TriggerText.overlap[t.overlap] ?? t.overlap)
      }
      if t.status == "active" && t.nextRunAt != nil {
        ChatFact(label: "Next run", value: Format.dateTime(t.nextRunAt ?? 0))
      }
      if !t.allow.isEmpty {
        ChatFact(label: "Allowed without asking", value: t.allow.map { $0["label"].text }.joined(separator: "\n"))
      }
      ChatFact(label: "Created", value: Format.dateTime(t.createdAt))
    }
    .font(.callout).card(padding: 14)
  }

  private func runRow(_ run: APIModels.TriggerRunSummary) -> some View {
    VStack(alignment: .leading, spacing: 4) {
      HStack(spacing: 8) {
        Text(Format.dateTime(run.scheduledAt)).monospacedDigit()
        Badge(
          text: TriggerText.runStatus[run.status] ?? run.status.displayName,
          tone: run.status == "failed" ? .error : run.status == "waiting" ? .attention : .neutral)
        if run.manual { Text("Started by you").font(.caption).foregroundStyle(Ink.support) }
        if run.attempt > 0 { Text("Attempt \(run.attempt + 1)").font(.caption).foregroundStyle(Ink.support) }
        Spacer()
        if let session = run.sessionId, !session.isEmpty {
          Button("Open Chat") { openChat(session) }.buttonStyle(.link)
        }
      }
      if let reason = run.reason, !reason.isEmpty { Text(reason).font(.caption).foregroundStyle(Ink.support) }
      if !run.events.isEmpty {
        Text(
          "Events: " + run.events.map { $0["type"].text }.joined(separator: ", ")
            + (run.droppedEvents > 0 ? " (+\(run.droppedEvents) dropped)" : "")
        ).font(.caption).foregroundStyle(Ink.support)
      }
      if let report = run.report, !report.isEmpty {
        DisclosureGroup("Report") { Text(report).font(.callout).textSelection(.enabled) }
          .font(.callout)
      }
    }
    .padding(.vertical, 6)
    .overlay(alignment: .bottom) { Divider() }
  }

  private func openChat(_ id: String) {
    model.openChat(id)
    openWindow(id: "main")
  }

  private func load(before: String? = nil) async {
    do {
      let result = try await model.api.call("triggers/\(id.segment)", query: before.map { ["before": $0] } ?? [:])
      let loaded = try result["trigger"].decoded(APIModels.Trigger.self)
      let page = try result["runs"].decoded([APIModels.TriggerRunSummary].self)
      trigger = loaded
      let older = result["next"] == .null ? nil : result["next"].text
      if before != nil {
        runs = PagedRows.appended(page, to: runs) { $0.id }
        next = older
      } else if older != nil, let all = PagedRows.refreshed(runs, with: page, id: { $0.id }) {
        // Older runs are loaded too, and they stay.
        runs = all
      } else {
        runs = page
        next = older
      }
      loadError = nil
    } catch {
      if !Task.isCancelled && trigger == nil { loadError = error.localizedDescription }
    }
  }

  private func patch(_ body: Value) async {
    busy = true
    defer { busy = false }
    do {
      trigger = try await model.api.call("triggers/\(id.segment)", method: "PATCH", body: body)["trigger"]
        .decoded(APIModels.Trigger.self)
      error = nil
    } catch { self.error = error.localizedDescription }
  }

  private func runNow() async {
    busy = true
    defer { busy = false }
    do {
      let result = try await model.api.call("triggers/\(id.segment)/run", method: "POST", body: [:])
      let run = try result["run"].decoded(APIModels.TriggerRunSummary.self)
      runs.insert(run, at: 0)
      error = nil
    } catch { self.error = error.localizedDescription }
  }

  private func delete(withSessions: Bool) async {
    do {
      try await model.api.call(
        "triggers/\(id.segment)", method: "DELETE", query: withSessions ? ["withSessions": "1"] : [:])
      close()
    } catch { self.error = error.localizedDescription }
  }
}

// MARK: - Form

private struct TriggerForm: View {
  let model: Workspace
  let trigger: APIModels.Trigger?
  let sources: [APIModels.EventSource]
  let saved: (APIModels.Trigger) -> Void
  @State private var name = ""
  @State private var agentID = ""
  @State private var startKind = "schedule"
  @State private var schedule = ScheduleDraft()
  @State private var source = ""
  @State private var types = "*"
  @State private var kind = "prompt"
  @State private var text = ""
  @State private var skill = ""
  @State private var args = ""
  @State private var landing = "new"
  @State private var report = "never"
  @State private var hideInList = false
  @State private var lateness = ""
  @State private var catchUp = "once"
  @State private var overlap = "skip"
  @State private var profile = "standard"
  @State private var spaceID = ""
  @State private var allow: [Value] = []
  @State private var skills: [Value]?
  @State private var spaces: [Value] = []
  @State private var tab = "start"
  @State private var busy = false
  @State private var error: String?
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    VStack(spacing: 0) {
      HStack {
        Text(trigger == nil ? "New Trigger" : "Edit Trigger").font(.title2.bold())
        Spacer()
      }.padding(.horizontal, 24).padding(.top, 20)
      Form {
        Section {
          TextField("Name", text: $name)
          if trigger == nil {
            Picker("Agent", selection: $agentID) {
              ForEach(model.agents) { Text($0.name).tag($0.id) }
            }
          }
        }
        Section("When it starts") {
          Picker("Starts", selection: $startKind) {
            Text("On a schedule").tag("schedule")
            Text(sources.isEmpty ? "When an event arrives (no sources)" : "When an event arrives").tag("event")
              .disabled(sources.isEmpty)
          }
          if startKind == "event" {
            Picker("Event source", selection: $source) {
              Text("Choose…").tag("")
              ForEach(sources, id: \.id) { Text($0.name).tag($0.id) }
            }
            TextField("Event types", text: $types, prompt: Text("* for every type"))
            if let chosen = sources.first(where: { $0.id == source }), !chosen.types.isEmpty {
              Text("Seen so far: " + chosen.types.joined(separator: ", ")).font(.caption)
                .foregroundStyle(Ink.support)
            }
          } else {
            ScheduleEditor(draft: $schedule)
          }
        }
        Section("What it does") {
          Picker("Action", selection: $kind) {
            Text("Runs a prompt").tag("prompt")
            Text("Runs a skill").tag("skill")
            Text("Posts a message").tag("notify")
          }
          if kind == "skill" {
            Picker("Skill", selection: $skill) {
              if skill.isEmpty { Text("Choose a skill…").tag("") }
              ForEach((skills ?? []).map { $0["name"].text }, id: \.self) { Text($0).tag($0) }
              if !skill.isEmpty && !(skills ?? []).contains(where: { $0["name"].text == skill }) {
                Text(skills == nil ? skill : "\(skill) (missing)").tag(skill)
              }
            }
            VStack(alignment: .leading, spacing: 6) {
              Text("Arguments (optional)")
              TextField("Arguments (optional)", text: $args, axis: .vertical).labelsHidden().lineLimit(1...4)
            }
          } else {
            VStack(alignment: .leading, spacing: 6) {
              Text(kind == "notify" ? "Message" : "Prompt")
              TextField(kind == "notify" ? "Message" : "Prompt", text: $text, axis: .vertical).labelsHidden().lineLimit(3...10)
            }
          }
        }
        Section("Runs") {
          Picker("Chat", selection: $landing) {
            ForEach(["new", "ongoing"], id: \.self) { Text(TriggerText.landing[$0] ?? $0).tag($0) }
          }
          Picker("Chat list", selection: $hideInList) {
            Text("Show in chat list").tag(false)
            Text("Hide in chat list").tag(true)
          }
          Picker("Report to Home", selection: $report) {
            ForEach(["never", "on_change", "always"], id: \.self) { Text(TriggerText.report[$0] ?? $0).tag($0) }
          }
          Picker("Permission profile", selection: $profile) {
            ForEach(["strict", "standard", "yolo"], id: \.self) { Text($0.displayName).tag($0) }
          }
          Picker("Space", selection: $spaceID) {
            Text("None").tag("")
            ForEach(spaces, key: "id") { Text($0["title"].text).tag($0["id"].text) }
            if !spaceID.isEmpty && !spaces.contains(where: { $0["id"].text == spaceID }) { Text(spaceID).tag(spaceID) }
          }
          if startKind == "schedule" {
            TextField("Allowed lateness (minutes)", text: $lateness, prompt: Text("120"))
            Picker("If Rei was off at that time", selection: $catchUp) {
              ForEach(["once", "skip"], id: \.self) { Text(TriggerText.catchUp[$0] ?? $0).tag($0) }
            }
            Picker("If the last run is still going", selection: $overlap) {
              ForEach(["skip", "queue"], id: \.self) { Text(TriggerText.overlap[$0] ?? $0).tag($0) }
            }
          }
        }
        if trigger != nil {
          Section {
            if allow.isEmpty { Text("None").foregroundStyle(Ink.support) }
            ForEach(Array(allow.enumerated()), id: \.offset) { index, entry in
              HStack {
                Text(entry["label"].text.isEmpty ? entry["tool"].text : entry["label"].text)
                Spacer()
                IconButton("Remove", systemImage: "minus.circle", role: .destructive) { allow.remove(at: index) }
              }
            }
          } header: {
            Text("Allowed without asking")
          } footer: {
            Text("Actions this trigger’s runs may take without an approval. Agents ask to add them; you can take them away here.")
              .foregroundStyle(Ink.support)
          }
        }
      }
      .formStyle(.grouped)
      Divider()
      HStack {
        InlineError(message: error)
        Spacer()
        Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction)
        Button(busy ? "Saving…" : trigger == nil ? "Create" : "Save") { Task { await submit() } }
          .buttonStyle(.borderedProminent).keyboardShortcut(.defaultAction).disabled(busy)
      }.padding(16)
    }
    .fittingSheet(width: 620, idealHeight: 720)
    .onAppear(perform: fill)
    .task {
      async let s = try? model.api.call("skills")
      async let sp = try? model.api.call("spaces", query: ["status": "active"])
      skills = await s?["skills"].list ?? []
      spaces = await sp?["spaces"].list ?? []
    }
  }

  private func fill() {
    agentID = model.agentID
    guard let t = trigger else { return }
    name = t.name
    agentID = t.agentId
    startKind = t.start["kind"].text
    if startKind == "event" {
      source = t.start["source"].text
      types = t.start["types"].list.map(\.text).joined(separator: " ")
    } else {
      schedule = ScheduleDraft(t.start["schedule"])
    }
    let a = t.action
    kind = a["kind"].text
    text = kind == "notify" ? a["message"].text : a["prompt"].text
    skill = a["skill"].text
    args = a["args"].text
    landing = t.landing
    report = t.report
    hideInList = t.hideInList
    lateness = String(t.latenessMinutes)
    catchUp = t.catchUp
    overlap = t.overlap
    profile = t.profile
    spaceID = t.spaceId ?? ""
    allow = t.allow
  }

  private func submit() async {
    let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return fail("Give the trigger a name.") }
    guard trimmed.count <= 80 else { return fail("The name can be at most 80 characters.") }
    var start: Value
    if startKind == "event" {
      guard !source.isEmpty else { return fail("Choose the event source.") }
      var seen: [String] = []
      for t in types.split(whereSeparator: { $0 == " " || $0 == "," }).map(String.init) where !seen.contains(t) { seen.append(t) }
      guard !seen.isEmpty else { return fail("Name at least one event type, or * for every type.") }
      guard seen.count <= 10 else { return fail("Listen to at most 10 event types.") }
      start = ["kind": "event", "source": .string(source), "types": .array(seen.map { .string($0) })]
    } else {
      switch schedule.build() {
      case .failure(let message): return fail(message.text)
      case .success(let value): start = ["kind": "schedule", "schedule": value]
      }
    }
    var action: Value
    if kind == "skill" {
      guard !skill.isEmpty else { return fail("Choose the skill to run.") }
      action = ["kind": "skill", "skill": .string(skill)]
      let a = args.trimmingCharacters(in: .whitespacesAndNewlines)
      if !a.isEmpty { action["args"] = .string(a) }
    } else {
      let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !t.isEmpty else { return fail(kind == "notify" ? "Write the message to post." : "Write the prompt to run.") }
      guard t.count <= 4000 else { return fail("That is too long (over 4,000 characters).") }
      action = kind == "notify" ? ["kind": "notify", "message": .string(t)] : ["kind": "prompt", "prompt": .string(t)]
    }
    var body: Value = [
      "name": .string(trimmed), "start": start, "action": action, "landing": .string(landing), "report": .string(report),
      "hideInList": .bool(hideInList), "profile": .string(profile), "spaceId": spaceID.isEmpty ? .null : .string(spaceID),
    ]
    if startKind == "schedule" {
      if trigger != nil || !lateness.isEmpty {
        guard let minutes = Int(lateness), minutes >= 1, minutes <= 1440 else { return fail("Lateness is 1 to 1,440 minutes.") }
        body["latenessMinutes"] = .number(Double(minutes))
      }
      body["catchUp"] = .string(catchUp)
      body["overlap"] = .string(overlap)
    }
    busy = true
    defer { busy = false }
    do {
      let result: Value
      if let trigger {
        body["allow"] = .array(allow.map { entry in
          var out: Value = ["tool": entry["tool"]]
          if !entry["destination"].text.isEmpty { out["destination"] = entry["destination"] }
          return out
        })
        result = try await model.api.call("triggers/\(trigger.id.segment)", method: "PATCH", body: body)
      } else {
        body["agentId"] = .string(agentID)
        result = try await model.api.call("triggers", method: "POST", body: body)
      }
      let next = try result["trigger"].decoded(APIModels.Trigger.self)
      saved(next)
      dismiss()
    } catch { self.error = error.localizedDescription }
  }

  private func fail(_ message: String) { error = message }
}

// MARK: - Schedule

private struct ScheduleError: Error {
  let text: String
}

struct ScheduleDraft {
  var kind = "daily"
  /// The moment this Mac's clock shows the chosen time. The run is at that time in `timeZone`.
  var at = Date().addingTimeInterval(3600)
  var times: [String] = ["09:00"]
  var days: Set<String> = []
  var day = "1"
  var everyMinutes = "60"
  var from = "00:00"
  var until = "23:59"
  var timeZone = TimeZone.current.identifier

  static let weekdays = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]

  init() {}

  init(_ s: Value) {
    kind = s["kind"].text
    timeZone = s["timeZone"].text
    if kind == "once" {
      at = ClockTime.date(s["at"].text) ?? Date()
    }
    times = s["times"].list.map(\.text)
    if times.isEmpty { times = ["09:00"] }
    days = Set(s["days"].list.map(\.text))
    day = s["day"].text.isEmpty ? "1" : s["day"].text
    everyMinutes = s["everyMinutes"].text.isEmpty ? "60" : s["everyMinutes"].text
    from = s["from"].text.isEmpty ? "00:00" : s["from"].text
    until = s["until"].text.isEmpty ? "23:59" : s["until"].text
  }

  fileprivate func build() -> Result<Value, ScheduleError> {
    let zone = timeZone.trimmingCharacters(in: .whitespaces)
    guard !zone.isEmpty, TimeZone(identifier: zone) != nil else { return .failure(.init(text: "Enter a time zone, like Asia/Macau.")) }
    let time = /([01]\d|2[0-3]):[0-5]\d/
    let ordered = Self.weekdays.filter { days.contains($0) }
    let dayList: Value? = ordered.isEmpty || ordered.count == 7 ? nil : .array(ordered.map { .string($0) })
    switch kind {
    case "once":
      return .success(["kind": "once", "at": .string(ClockTime.text(at)), "timeZone": .string(zone)])
    case "interval":
      guard let every = Int(everyMinutes), every >= 15, every <= 1440 else {
        return .failure(.init(text: "Repeat every 15 to 1440 minutes."))
      }
      guard from.wholeMatch(of: time) != nil, until.wholeMatch(of: time) != nil else {
        return .failure(.init(text: "Enter the start and end times."))
      }
      guard from < until else { return .failure(.init(text: "The start time must be before the end time.")) }
      var out: Value = ["kind": "interval", "everyMinutes": .number(Double(every)), "timeZone": .string(zone)]
      if from != "00:00" { out["from"] = .string(from) }
      if until != "23:59" { out["until"] = .string(until) }
      if let dayList { out["days"] = dayList }
      return .success(out)
    default:
      let list = Array(Set(times.map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty })).sorted()
      guard !list.isEmpty else { return .failure(.init(text: "Add at least one time.")) }
      guard list.count <= 12 else { return .failure(.init(text: "Use at most 12 times.")) }
      guard list.allSatisfy({ $0.wholeMatch(of: time) != nil }) else {
        return .failure(.init(text: "Enter every time as hours and minutes, like 09:30."))
      }
      let timesValue = Value.array(list.map { .string($0) })
      if kind == "monthly" {
        if day == "last" {
          return .success(["kind": "monthly", "day": "last", "times": timesValue, "timeZone": .string(zone)])
        }
        guard let d = Int(day), d >= 1, d <= 31 else { return .failure(.init(text: "Pick a day from 1 to 31, or the last day.")) }
        return .success(["kind": "monthly", "day": .number(Double(d)), "times": timesValue, "timeZone": .string(zone)])
      }
      var out: Value = ["kind": "daily", "times": timesValue, "timeZone": .string(zone)]
      if let dayList { out["days"] = dayList }
      return .success(out)
    }
  }
}

private struct ScheduleEditor: View {
  @Binding var draft: ScheduleDraft

  var body: some View {
    Picker("Repeats", selection: $draft.kind) {
      Text("Once").tag("once")
      Text("Every day or on some weekdays").tag("daily")
      Text("Once a month").tag("monthly")
      Text("Every few minutes or hours").tag("interval")
    }
    switch draft.kind {
    case "once":
      DatePicker("At", selection: $draft.at)
    case "interval":
      LabeledContent("Every") {
        HStack {
          TextField("Minutes", text: $draft.everyMinutes).labelsHidden().frame(width: 60).multilineTextAlignment(.trailing)
          Text("minutes").foregroundStyle(Ink.support)
        }
      }
      LabeledContent("Between") {
        HStack {
          TextField("From", text: $draft.from, prompt: Text("09:00")).labelsHidden().frame(width: 60)
          Text("and").foregroundStyle(Ink.support)
          TextField("Until", text: $draft.until, prompt: Text("18:00")).labelsHidden().frame(width: 60)
        }
      }
      days
    default:
      if draft.kind == "monthly" {
        Picker("Day", selection: $draft.day) {
          ForEach(1...31, id: \.self) { Text("\($0)").tag(String($0)) }
          Text("Last day").tag("last")
        }
      }
      LabeledContent("Times") {
        TextField(
          "Times", text: Binding(get: { draft.times.joined(separator: ", ") }, set: { draft.times = $0.components(separatedBy: ",").map { $0.trimmingCharacters(in: .whitespaces) } }),
          prompt: Text("09:00, 18:30")
        ).labelsHidden().frame(width: 200).multilineTextAlignment(.trailing)
      }
      if draft.kind == "daily" { days }
    }
    TextField("Time zone", text: $draft.timeZone)
  }

  private var days: some View {
    LabeledContent("On") {
      HStack(spacing: 4) {
        ForEach(ScheduleDraft.weekdays, id: \.self) { day in
          Toggle(String(day.prefix(2)).capitalized, isOn: Binding(
            get: { draft.days.contains(day) },
            set: { if $0 { draft.days.insert(day) } else { draft.days.remove(day) } }))
          .toggleStyle(.button).controlSize(.small)
        }
      }
    }
    .help("No days chosen means every day.")
  }
}
