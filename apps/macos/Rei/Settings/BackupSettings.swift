import SwiftUI

/// Settings > Backups: the encrypted repository, the daily schedule and how long copies are kept, and past runs.
struct BackupSettings: View {
  let model: Workspace
  @State private var settings: Value?
  @State private var loadError: String?
  @State private var error: String?
  @State private var busy = false
  @State private var tab = "schedule"
  @State private var time = Date()
  @State private var daily = ""
  @State private var weekly = ""
  @State private var monthly = ""
  @State private var phase: SaveStatus.Phase = .idle
  @State private var password: String?
  @State private var confirmed = false
  @State private var connecting = false
  @State private var connectPassword = ""
  @State private var forgetting = false

  var body: some View {
    Group {
      if let settings {
        if !settings["available"].flag {
          SettingsPage(title: "Backups") {
            Section {
              Text(
                "Backups are not set up for this installation. Choose a folder for them by setting REI_BACKUP_DIR in the stack’s .env file, then redeploy."
              ).foregroundStyle(Ink.support)
            }
          }
        } else {
          page(settings)
        }
      } else if let loadError {
        FailureState(message: loadError) { Task { await load() } }
      } else {
        ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
      }
    }
    .background(Ink.canvas)
    .task { await load() }
    .task(id: settings?["running"].flag == true) {
      guard settings?["running"].flag == true else { return }
      while !Task.isCancelled {
        try? await Task.sleep(for: .seconds(2))
        if let next = try? await model.api.call("settings/backups") { settings = next }
        if settings?["running"].flag != true { return }
      }
    }
    .sheet(isPresented: Binding(get: { password != nil }, set: { if !$0 { password = nil } })) { passwordSheet }
    .sheet(isPresented: $connecting) { connectSheet }
    .alert("Forget this repository?", isPresented: $forgetting) {
      Button("Keep It", role: .cancel) {}
      Button("Forget", role: .destructive) {
        Task { await act { try await model.api.call("settings/backups/repository", method: "DELETE") } }
      }
    } message: {
      Text(
        "Rei stops backing up and forgets the password. The backups stay in the folder, and you can connect to them again with the password."
      )
    }
  }

  @ViewBuilder private func page(_ settings: Value) -> some View {
    let ready = settings["repository"] == "ready"
    VStack(spacing: 0) {
      Form {
        Section {
          VStack(alignment: .leading, spacing: 4) {
            HStack {
              Text("Backups").font(.title2.bold())
              Spacer()
              if ready {
                Button(settings["running"].flag ? "Backing Up…" : "Run Now") {
                  Task { await act { try await model.api.call("settings/backups/run", method: "POST", body: [:]) } }
                }.disabled(busy || settings["running"].flag)
              }
            }
            Text("A daily encrypted copy of Rei’s data on the computer that runs it.").foregroundStyle(Ink.support)
          }.listRowBackground(Color.clear).listRowInsets(EdgeInsets(top: 0, leading: 0, bottom: 4, trailing: 0))
        }
        if let error { Section { InlineError(message: error) } }
        if settings["stale"].flag {
          Section {
            Label(
              "The last backup that worked was more than a day and a half ago. Check the history.",
              systemImage: "exclamationmark.triangle"
            ).foregroundStyle(Ink.attention)
          }
        }
        Section {
          if ready {
            LabeledContent("Repository") {
              Text(
                "\(Int(settings["snapshots"].numeric)) \(settings["snapshots"].numeric == 1 ? "backup" : "backups")"
                  + (settings["repositoryBytes"] == .null ? "" : ", " + Format.bytes(settings["repositoryBytes"].numeric)))
            }
            Button("Forget Repository…", role: .destructive) { forgetting = true }.disabled(busy)
          } else {
            HStack {
              Button("Create Repository") { Task { await startCreate() } }.buttonStyle(.borderedProminent)
              Button("Connect Existing…") { connecting = true }
            }.disabled(busy)
          }
        } header: {
          Text("Repository")
        } footer: {
          Text(
            "A folder on the computer that runs Rei (\(settings["path"].text)), encrypted with a password only you keep. Rei writes to it; it cannot read anything else on that computer."
          ).foregroundStyle(Ink.support)
        }
        if ready {
          Section {
            Picker("Show", selection: $tab) {
              Text("Schedule").tag("schedule")
              Text("History (\(settings["history"].list.count))").tag("history")
            }.pickerStyle(.segmented).labelsHidden()
          }
          if tab == "schedule" { schedule(settings) } else { history(settings) }
        }
      }
      .formStyle(.grouped).scrollContentBackground(.hidden)
    }
  }

