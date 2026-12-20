import SwiftUI

/// A Space's detail checked against the contract's SpaceDetail. Its components and data stay as sent, because the
/// surface renderer reads every component field and the generated model keeps only the id and kind.
struct SpaceDetailData {
  let detail: APIModels.SpaceDetail
  let raw: Value
  var space: APIModels.SpaceSummary { detail.space }

  init(_ raw: Value) throws {
    detail = try raw.decoded(APIModels.SpaceDetail.self)
    self.raw = raw
  }
}

struct SpaceSheet: View {
  let id: String
  let model: Workspace
  @State private var detail: SpaceDetailData?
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
          let current = try SpaceDetailData(try await model.api.call("spaces/" + id)["space"])
          detail = current
          if current.space.hasUnreadChanges {
            try await model.api.call("spaces/" + id + "/viewed", method: "POST", body: [:])
          }
        } catch {
          self.error = error.localizedDescription
        }
      }
  }
}

struct SpaceContent: View {
  let detail: SpaceDetailData
  let model: Workspace
  let refresh: () -> Void
  var body: some View {
    let space = detail.space
    let surface: Value = [
      "surfaceId": .string(space.id), "title": .string(space.title), "revision": .number(Double(space.revision)),
      "state": space.status == "archived" ? "frozen" : "idle",
      "message": ["createSurface": ["components": detail.raw["components"], "dataModel": detail.raw["dataModel"]]],
      "fallback": .string(detail.detail.fallback),
    ]
    if space.viewKind == "canvas" {
      CanvasData(detail: detail, model: model, refresh: refresh).id(space.revision)
    } else {
      SurfaceCard(surface: surface, model: model, space: true, refresh: refresh)
    }
    if let paired = space.pairedSessionId, !paired.isEmpty {
      Button("Open paired chat") { model.openChat(paired) }
    }
  }
}

/// Canvas markup stays inert. Its data uses the same revision checks as native boards.
private struct CanvasData: View {
  let detail: SpaceDetailData
  let model: Workspace
  let refresh: () -> Void
  @State private var editing: String?
  @State private var draft: Value = .null
  @State private var error: String?
  @State private var saving = false

  var body: some View {
    let space = detail.space
    let data = detail.raw["dataModel"]
    VStack(alignment: .leading, spacing: 14) {
      Text(space.title).font(.title2.bold())
      Reading(text: detail.detail.fallback, model: model)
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
            if space.status == "active" && editing == nil {
              Button("Edit") { draft = data[key]; editing = key }
            }
          }
          RecordDetails(value: data[key])
        }
      }
      DisclosureGroup("HTML source") {
        Text(detail.detail.canvasHtml ?? "").font(.body.monospaced()).textSelection(.enabled)
      }
    }.padding(20).paper().environment(model)
  }

  private func save(_ key: String, space: APIModels.SpaceSummary) async {
    saving = true
    defer { saving = false }
    let path = "/" + key.replacingOccurrences(of: "~", with: "~0").replacingOccurrences(of: "/", with: "~1")
    do {
      try await model.api.call("spaces/" + space.id + "/mutate", method: "POST", body: [
        "requestId": .string(UUID().uuidString), "baseRevision": .number(Double(space.revision)), "op": "set",
        "path": .string(path), "value": draft
      ])
      editing = nil
      refresh()
    } catch { self.error = error.localizedDescription }
  }
}
