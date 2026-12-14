import Charts
import SwiftUI

struct UsageChart: View {
  let data: Value
  @State private var metric = "totalProcessed"
  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      HStack {
        VStack(alignment: .leading) {
          Text(
            data["summary"]["tokens"][metric] == .null
              ? "Unreported" : data["summary"]["tokens"][metric].numeric.formatted()
          )
          .font(.title.bold()).monospacedDigit()
          Text("\(data["summary"]["modelCalls"].text) model calls · UTC").foregroundStyle(Ink.support)
        }
        Spacer()
        Picker("Tokens", selection: $metric) {
          ForEach(
            ["totalProcessed", "inputTotal", "outputTotal", "inputCached", "inputUncached", "reasoningOutput"],
            id: \.self
          ) { Text($0.displayName) }
        }.fixedSize()
      }
      let daily = data["daily"].list
      Chart {
        ForEach(daily.indices, id: \.self) { i in
          let amount = daily[i]["usage"]["tokens"][metric]
          if amount != .null {
            BarMark(x: .value("Day", daily[i]["day"].text), y: .value("Tokens", amount.numeric))
              .foregroundStyle(Ink.accent)
          }
        }
      }.chartXAxis(.hidden).frame(height: 150)
      HStack {
        Text(data["from"].text)
        Spacer()
        Text(data["to"].text)
      }.font(.caption)
      if data["summary"]["unknown"][metric].numeric > 0 {
        Text("Some calls did not report this count.").foregroundStyle(Ink.attention)
      }
    }.padding(16).paper()
  }
}

struct ScheduleFields: View {
  @Binding var value: Value
  @State private var time = Date.now
  @State private var initialized = false
  private let weekdays = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]
  private func format(_ pattern: String) -> DateFormatter {
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "en_US_POSIX")
    formatter.dateFormat = pattern
    return formatter
  }
  var body: some View {
    let kind = value["kind"].text
    VStack(alignment: .leading, spacing: 12) {
      Picker("Repeat", selection: Binding(get: { kind }, set: { change($0) })) {
        ForEach(["once", "daily", "monthly", "interval"], id: \.self) { Text($0.displayName) }
      }.pickerStyle(.segmented)
      if kind == "once" {
        DatePicker("Run at", selection: $time)
          .onChange(of: time) { value["at"] = .string(format("yyyy-MM-dd'T'HH:mm").string(from: time)) }
      } else if kind == "interval" {
        Stepper(
          "Every \(value["everyMinutes"].text) minutes",
          value: Binding(
            get: {
              Int(value["everyMinutes"].numeric)
            }, set: { value["everyMinutes"] = .number(Double($0)) }), in: 1...1440)
        HStack {
          ForEach(["from", "until"], id: \.self) { key in
            Text(key.displayName)
            TextField("HH:mm", text: Binding(get: { value[key].text }, set: { value[key] = .string($0) }))
          }
        }
      } else {
        if kind == "monthly" {
          Picker(
            "Day",
            selection: Binding(
              get: { value["day"].text },
              set: { day in
                value["day"] = day == "last" ? "last" : .number(Double(day) ?? 1)
              })
          ) {
            ForEach(1...31, id: \.self) { Text(String($0)).tag(String($0)) }
            Text("Last day").tag("last")
          }
        }
        TextField(
          "Times, separated by commas",
          text: Binding(
            get: {
              value["times"].list.map(\.text).joined(separator: ",")
            },
            set: { raw in
              value["times"] = .array(
                raw.components(separatedBy: ",").map { .string($0.trimmingCharacters(in: .whitespaces)) })
            }))
        Text("Use 24-hour times, such as 09:00,17:30.").font(.caption).foregroundStyle(Ink.support)
      }
      if kind == "daily" || kind == "interval" {
        HStack {
          ForEach(weekdays, id: \.self) { day in
            Toggle(
              day.capitalized,
              isOn: Binding(
                get: { value["days"].list.contains(.string(day)) },
                set: { active in
                  var selected = Set(value["days"].list.map(\.text))
                  if active { selected.insert(day) } else { selected.remove(day) }
                  var fields = value.fields
                  fields["days"] = selected.isEmpty ? nil : .array(weekdays.filter(selected.contains).map(Value.string))
                  value = .object(fields)
                })
            ).toggleStyle(.button)
          }
        }
        if value["days"].list.isEmpty { Text("Every day").font(.caption) }
      }
      Picker("Time zone", selection: Binding(get: { value["timeZone"].text }, set: { value["timeZone"] = .string($0) }))
      {
        ForEach(
          Set(TimeZone.knownTimeZoneIdentifiers + ["UTC", TimeZone.current.identifier, value["timeZone"].text])
            .sorted(), id: \.self
        ) { Text($0) }
      }
    }.onAppear {
      guard !initialized else { return }
      initialized = true
      if value["timeZone"].text.isEmpty {
        change("daily")
      } else if let date = format("yyyy-MM-dd'T'HH:mm").date(from: value["at"].text) {
        time = date
      }
    }
  }

  private func change(_ kind: String) {
    let zone = value["timeZone"].text.isEmpty ? TimeZone.current.identifier : value["timeZone"].text
    var next: Value = ["kind": .string(kind), "timeZone": .string(zone)]
    switch kind {
    case "once":
      time = Date.now.addingTimeInterval(86400)
      next["at"] = .string(format("yyyy-MM-dd'T'HH:mm").string(from: time))
    case "interval":
      next["everyMinutes"] = .number(60)
      next["from"] = "09:00"
      next["until"] = "18:00"
    default:
      next["times"] = .array(["09:00"])
      if kind == "monthly" { next["day"] = .number(1) }
    }
    value = next
  }
}