  @ViewBuilder private func schedule(_ settings: Value) -> some View {
    let numbers = [daily, weekly, monthly]
    let numbersOK = numbers.allSatisfy { Int($0).map { $0 >= 0 && $0 <= 999 } ?? false }
    let retentionOK = numbersOK && numbers.compactMap(Int.init).reduce(0, +) >= 1
    Section {
      Toggle(
        isOn: Binding(
          get: { settings["enabled"].flag },
          set: { on in Task { await act { try await model.api.call("settings/backups", method: "PUT", body: ["enabled": .bool(on)]) } } })
      ) {
        Text("Back up every day")
        Text(
          settings["enabled"].flag && settings["nextRunAt"] != .null
            ? "Next backup \(Format.dateTime(settings["nextRunAt"].numeric)) (\(settings["timeZone"].text))."
            : "Off. Rei backs up only when you press Run Now.")
      }.disabled(busy)
      DatePicker("Time", selection: $time, displayedComponents: .hourAndMinute).disabled(phase == .saving)
      LabeledContent("Keep") {
        HStack(spacing: 6) {
          retention("Daily", $daily)
          retention("Weekly", $weekly)
          retention("Monthly", $monthly)
        }
      }.disabled(phase == .saving)
      HStack {
        SaveStatus(phase: phase)
        Spacer()
        Button("Save") { Task { await save() } }.disabled(busy || !retentionOK || !dirty(settings))
      }
    } header: {
      Text("Schedule")
    } footer: {
      VStack(alignment: .leading, spacing: 4) {
        Text(
          "Rei keeps the newest backup of each of that many days, weeks and months. Time is in \(settings["timeZone"].text)."
        )
        if !retentionOK { Text("Use whole numbers from 0 to 999, and keep at least one backup.").foregroundStyle(Ink.error) }
      }.foregroundStyle(Ink.support)
    }
  }

  private func retention(_ label: String, _ value: Binding<String>) -> some View {
    HStack(spacing: 4) {
      TextField(label, text: value).labelsHidden().frame(width: 48).multilineTextAlignment(.trailing).monospacedDigit()
      Text(label.lowercased()).foregroundStyle(Ink.support)
    }
  }

  @ViewBuilder private func history(_ settings: Value) -> some View {
    Section("History") {
      if settings["history"].list.isEmpty {
        Text("No backup has run yet.").foregroundStyle(Ink.support)
      }
      ForEach(settings["history"].list, key: "id") { run in
        VStack(alignment: .leading, spacing: 3) {
          HStack(spacing: 10) {
            Text(Format.dateTime(run["startedAt"].numeric)).monospacedDigit()
            Badge(
              text: run["status"] == "running" ? "Running…" : run["status"] == "ok" ? "Done" : "Failed",
              tone: run["status"] == "failed" ? .error : .neutral)
            Text(run["trigger"] == "manual" ? "Started by you" : "Scheduled").foregroundStyle(Ink.support)
            if run["status"] == "ok" && run["bytesAdded"] != .null {
              Text(Format.bytes(run["bytesAdded"].numeric) + " added").foregroundStyle(Ink.support)
            }
            if !run["maintenance"].text.isEmpty { Text(run["maintenance"].text).foregroundStyle(Ink.support) }
          }
          if !run["error"].text.isEmpty {
            Text(run["error"].text).font(.caption).foregroundStyle(Ink.error).textSelection(.enabled)
          }
        }
      }
    }
  }

