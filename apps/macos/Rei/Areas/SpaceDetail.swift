import SwiftUI

struct SpaceSheet: View {
  let id: String
  let model: Workspace
  @State private var detail: Value?
  @State private var reload = UUID()
  @State private var error: String?
  @Environment(\.dismiss) private var dismiss
  var body: some View {
    VStack {
      Scroller {
        if let detail {
          SpaceContent(detail: detail, model: model) { reload = UUID() }
        } else if let error {
          Text(error).foregroundStyle(Ink.error)
        } else {
          ProgressView()
        }
      }
      Button("Done") { dismiss() }.keyboardShortcut(.cancelAction)
    }.padding().frame(minWidth: 560, idealWidth: 760, minHeight: 420, idealHeight: 600)
      .onChange(of: model.selection) { dismiss() }
      .onChange(of: model.panel) { if model.panel == nil { dismiss() } }
      .task(id: reload) {
        do {
          let current = try await model.api.call("spaces/" + id)["space"]
          detail = current
          if current["space"]["hasUnreadChanges"].flag {
            try await model.api.call("spaces/" + id + "/viewed", method: "POST", body: [:])
          }
        } catch {
          self.error = error.localizedDescription
        }
      }
  }
}

struct SpaceContent: View {
  let detail: Value
  let model: Workspace
  let refresh: () -> Void
  var body: some View {
    let space = detail["space"]
    let surface: Value = [
      "surfaceId": space["id"], "title": space["title"], "revision": space["revision"],
      "state": space["status"] == "archived" ? "frozen" : "idle",
      "message": ["createSurface": ["components": detail["components"], "dataModel": detail["dataModel"]]],
      "fallback": detail["fallback"],
    ]
    if space["viewKind"] == "canvas" {
      CanvasData(detail: detail, model: model, refresh: refresh).id(space["revision"])
    } else {
      SurfaceCard(surface: surface, model: model, space: true, refresh: refresh)
    }
    if !space["pairedSessionId"].text.isEmpty {
      Button("Open paired chat") { model.openChat(space["pairedSessionId"].text) }
    }
  }
}

/// Canvas markup stays inert. Its data uses the same revision checks as native boards.
private struct CanvasData: View {
  let detail: Value
  let model: Workspace
  let refresh: () -> Void
  @State private var editing: String?
  @State private var draft: Value = .null
  @State private var error: String?
  @State private var saving = false

  var body: some View {
    let space = detail["space"]
    let data = detail["dataModel"]
    VStack(alignment: .leading, spacing: 14) {
      Text(space.title).font(.title2.bold())
      Reading(text: detail["fallback"].text, model: model)
      Text("This Canvas uses custom HTML. You can inspect the source and work with its data here. Scripts are inactive.")
        .foregroundStyle(Ink.support)
      if let error { Text(error).foregroundStyle(Ink.error).textSelection(.enabled) }
      ForEach(data.fields.keys.sorted(), id: \.self) { key in
        Divider()
        if editing == key {
          FreeValue(label: key.displayName, value: $draft)
          HStack {
            Button("Cancel") { editing = nil }
            Button("Save") { Task { await save(key, space: space) } }.buttonStyle(.borderedProminent)
          }.disabled(saving)
        } else {
          HStack {
            Text(key.displayName).font(.headline)
            Spacer()
            if space["status"] == "active" && editing == nil {
              Button("Edit") { draft = data[key]; editing = key }
            }
          }
          RecordDetails(value: data[key])
        }
      }
      DisclosureGroup("HTML source") {
        Text(detail["canvasHtml"].text).font(.body.monospaced()).textSelection(.enabled)
      }
    }.padding(20).paper().environment(model)
  }

  private func save(_ key: String, space: Value) async {
    saving = true
    defer { saving = false }
    let path = "/" + key.replacingOccurrences(of: "~", with: "~0").replacingOccurrences(of: "/", with: "~1")
    do {
      try await model.api.call("spaces/" + space["id"].text + "/mutate", method: "POST", body: [
        "requestId": .string(UUID().uuidString), "baseRevision": space["revision"], "op": "set",
        "path": .string(path), "value": draft
      ])
      editing = nil
      refresh()
    } catch { self.error = error.localizedDescription }
  }
}
