import SwiftUI

struct ToolList: View {
  let group: String?
  let filter: String
  let select: (Operation) -> Void
  var body: some View {
    let tools = Operation.all.filter { op in
      (group == nil || op.group == group || (group == "agents" && op.path == "settings/companion"))
        && (filter.isEmpty || (op.title + " " + op.path).localizedCaseInsensitiveContains(filter))
    }
    ForEach(Set(tools.map(\.group)).sorted(), id: \.self) { category in
      Text(category.displayName).font(.title3.bold()).padding(.top, 12)
      ForEach(tools.filter { $0.group == category }) { op in
        Button {
          select(op)
        } label: {
          HStack(spacing: 12) {
            Image(systemName: op.destructive ? "trash" : op.reading ? "doc.text" : "square.and.pencil")
              .foregroundStyle(op.destructive ? Ink.error : Ink.accent)
            Text(op.title).multilineTextAlignment(.leading)
            Spacer()
            Image(systemName: "chevron.right").foregroundStyle(Ink.support)
          }.padding(14).paper().contentShape(Rectangle())
        }.buttonStyle(.plain)
      }
    }
  }
}

struct ToolPicker: View {
  let group: String?
  let select: (Operation) -> Void
  @State private var filter = ""
  @Environment(\.dismiss) private var dismiss
  var body: some View {
    VStack {
      HStack {
        TextField("Find a tool", text: $filter)
        Button("Done") { dismiss() }.keyboardShortcut(.cancelAction)
      }
      Scroller { LazyVStack(alignment: .leading) { ToolList(group: group, filter: filter, select: select) } }
    }.padding(20).frame(width: 580, height: 460).background(Ink.canvas)
  }
}

struct OperationSheet: View {
  let operation: Operation
  let model: Workspace
  let completed: () -> Void
  @State private var parameters: Value
  @State private var bodyValue: Value
  @State private var result: Value?
  @State private var error: String?
  @State private var callback = ""
  @State private var confirming = false
  @State private var undoID: String?
  @State private var busy = false
  @State private var file: URL?
  @State private var choosing = false
  @Environment(\.dismiss) private var dismiss