  private var passwordSheet: some View {
    VStack(alignment: .leading, spacing: 14) {
      Text("Save this password").font(.title2.bold())
      Text(
        "It encrypts every backup. Rei shows it only now and cannot recover it: without it the backups cannot be opened. Keep it in your password manager."
      ).foregroundStyle(Ink.support).fixedSize(horizontal: false, vertical: true)
      HStack {
        Text(password ?? "").font(.system(.body, design: .monospaced)).textSelection(.enabled)
        Spacer()
        ChatCopyButton(text: password ?? "", label: "Copy password")
      }.padding(10).background(Ink.inset, in: RoundedRectangle(cornerRadius: 8))
      Toggle("I saved this password", isOn: $confirmed)
      InlineError(message: error)
      HStack {
        Spacer()
        Button("Cancel") { password = nil }.keyboardShortcut(.cancelAction)
        Button("Create Repository") {
          Task {
            await act {
              try await model.api.call(
                "settings/backups/repository", method: "POST", body: ["mode": "create", "confirmed": .bool(true)])
            }
            if error == nil { password = nil }
          }
        }.buttonStyle(.borderedProminent).disabled(!confirmed || busy)
      }
    }.padding(24).frame(width: 480)
  }

  private var connectSheet: some View {
    VStack(alignment: .leading, spacing: 14) {
      Text("Connect an existing repository").font(.title2.bold())
      Text("The folder already holds a repository from an earlier Rei. Enter the password it was made with.")
        .foregroundStyle(Ink.support)
      SecureField("Repository password", text: $connectPassword).textFieldStyle(.roundedBorder)
      InlineError(message: error)
      HStack {
        Spacer()
        Button("Cancel") {
          connecting = false
          connectPassword = ""
        }.keyboardShortcut(.cancelAction)
        Button("Connect") {
          Task {
            await act {
              try await model.api.call(
                "settings/backups/repository", method: "POST",
                body: ["mode": "connect", "password": .string(connectPassword)])
            }
            if error == nil {
              connecting = false
              connectPassword = ""
            }
          }
        }.buttonStyle(.borderedProminent).keyboardShortcut(.defaultAction).disabled(connectPassword.isEmpty || busy)
      }
    }.padding(24).frame(width: 460)
  }

  // MARK: Actions

  private static let clock: DateFormatter = {
    let f = DateFormatter()
    f.locale = Locale(identifier: "en_US_POSIX")
    f.dateFormat = "HH:mm"
    return f
  }()

  private func dirty(_ settings: Value) -> Bool {
    Self.clock.string(from: time) != settings["time"].text || daily != settings["retention"]["daily"].text
      || weekly != settings["retention"]["weekly"].text || monthly != settings["retention"]["monthly"].text
  }

  /// Takes the server's answer. A time or number that is not saved yet stays, unless this answers its save.
  private func accept(_ next: Value, saved: Bool = false) {
    let unsaved = !saved && settings.map(dirty) == true
    settings = next
    guard !unsaved else { return }
    time = Self.clock.date(from: next["time"].text) ?? Date()
    daily = next["retention"]["daily"].text
    weekly = next["retention"]["weekly"].text
    monthly = next["retention"]["monthly"].text
  }

  private func load() async {
    do {
      accept(try await model.api.call("settings/backups"))
      loadError = nil
    } catch { if !Task.isCancelled { loadError = error.localizedDescription } }
  }

  private func act(saved: Bool = false, _ work: () async throws -> Value) async {
    guard !busy else { return }
    busy = true
    error = nil
    defer { busy = false }
    do { accept(try await work(), saved: saved) } catch { self.error = error.localizedDescription }
  }

  private func save() async {
    guard !busy else { return }
    phase = .saving
    await act(saved: true) {
      try await model.api.call(
        "settings/backups", method: "PUT",
        body: [
          "time": .string(Self.clock.string(from: time)),
          "retention": [
            "daily": .number(Double(daily) ?? 0), "weekly": .number(Double(weekly) ?? 0),
            "monthly": .number(Double(monthly) ?? 0),
          ],
        ])
    }
    phase = error.map { .failed($0) } ?? .saved
  }

  private func startCreate() async {
    busy = true
    defer { busy = false }
    do {
      let made = try await model.api.call("settings/backups/password", method: "POST", body: [:])
      confirmed = false
      password = made["password"].text
    } catch { self.error = error.localizedDescription }
  }
}