struct ReferencePicker: View {
  let label: String
  let model: Workspace
  @Binding var value: Value
  @State private var items: [Value] = []
  @State private var manual = false

  var body: some View {
    HStack {
      if manual || items.isEmpty {
        TextField(label, text: Binding(get: { value.text }, set: { value = .string($0) }))
      } else {
        Picker(label, selection: Binding(get: { value.text }, set: { value = .string($0) })) {
          Text("Choose…").tag("")
          ForEach(items, id: \.self) { item in
            let key = item["id"].text.isEmpty ? item.text : item["id"].text
            Text(item.title.isEmpty ? key : item.title).tag(key)
          }
        }
      }
      Button(manual ? "Choose" : "Enter ID", systemImage: manual ? "list.bullet" : "pencil") { manual.toggle() }
        .labelStyle(.iconOnly).help(manual ? "Choose" : "Enter ID")
    }.task(id: label) {
      if label == "Agent Id" {
        items = model.agents.map { ["id": .string($0.id), "name": .string($0.name)] }
        return
      }
      if label == "Session Id" {
        items = model.chats.map { ["id": .string($0.id), "title": .string($0.name)] }
        return
      }
      let mapping = [
        "Space Id": ("spaces", "spaces"), "Page Id": ("knowledge/tree", "pages"),
        "File Id": ("files", "files"), "Model": ("models", "models"), "Skill": ("skills", "skills"),
        "Connector Id": ("connectors", "connectors"), "Trigger Id": ("triggers", "triggers"),
      ]
      guard let pair = mapping[label] else { return }
      if let result = try? await model.api.call(pair.0) { items = result[pair.1].list }
    }
  }
}

struct PackageField: View {
  let archive: Bool
  @Binding var value: Value
  @State private var choosing = false
  @State private var error: String?
  @State private var name: String?
  var body: some View {
    VStack(alignment: .leading) {
      Button(archive ? "Choose ZIP…" : "Choose JSON…", systemImage: "doc.badge.plus") { choosing = true }
      if let name { Text(name).foregroundStyle(Ink.support) }
      if let error { Text(error).foregroundStyle(Ink.error) }
    }
    .fileImporter(isPresented: $choosing, allowedContentTypes: archive ? [.zip] : [.json]) { result in
      do {
        let url = try result.get()
        let access = url.startAccessingSecurityScopedResource()
        defer { if access { url.stopAccessingSecurityScopedResource() } }
        let data = try Data(contentsOf: url)
        if archive {
          value = .string(data.base64EncodedString())
        } else {
          let imported = try JSONDecoder().decode(Value.self, from: data)
          guard !imported.fields.isEmpty else { throw ClientError.server("Choose a JSON object.") }
          value = imported
        }
        error = nil
        name = url.lastPathComponent
      } catch { self.error = error.localizedDescription }
    }
  }
}

struct DeviceCategories: View {
  let model: Workspace
  @State private var data: Value?
  @State private var saving = false
  @State private var error: String?
  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      Text("Notify this Mac about").font(.headline)
      if let data {
        ForEach(data.fields.keys.sorted(), id: \.self) { key in
          Toggle(
            key.displayName,
            isOn: Binding(
              get: { data[key].flag },
              set: { enabled in
                Task {
                  saving = true
                  defer { saving = false }
                  do {
                    var patch: Value = [:]
                    patch[key] = .bool(enabled)
                    self.data = try await model.api.call(
                      "devices/current/notifications", method: "PUT", body: ["categories": patch])["categories"]
                    model.categories = self.data ?? [:]
                    error = nil
                  } catch { self.error = error.localizedDescription }
                }
              })
          ).toggleStyle(.switch).disabled(saving)
        }
      }
      if let error { Text(error).foregroundStyle(Ink.error) }
    }.frame(maxWidth: .infinity, alignment: .leading).padding().paper()
      .task {
        do { data = try await model.api.call("devices/current/notifications")["categories"] } catch {
          self.error = error.localizedDescription
        }
      }
  }
}