  init(operation: Operation, model: Workspace, record: Value, completed: @escaping () -> Void) {
    self.operation = operation
    self.model = model
    self.completed = completed
    var params: Value = [:]
    var body = operation.body?.initial ?? .null
    for parameter in operation.parameters {
      let key = parameter["name"].text
      if key == "baseVersionId", record["current"]["versionId"] != .null {
        params[key] = record["current"]["versionId"]
      } else if key == "id", operation.path.hasPrefix("sessions/"), let id = model.selection {
        params[key] = .string(id)
      } else if record[key] != .null {
        params[key] = record[key]
      } else if parameter["required"].flag {
        params[key] = parameter["schema"].initial
      }
    }
    for key in body.fields.keys {
      if key == "baseVersionId", record["current"]["versionId"] != .null {
        body[key] = record["current"]["versionId"]
      } else if key == "requestId" {
        body[key] = .string(UUID().uuidString)
      } else if record[key] != .null {
        body[key] = record[key]
      } else if key == "agentId" {
        body[key] = .string(model.agentID)
      }
    }
    if operation.path == "skills", operation.method == "POST" { body = ["zip": ""] }
    if operation.path == "plugins/import" { body = ["zip": ""] }
    if operation.path == "memory/lines" { body["doc"] = "profile" }
    if operation.path == "agents", operation.method == "POST" { body["avatar"] = "🤖" }
    if operation.path == "knowledge/pages", operation.method == "POST" { body = ["title": "", "body": ""] }
    _parameters = State(initialValue: params)
    _bodyValue = State(initialValue: body)
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      HStack {
        Text(operation.title).font(.title3.bold()).fixedSize(horizontal: false, vertical: true)
        Spacer()
        Button("Done") { dismiss() }.keyboardShortcut(.cancelAction).disabled(busy)
      }
      Scroller {
        VStack(alignment: .leading, spacing: 16) {
          if !operation.help.isEmpty {
            Text(operation.help).foregroundStyle(Ink.support).textSelection(.enabled)
          }
          if let result {
            let signingIn = operation.path.hasSuffix("/oauth/start") || operation.path.hasSuffix("/oauth/status")
            if !operation.reading && !signingIn { Label("Completed", systemImage: "checkmark.circle") }
            if signingIn, let start = URL(string: result["authorizationUrl"].text), start.scheme == "https", let host = start.host {
              Link("Sign in at " + host, destination: start).font(.headline)
              Text("Complete sign-in in your browser. If the browser leaves you at a return address, paste it here. If it reports success, close this sheet and refresh.")
              SecureField("Full return address", text: $callback)
              Button("Finish sign-in") { Task { await finishSignIn(start) } }
                .buttonStyle(.borderedProminent).disabled(callback.isEmpty || busy)
            } else if operation.path == "memory/lines/{id}/changes" {
              ForEach(result["changes"].list.reversed(), id: \.self) { change in
                VStack(alignment: .leading, spacing: 8) {
                  Text(change["op"].text.displayName).font(.headline)
                  if change["before"] != .null {
                    Text(change["before"].text).strikethrough().foregroundStyle(Ink.support)
                  }
                  if change["after"] != .null { Text(change["after"].text) }
                  if change["undoable"].flag {
                    Button("Undo change", systemImage: "arrow.uturn.backward") {
                      undoID = change["id"].text
                    }.disabled(busy)
                  }
                  Divider()
                }.textSelection(.enabled)
              }
            } else {
              RecordDetails(value: result)
            }
          } else {
            ForEach(operation.parameters.indices, id: \.self) { i in
              let p = operation.parameters[i]
              let key = p["name"].text
              if p["required"].flag || parameters.fields[key] != nil {
                Fields(label: key.displayName, schema: p["schema"], value: $parameters[key])
              } else {
                Button(key.displayName, systemImage: "plus.circle") { parameters[key] = p["schema"].initial }
                  .buttonStyle(.borderless)
              }
            }
            if let schema = operation.body {
              Fields(label: "", schema: schema, value: $bodyValue)
            }
            if operation.file {
              Button(file?.lastPathComponent ?? "Choose file…", systemImage: "paperclip") { choosing = true }
            }
          }
        }.padding(16).paper()
      }
      if let error { Text(error).foregroundStyle(Ink.error).textSelection(.enabled) }
      HStack {
        if busy { ProgressView().controlSize(.small) }
        Spacer()
        if result != nil {
          Button("Back") { result = nil }
        } else {
          Button(operation.action) {
            if operation.reading { Task { await run() } } else { confirming = true }
          }.buttonStyle(.borderedProminent).disabled(busy || (operation.file && file == nil))
        }
      }
    }
    .padding(20).frame(minWidth: 520, idealWidth: 640, minHeight: 400, idealHeight: 580)
    .background(Ink.canvas).environment(model).interactiveDismissDisabled(busy)
    .fileImporter(isPresented: $choosing, allowedContentTypes: [.data]) { choice in
      do { file = try choice.get() } catch { self.error = error.localizedDescription }
    }
    .alert(
      "Undo this memory change?", isPresented: Binding(get: { undoID != nil }, set: { if !$0 { undoID = nil } }),
      presenting: undoID
    ) { change in
      Button("Cancel", role: .cancel) {}
      Button("Undo") {
        Task {
          busy = true
          do {
            try await model.api.call("memory/changes/" + change + "/undo", method: "POST", body: [:])
            completed()
            busy = false
            await run()
          } catch {
            self.error = error.localizedDescription
            busy = false
          }
        }
      }
    }
    .alert(operation.title, isPresented: $confirming) {
      Button("Cancel", role: .cancel) {}
      Button(operation.action, role: operation.destructive ? .destructive : nil) { Task { await run() } }
    } message: {
      Text(
        operation.method == "DELETE"
          ? "This removes the selected item and may be permanent."
          : "Apply this change on \(model.api.origin.host() ?? "Rei")?")
    }
    .task {
      if operation.reading && !operation.binary
        && operation.parameters.allSatisfy({ !$0["required"].flag || !parameters[$0["name"].text].text.isEmpty })
      {
        await run()
      }
    }
  }

  private func finishSignIn(_ start: URL) async {
    guard !busy else { return }
    busy = true
    defer { busy = false }
    do {
      let connector = operation.path.hasPrefix("connectors/")
      let body = try SignInReturn.payload(start: start, address: callback, connector: connector)
      let path = connector ? "connectors/oauth/finish" : "providers/openai/oauth/callback"
      try await model.api.call(path, method: "POST", body: body)
      callback = ""
      error = nil
      result = "Signed in"
      completed()
    } catch { self.error = error.localizedDescription }
  }

  private func run() async {
    guard !busy else { return }
    busy = true
    error = nil
    defer { busy = false }
    do {
      let (path, query) = try operation.target(parameters)
      if operation.binary {
        let save = NSSavePanel()
        save.nameFieldStringValue = operation.label + (operation.path.hasSuffix("/export") ? ".zip" : "")
        guard save.runModal() == .OK, let url = save.url else { return }
        try await model.api.download(path, to: url, query: query)
        result = "Saved"
      } else {
        let body: Value? = operation.body != nil ? bodyValue : operation.reading || operation.file ? nil : [:]
        result = try await model.api.call(path, method: operation.method, body: body, query: query, file: file)
      }
      if !operation.reading { completed() }
    } catch { self.error = error.localizedDescription }
  }
}

struct KnowledgeEditor: View {
  let id: String
  let model: Workspace
  var anchor: String?
  let completed: () -> Void
  @Environment(\.dismiss) private var dismiss
  @State private var title = ""
  @State private var text = ""
  @State private var revision: Value?
  @State private var metadata: Value = [:]
  @State private var edit = false
  @State private var saving = false
  @State private var error: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      HStack {
        Button("Close") { dismiss() }.keyboardShortcut(.cancelAction)
        Spacer()
        if edit {
          Button("Save") { Task { await save() } }.keyboardShortcut("s").disabled(saving)
        } else {
          Button("Edit", systemImage: "pencil") { edit = true }.disabled(revision == nil)
        }
      }
      if let error { Text(error).foregroundStyle(Ink.error) }
      if edit {
        TextField("Title", text: $title).font(.title.bold())
        TextEditor(text: $text).font(.system(size: 16)).padding().paper()
      } else {
        ScrollViewReader { reader in
          Scroller {
            VStack(alignment: .leading, spacing: 18) {
              Text(title).font(.largeTitle.bold())
              Reading(
                text: text, model: model,
                tick: { index, done in
                  Task {
                    do {
                      let patch: Value = ["task": ["index": .number(Double(index)), "done": .bool(done)]]
                      let updated = try await model.api.call("knowledge/pages/" + id, method: "PATCH", body: patch)
                      text = updated["body"].text
                      revision = updated["page"]["revision"]
                      completed()
                    } catch { self.error = error.localizedDescription }
                  }
                })
              DisclosureGroup("Revisions and links") { RecordDetails(value: metadata) }
            }.frame(maxWidth: .infinity, alignment: .leading)
          }.onChange(of: revision, initial: true) {
            if let anchor, revision != nil { reader.scrollTo(anchor, anchor: .top) }
          }
        }
      }
    }.padding(24).frame(minWidth: 580, idealWidth: 760, minHeight: 420, idealHeight: 640).background(Ink.canvas)
      .task {
        do {
          let result = try await model.api.call("knowledge/pages/" + id)
          title = result["page"]["title"].text
          revision = result["page"]["revision"]
          text = result["body"].text
          metadata = result
          metadata["body"] = .null
        } catch { self.error = error.localizedDescription }
      }
  }

  private func save() async {
    guard let revision else { return }
    saving = true
    defer { saving = false }
    do {
      try await model.api.call(
        "knowledge/pages/" + id, method: "PUT",
        body: ["baseRevision": revision, "title": .string(title), "body": .string(text)])
      completed()
      dismiss()
    } catch { self.error = error.localizedDescription }
  }
}
