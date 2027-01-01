import SwiftUI

// Draws a surface: an A2UI v1.0 createSurface message in Rei's catalog (see web `components/surface/SurfaceView.tsx`).
// The engine walks the component tree from `root`, resolves bindings against a local copy of the data model, runs input
// checks locally and posts an action when a button is pressed or a form is submitted. In a Space, bound checkboxes,
// board moves and `rei:mutate` buttons change the Space directly at its current revision.

/// What a surface needs from the chat or Space it is in. Without handlers a surface draws read-only.
struct SurfaceHost {
  /// A direct data change on a Space: `{op, path, value?, clearPath?}`. Throws the error to show.
  var mutate: (@MainActor (Value) async throws -> Void)?
  /// Posts an A2UI action request: `{requestId, revision, dataModel, action}`.
  var send: (@MainActor (Value) async throws -> Void)?
}

/// A link a surface asks the app to open: a Library file, a Knowledge page or a Space.
struct SurfaceLink: Identifiable, Hashable {
  enum Kind: Hashable { case file(version: String?), page(anchor: String?) }
  let id: String
  let kind: Kind

  /// Parses `file:<id>[@<version>]`, `page:<id>[#anchor]` and `space:<id>`; Spaces open in the Spaces area.
  @MainActor static func open(_ address: String, model: Workspace) -> SurfaceLink? {
    let raw = address.trimmingCharacters(in: .whitespacesAndNewlines)
    if let m = raw.wholeMatch(of: /file:([A-Za-z0-9_-]+)(?:@([A-Za-z0-9_-]+))?/) {
      return SurfaceLink(id: String(m.output.1), kind: .file(version: m.output.2.map(String.init)))
    }
    if let m = raw.wholeMatch(of: /page:([A-Za-z0-9_-]+)(?:#(.+))?/) {
      return SurfaceLink(id: String(m.output.1), kind: .page(anchor: m.output.2.map(String.init)))
    }
    if let m = raw.wholeMatch(of: /space:([A-Za-z0-9_-]+)/) {
      SpaceRoute.open(String(m.output.1), model: model)
    }
    return nil
  }
}

struct SurfaceCard: View {
  let surface: Value
  let model: Workspace
  var space = false
  var refresh: (() -> Void)?
  /// Handlers from the Space or chat that holds the surface. When nil, the card posts to the server itself.
  var host: SurfaceHost? = nil
  var hideHeader = false
  @State private var engine: SurfaceEngine?
  @State private var detail: Value?
  @State private var error: String?
  @State private var link: SurfaceLink?

  var body: some View {
    let message = surface["message"]["createSurface"]
    VStack(alignment: .leading, spacing: 12) {
      if !hideHeader {
        HStack(spacing: 8) {
          Text(surface["title"].text).font(.title3.bold())
          if surface["state"] == "frozen" {
            Badge(text: "Copy", systemImage: "arrow.triangle.branch").help(
              "A copy from the chat this one was branched from. It can’t be used here.")
          } else if surface["state"] == "removed" {
            Badge(text: "Removed", systemImage: "minus").help("The agent removed this surface.")
          } else if surface["state"] == "live" {
            Badge(text: "Live", tone: .accent, systemImage: "dot.radiowaves.left.and.right")
          }
          Spacer()
          if !space {
            IconButton("Inspect surface", systemImage: "info.circle") {
              Task {
                do { detail = try await model.api.call(path) } catch { self.error = error.localizedDescription }
              }
            }
          }
        }
      }
      if message["components"].list.isEmpty || surface["state"] == "removed" {
        Text(surface["fallback"].text).textSelection(.enabled).foregroundStyle(Ink.support)
      } else if let engine {
        SurfaceNode(engine: engine, id: "root")
        if !hideHeader {
          DisclosureGroup("Text version") {
            Text(surface["fallback"].text).textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading)
          }.foregroundStyle(Ink.support)
        }
      }
      InlineError(message: error)
    }
    .padding(hideHeader ? 0 : 16)
    .modifier(SurfacePaper(enabled: !hideHeader))
    .frame(maxWidth: .infinity, alignment: .leading)
    .onChange(of: surface["revision"], initial: true) { rebuild() }
    .onChange(of: surface["state"]) { rebuild() }
    .sheet(isPresented: Binding(get: { detail != nil }, set: { if !$0 { detail = nil } })) {
      VStack {
        Scroller { RecordDetails(value: detail ?? .null) }
        Button("Done") { detail = nil }.keyboardShortcut(.cancelAction)
      }.padding(20).frame(width: 560, height: 450)
    }
    .sheet(item: $link) { SurfaceLinkSheet(link: $0, model: model) }
  }

  private func rebuild() {
    let message = surface["message"]["createSurface"]
    let resolved = host ?? fallbackHost
    let next = SurfaceEngine(
      surface: surface, data: message["dataModel"] == .null ? [:] : message["dataModel"], host: resolved,
      model: model, open: { address in link = SurfaceLink.open(address, model: model) })
    if let engine { next.keepInput(of: engine) }
    engine = next
    error = nil
  }

  private var path: String {
    if space { return "spaces/" + surface["surfaceId"].text.segment }
    return "sessions/" + surface["sessionId"].text.segment + "/surfaces/" + surface["surfaceId"].text.segment
  }

  /// Posts straight to the server: a chat surface's actions, or a Space shown without its own handlers.
  private var fallbackHost: SurfaceHost {
    let path = path
    let api = model.api
    let model = model
    let refresh = refresh
    let space = space
    let revision = surface["revision"]
    var host = SurfaceHost()
    host.send = { request in
      let result = try await api.call(path + "/actions", method: "POST", body: request)
      refresh?()
      if space && !result["sessionId"].text.isEmpty { model.openChat(result["sessionId"].text) }
    }
    if space {
      host.mutate = { op in
        var body = op
        body["requestId"] = .string(UUID().uuidString)
        body["baseRevision"] = revision
        _ = try await api.call(path + "/mutate", method: "POST", body: body)
        refresh?()
      }
    }
    return host
  }
}

private struct SurfacePaper: ViewModifier {
  let enabled: Bool
  func body(content: Content) -> some View {
    if enabled { content.paper() } else { content }
  }
}

/// The live state of one drawn surface revision: the local data copy, which inputs show their checks, and the handlers.
@MainActor @Observable
final class SurfaceEngine {
  let surface: Value
  let byId: [String: Value]
  /// The data as the server sent it, and as it shows with what the reader typed.
  private let base: Value
  var data: Value
  /// What the reader typed and has not sent, by path.
  private var inputs: [String: LocalInput] = [:]
  /// Inputs whose check messages show: touched by the reader, or revealed by Next or Submit.
  var shown: Set<String> = []
  let host: SurfaceHost
  let model: Workspace?
  let open: @MainActor (String) -> Void

  init(
    surface: Value, data: Value, host: SurfaceHost, model: Workspace?, open: @escaping @MainActor (String) -> Void
  ) {
    self.surface = surface
    self.model = model
    base = data
    self.data = data
    self.host = host
    self.open = open
    var byId: [String: Value] = [:]
    for component in surface["message"]["createSurface"]["components"].list { byId[component["id"].text] = component }
    self.byId = byId
  }

  var interactive: Bool {
    (host.send != nil || host.mutate != nil) && ["idle", "live", ""].contains(surface["state"].text)
  }

  /// A reader's own input: it stays through later revisions until it is sent or someone else changes that value.
  func set(_ path: String, _ value: Value, input: LocalInput) {
    data.write(path, value: value)
    inputs[path] = input
  }

  /// The reader's input at `path` was sent.
  func sent(_ path: String) { inputs = LocalInput.without(inputs, sent: [path]) }

  /// Carries the unsent input of the revision shown before over to this one.
  func keepInput(of older: SurfaceEngine) {
    guard older.surface["surfaceId"] == surface["surfaceId"] else { return }
    (data, inputs) = LocalInput.kept(
      older.inputs, shown: older.data, before: older.base, after: base, components: byId)
    shown = older.shown.intersection(inputs.values.flatMap { [$0.key, $0.component] })
  }

  /// Sends a button's or form's event: a direct Space change for `rei:mutate`, otherwise an A2UI action.
  func send(source: String, event: Value, scope: String?, index: Int?) async throws {
    let now = data
    let name = event["name"].text
    // What goes along counts as sent, before the answer brings a new revision; a send that fails takes that back.
    let unsent = inputs
    let paths = LocalInput.sentPaths(event["context"], scope: scope)
    inputs = LocalInput.without(inputs, sent: paths)
    do { try await deliver(source: source, event: event, name: name, now: now, scope: scope, index: index) } catch {
      inputs.merge(unsent) { typed, _ in typed }
      throw error
    }
  }

  private func deliver(
    source: String, event: Value, name: String, now: Value, scope: String?, index: Int?
  ) async throws {
    if name == "rei:mutate", let mutate = host.mutate {
      let raw = event["context"]
      var op: Value = ["op": now.dynamic(raw["op"], scope: scope, index: index)]
      let rawPath = now.dynamic(raw["path"], scope: scope, index: index)
      op["path"] = .string(Value.absolute(rawPath.plain, scope: scope))
      if raw.fields["value"] != nil { op["value"] = now.resolve(raw["value"], scope: scope ?? "", index: index) }
      if raw.fields["clearPath"] != nil {
        let clear = now.dynamic(raw["clearPath"], scope: scope, index: index).plain
        if !clear.isEmpty { op["clearPath"] = .string(Value.absolute(clear, scope: scope)) }
      }
      try await mutate(op)
      return
    }
    guard let send = host.send else { return }
    var action: Value = [
      "name": .string(name), "surfaceId": surface["surfaceId"], "sourceComponentId": .string(source),
      "timestamp": .string(Date().ISO8601Format()),
      "context": now.context(event["context"], scope: scope, index: index),
    ]
    if event.fields["userMessage"] != nil {
      let text = now.text(event["userMessage"], scope: scope, index: index)
      if !text.isEmpty { action["userMessage"] = .string(text) }
    }
    try await send([
      "requestId": .string(UUID().uuidString), "revision": surface["revision"], "dataModel": now,
      "action": ["version": "1.0", "action": action],
    ])
  }

  /// Components in a subtree, the root first (templates are walked once, without their items).
  func subtree(_ root: String) -> [Value] {
    var out: [Value] = []
    var seen = Set<String>()
    var stack = [root]
    while let id = stack.popLast() {
      guard seen.insert(id).inserted, let c = byId[id] else { continue }
      out.append(c)
      var refs: [String] = []
      if c["children"].isArray { refs += c["children"].list.map(\.text) }
      if case .string(let template) = c["children"]["componentId"] { refs.append(template) }
      if case .string(let child) = c["child"] { refs.append(child) }
      for key in ["tabs", "steps"] { refs += c[key].list.compactMap { $0["child"].text.isEmpty ? nil : $0["child"].text } }
      stack += refs.reversed()
    }
    return out
  }
}

/// Turns a thrown error into the line a surface shows.
func surfaceError(_ error: Error) -> String {
  let message = error.localizedDescription
  if message.localizedCaseInsensitiveContains("stale") || message.localizedCaseInsensitiveContains("revision") {
    return "This changed since you saw it. Check the latest version and try again."
  }
  return message
}

struct SurfaceNode: View {
  let engine: SurfaceEngine
  let id: String
  var scope: String? = nil
  var index: Int? = nil
  var depth = 0

  private static let icons = [
    "check": "checkmark.circle", "close": "xmark", "search": "magnifyingglass", "info": "info.circle",
    "warning": "exclamationmark.triangle", "error": "exclamationmark.octagon", "settings": "gearshape",
    "home": "house", "calendarToday": "calendar", "event": "clock", "locationOn": "mappin", "place": "mappin",
    "mail": "envelope", "send": "paperplane", "add": "plus", "delete": "trash", "edit": "pencil",
    "download": "arrow.down.circle", "upload": "arrow.up.circle", "share": "square.and.arrow.up", "image": "photo",
    "photo": "photo", "lock": "lock", "lockOpen": "lock.open", "star": "star", "favorite": "heart",
    "help": "questionmark.circle", "arrowBack": "arrow.left", "arrowForward": "arrow.right",
    "refresh": "arrow.clockwise", "notifications": "bell",
  ]

  var body: some View {
    if depth <= 40, let c = engine.byId[id] {
      let weighted: Bool = if case .number = c["weight"] { true } else { false }
      node(c).frame(maxWidth: weighted ? .infinity : nil, alignment: .leading)
    }
  }

  private func child(_ id: Value) -> SurfaceNode {
    SurfaceNode(engine: engine, id: id.text, scope: scope, index: index, depth: depth + 1)
  }

  private func text(_ value: Value) -> String { engine.data.text(value, scope: scope, index: index) }
  private func list(_ value: Value) -> [Value] { engine.data.dynamic(value, scope: scope, index: index).list }

  @ViewBuilder private func node(_ c: Value) -> some View {
    switch c["component"].text {
    case "Text":
      if c["variant"] == "caption" {
        Text(text(c["text"])).font(.callout).foregroundStyle(Ink.support).textSelection(.enabled)
      } else {
        SurfaceMarkdown(text: text(c["text"]), engine: engine)
      }
    case "Markdown": SurfaceMarkdown(text: text(c["text"]), engine: engine)
    case "Image":
      SurfaceImage(
        item: ["url": .string(text(c["url"])), "description": .string(text(c["description"]))],
        model: engine.model, maxHeight: c["variant"] == "icon" ? 32 : c["variant"] == "avatar" ? 56 : 320)
    case "Icon":
      if let symbol = Self.icons[text(c["name"])] {
        Image(systemName: symbol).font(.title2).foregroundStyle(Ink.accent).accessibilityLabel(text(c["name"]))
      }
    case "Row", "Column", "List":
      SurfaceStack(engine: engine, c: c, scope: scope, index: index, depth: depth)
    case "Card": child(c["child"]).padding(14).frame(maxWidth: .infinity, alignment: .leading).paper(Ink.inset)
    case "Tabs": SurfaceTabs(engine: engine, c: c, scope: scope, index: index, depth: depth)
    case "Divider":
      if c["axis"] == "vertical" { Divider().frame(height: 24) } else { Divider() }
    case "Button": SurfaceButton(engine: engine, c: c, scope: scope, index: index, depth: depth)
    case "TextField", "CheckBox", "ChoicePicker", "Slider", "DateTimeInput":
      SurfaceInput(engine: engine, c: c, scope: scope, index: index)
    case "Table":
      SurfaceTable(
        title: text(c["title"]), columns: c["columns"].list, rows: list(c["rows"]), caption: text(c["caption"]),
        sortable: c["sortable"].flag, filterable: c["filterable"].flag,
        pageSize: { if case .number(let n) = c["pageSize"], n >= 1 { Int(n) } else { nil } }())
    case "Chart":
      SurfaceChart(
        title: text(c["title"]), variant: c["variant"].text.isEmpty ? "bar" : c["variant"].text,
        labels: list(c["labels"]).map(\.plain), series: list(c["series"]).filter { $0["values"].isArray },
        unit: c["unit"].text)
    case "Map": SurfaceMap(title: text(c["title"]), places: list(c["places"]))
    case "Timeline": SurfaceTimeline(title: text(c["title"]), items: list(c["items"]))
    case "Gallery": SurfaceGallery(title: text(c["title"]), images: list(c["images"]), engine: engine)
    case "Links": SurfaceLinks(title: text(c["title"]), links: list(c["links"]), engine: engine)
    case "Progress":
      SurfaceProgress(
        variant: c["variant"].text, value: engine.data.dynamic(c["value"], scope: scope, index: index),
        label: text(c["label"]), status: text(c["status"]))
    case "Steps":
      if c["variant"] == "checklist" {
        SurfaceChecklist(title: text(c["title"]), items: list(c["items"]))
      } else {
        SurfaceStepsForm(engine: engine, c: c, scope: scope, index: index, depth: depth)
      }
    case "Metric":
      SurfaceMetric(label: text(c["label"]), value: text(c["value"]), delta: text(c["delta"]), tone: text(c["tone"]))
    case "Board": SurfaceBoardNode(engine: engine, c: c, scope: scope, index: index)
    case "PageEmbed":
      SurfacePageEmbed(
        pageId: text(c["pageId"]), section: text(c["section"]),
        maxLines: { if case .number(let n) = c["maxLines"], n >= 1 { Int(n) } else { 14 } }(), engine: engine)
    default: EmptyView()
    }
  }
}

/// Markdown in a surface. File, page and Space links open through the surface's host.
private struct SurfaceMarkdown: View {
  let text: String
  let engine: SurfaceEngine
  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      ForEach(MarkdownBlock.parse(text)) { block in
        switch block.kind {
        case "h": MessageText(text: block.text).font(block.info == "1" ? .title2.bold() : .title3.bold())
        case "hr": Divider()
        case "code":
          Text(block.text).font(.body.monospaced()).padding(10).frame(maxWidth: .infinity, alignment: .leading)
            .paper(Ink.inset)
        default: MessageText(text: block.text).fixedSize(horizontal: false, vertical: true)
        }
      }
    }
    .textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading)
    .environment(\.openURL, OpenURLAction { url in
      if ["https", "http", "mailto"].contains(url.scheme?.lowercased() ?? "") { return .systemAction }
      engine.open(url.absoluteString.removingPercentEncoding ?? url.absoluteString)
      return .handled
    })
  }
}

/// Row, Column and List: children in a line with the component's justify and align.
private struct SurfaceStack: View {
  let engine: SurfaceEngine
  let c: Value
  let scope: String?
  let index: Int?
  let depth: Int

  private struct Item: Identifiable {
    let id: String
    let component: String
    let scope: String?
    let index: Int?
  }

  private var items: [Item] {
    let children = c["children"]
    if children.isArray {
      return children.list.enumerated().map { Item(id: "\($0.offset)-\($0.element.text)", component: $0.element.text, scope: scope, index: index) }
    }
    guard case .string(let template) = children["componentId"] else { return [] }
    let path = Value.absolute(children["path"].text, scope: scope)
    return engine.data.read(path).list.indices.map { Item(id: path + "/\($0)", component: template, scope: path + "/\($0)", index: $0) }
  }

  var body: some View {
    let horizontal = c["component"] == "Row" || (c["component"] == "List" && c["direction"] == "horizontal")
    let justify = c["justify"].text
    let align = c["align"].text
    let views = ForEach(Array(items.enumerated()), id: \.element.id) { offset, item in
      if offset > 0 && ["spaceBetween", "spaceAround", "spaceEvenly"].contains(justify) && horizontal {
        Spacer(minLength: 8)
      }
      SurfaceNode(engine: engine, id: item.component, scope: item.scope, index: item.index, depth: depth + 1)
        .frame(maxWidth: horizontal ? (justify == "stretch" ? .infinity : nil) : (align == "" || align == "stretch" ? .infinity : nil),
               alignment: .leading)
    }
    if horizontal {
      let row = HStack(alignment: align == "start" ? .top : align == "end" ? .bottom : .center, spacing: 10) {
        if ["end", "center", "spaceAround", "spaceEvenly"].contains(justify) { Spacer(minLength: 0) }
        views
        if ["start", "", "center", "spaceAround", "spaceEvenly"].contains(justify) { Spacer(minLength: 0) }
      }
      if c["component"] == "List" {
        SidewaysScroll { row }
      } else {
        row
      }
    } else {
      VStack(alignment: align == "center" ? .center : align == "end" ? .trailing : .leading, spacing: 10) { views }
        .frame(maxWidth: .infinity, alignment: align == "center" ? .center : align == "end" ? .trailing : .leading)
    }
  }
}

private struct SurfaceTabs: View {
  let engine: SurfaceEngine
  let c: Value
  let scope: String?
  let index: Int?
  let depth: Int
  @State private var selected = 0

  var body: some View {
    let tabs = c["tabs"].list
    if !tabs.isEmpty {
      VStack(alignment: .leading, spacing: 12) {
        Picker("Section", selection: $selected) {
          ForEach(tabs.indices, id: \.self) { i in Text(engine.data.text(tabs[i]["title"], scope: scope)).tag(i) }
        }.pickerStyle(.segmented).labelsHidden()
        if tabs.indices.contains(selected) {
          SurfaceNode(engine: engine, id: tabs[selected]["child"].text, scope: scope, index: index, depth: depth + 1)
            .id(selected)
        }
      }
    }
  }
}

private struct SurfaceButton: View {
  let engine: SurfaceEngine
  let c: Value
  let scope: String?
  let index: Int?
  let depth: Int
  @State private var busy = false
  @State private var sent = false
  @State private var error: String?

  var body: some View {
    let event = c["action"]["event"]
    let mutate = event["name"] == "rei:mutate"
    let canTrigger = mutate ? engine.host.mutate != nil : engine.host.send != nil
    let blocked = engine.data.failingChecks(c, scope: scope, index: index)
    let disabled = !engine.interactive || event["name"].text.isEmpty || !canTrigger || busy || !blocked.isEmpty
    VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 8) {
        Button {
          Task { await press(event: event, mutate: mutate) }
        } label: {
          HStack(spacing: 6) {
            if busy { ProgressView().controlSize(.small) }
            SurfaceNode(engine: engine, id: c["child"].text, scope: scope, index: index, depth: depth + 1)
          }
        }
        .modifier(SurfaceButtonStyle(variant: c["variant"].text))
        .disabled(disabled)
        .help(blocked.first ?? "")
        if sent { Label("Sent", systemImage: "checkmark").font(.callout).foregroundStyle(Ink.support) }
      }
      InlineError(message: error)
    }
    .onChange(of: engine.surface["revision"]) { if engine.host.mutate != nil { sent = false } }
  }

  private func press(event: Value, mutate: Bool) async {
    busy = true
    error = nil
    defer { busy = false }
    do {
      try await engine.send(source: c["id"].text, event: event, scope: scope, index: index)
      if !mutate { sent = true }
    } catch { self.error = surfaceError(error) }
  }
}

private struct SurfaceButtonStyle: ViewModifier {
  let variant: String
  func body(content: Content) -> some View {
    switch variant {
    case "primary": content.buttonStyle(.borderedProminent)
    case "borderless": content.buttonStyle(.borderless)
    default: content.buttonStyle(.bordered)
    }
  }
}

private struct SurfaceInput: View {
  let engine: SurfaceEngine
  let c: Value
  let scope: String?
  let index: Int?
  @State private var mutateError: String?
  @FocusState private var focused: Bool

  private var key: String { (scope ?? "") + "#" + c["id"].text }
  private var binding: String? {
    if case .string(let path) = c["value"]["@path"] { return Value.absolute(path, scope: scope) }
    return nil
  }

  var body: some View {
    let value = engine.data.dynamic(c["value"], scope: scope, index: index)
    let disabled = !engine.interactive || binding == nil
    let errors = engine.shown.contains(key) || engine.shown.contains(c["id"].text)
      ? engine.data.failingChecks(c, scope: scope, index: index) : []
    let label = engine.data.text(c["label"], scope: scope, index: index)
    VStack(alignment: .leading, spacing: 6) {
      switch c["component"].text {
      case "CheckBox":
        Toggle(label, isOn: Binding(get: { value == .bool(true) }, set: { toggle($0, previous: value == .bool(true)) }))
          .toggleStyle(.checkbox).disabled(disabled)
        InlineError(message: mutateError)
      case "ChoicePicker":
        if !label.isEmpty { Text(label).font(.headline) }
        choices(value: value, disabled: disabled, label: label)
      case "Slider":
        if !label.isEmpty { Text(label).font(.headline) }
        slider(value: value, disabled: disabled, label: label)
      case "DateTimeInput":
        if !label.isEmpty { Text(label).font(.headline) }
        SurfaceDate(c: c, label: label, value: Binding(get: { value }, set: { set($0) })).disabled(disabled)
      default:
        if !label.isEmpty { Text(label).font(.headline) }
        textField(value: value, label: label).disabled(disabled)
      }
      if !errors.isEmpty {
        Text(errors.joined(separator: " ")).font(.callout).foregroundStyle(Ink.error)
      }
    }
    .onChange(of: focused) { if !focused { touch() } }
  }

  private func set(_ value: Value) {
    guard let binding else { return }
    engine.set(
      binding, value, input: LocalInput(component: c["id"].text, binding: c["value"]["@path"].text, key: key))
  }
  private func touch() { engine.shown.insert(key) }

  private func toggle(_ next: Bool, previous: Bool) {
    set(.bool(next))
    touch()
    guard let binding, let mutate = engine.host.mutate else { return }
    mutateError = nil
    engine.sent(binding)
    Task {
      do { try await mutate(["op": "set", "path": .string(binding), "value": .bool(next)]) } catch {
        set(.bool(previous))
        mutateError = surfaceError(error)
      }
    }
  }

  @ViewBuilder private func textField(value: Value, label: String) -> some View {
    let text = Binding(get: { value.plain }, set: { set(.string($0)) })
    let prompt = c.fields["placeholder"] != nil ? engine.data.text(c["placeholder"], scope: scope, index: index) : ""
    Group {
      switch c["variant"].text {
      case "obscured": SecureField(prompt, text: text)
      case "longText": TextField(prompt, text: text, axis: .vertical).lineLimit(3...12)
      default: TextField(prompt, text: text)
      }
    }
    .textFieldStyle(.roundedBorder).focused($focused).onSubmit(touch)
    .accessibilityLabel(label.isEmpty ? prompt : label)
  }

  @ViewBuilder private func choices(value: Value, disabled: Bool, label: String) -> some View {
    let options = c["options"].list
    let picked = value.list.map(\.plain)
    let single = c["variant"] == "mutuallyExclusive"
    let name = { (option: Value) in engine.data.text(option["label"], scope: scope, index: index) }
    if c["displayStyle"] == "chips" {
      SurfaceFlow(spacing: 6) {
        ForEach(options, id: \.self) { option in
          let v = option["value"].plain
          let on = picked.contains(v)
          Button(name(option)) {
            set(.array((single ? [v] : on ? picked.filter { $0 != v } : picked + [v]).map(Value.string)))
            touch()
          }
          .buttonStyle(.bordered).tint(on ? Ink.accent : nil).controlSize(.small)
          .accessibilityAddTraits(on ? .isSelected : [])
        }
      }.disabled(disabled)
    } else if single {
      Picker(label.isEmpty ? "Choice" : label, selection: Binding(
        get: { picked.first ?? "" }, set: { set(.array([.string($0)])); touch() }
      )) {
        ForEach(options, id: \.self) { option in Text(name(option)).tag(option["value"].plain) }
      }.pickerStyle(.radioGroup).labelsHidden().disabled(disabled)
    } else {
      ForEach(options, id: \.self) { option in
        let v = option["value"].plain
        Toggle(name(option), isOn: Binding(
          get: { picked.contains(v) },
          set: { on in
            set(.array((on ? picked + [v] : picked.filter { $0 != v }).map(Value.string)))
            touch()
          })).toggleStyle(.checkbox).disabled(disabled)
      }
    }
  }

  @ViewBuilder private func slider(value: Value, disabled: Bool, label: String) -> some View {
    let low: Double = if case .number(let n) = c["min"] { n } else { 0 }
    let high: Double = if case .number(let n) = c["max"] { n } else { 100 }
    let current: Double = if case .number(let n) = value { n } else { low }
    HStack {
      if case .number(let steps) = c["steps"], steps > 0, high > low {
        Slider(value: Binding(get: { current }, set: { set(.number($0)) }), in: low...high, step: (high - low) / steps)
      } else {
        Slider(value: Binding(get: { current }, set: { set(.number($0)) }), in: low...max(low + 0.001, high))
      }
      Text(Format.number(current)).monospacedDigit().foregroundStyle(Ink.support).frame(minWidth: 36, alignment: .trailing)
    }
    .disabled(disabled).accessibilityLabel(label.isEmpty ? "Value" : label)
    .onChange(of: current) { touch() }
  }
}

private struct SurfaceDate: View {
  let c: Value
  let label: String
  @Binding var value: Value

  var body: some View {
    let time = c["enableTime"].flag
    let date = c["enableDate"] != .bool(false)
    let formatter = Self.formatter(date: date, time: time)
    let lower = formatter.date(from: c["min"].text) ?? Date.distantPast
    let upper = max(lower, formatter.date(from: c["max"].text) ?? Date.distantFuture)
    let selection = Binding<Date>(
      get: { min(upper, max(lower, formatter.date(from: value.text) ?? Date())) },
      set: { value = .string(formatter.string(from: $0)) })
    HStack {
      if value.text.isEmpty {
        Button(label.isEmpty ? "Set a value" : "Set " + label.lowercased()) {
          value = .string(formatter.string(from: min(upper, max(lower, Date()))))
        }
      } else {
        DatePicker(
          label.isEmpty ? "Value" : label, selection: selection, in: lower...upper,
          displayedComponents: date ? (time ? [.date, .hourAndMinute] : [.date]) : [.hourAndMinute]
        ).labelsHidden()
        IconButton("Clear", systemImage: "xmark.circle") { value = "" }
      }
    }
  }

  static func formatter(date: Bool, time: Bool) -> DateFormatter {
    let result = DateFormatter()
    result.locale = Locale(identifier: "en_US_POSIX")
    result.dateFormat = date ? (time ? "yyyy-MM-dd'T'HH:mm" : "yyyy-MM-dd") : "HH:mm"
    return result
  }
}

private struct SurfaceStepsForm: View {
  let engine: SurfaceEngine
  let c: Value
  let scope: String?
  let index: Int?
  let depth: Int
  @State private var at = 0
  @State private var busy = false
  @State private var error: String?
  @State private var sentValues: Value?

  /// A Space stays open through its revisions: a form that was sent there can be used again once the Space changed.
  private var reusable: Bool { engine.host.mutate != nil }

  var body: some View {
    let steps = c["steps"].list
    let event = c["action"]["event"]
    let title = engine.data.text(c["title"], scope: scope)
    if !steps.isEmpty {
      VStack(alignment: .leading, spacing: 12) {
        if !title.isEmpty { Text(title).font(.headline) }
        if let sentValues {
          Label("Sent", systemImage: "checkmark").foregroundStyle(Ink.support)
          ForEach(sentValues.fields.keys.sorted(), id: \.self) { key in
            LabeledContent(key.displayName, value: sentValues[key].isArray
              ? sentValues[key].list.map(\.plain).joined(separator: ", ") : sentValues[key].plain)
          }
        } else {
          let current = min(at, steps.count - 1)
          let last = current == steps.count - 1
          if steps.count > 1 {
            HStack(spacing: 14) {
              ForEach(steps.indices, id: \.self) { i in
                HStack(spacing: 6) {
                  Image(systemName: i < current ? "checkmark.circle.fill" : i == current ? "\(i + 1).circle.fill" : "\(i + 1).circle")
                    .foregroundStyle(i <= current ? Ink.accent : Ink.support)
                  Text(engine.data.text(steps[i]["title"], scope: scope))
                    .fontWeight(i == current ? .semibold : .regular).lineLimit(1)
                }
                .accessibilityElement(children: .combine)
                .accessibilityAddTraits(i == current ? .isSelected : [])
              }
            }.font(.callout)
          }
          SurfaceNode(engine: engine, id: steps[current]["child"].text, scope: scope, index: index, depth: depth + 1)
          HStack {
            if current > 0 { Button("Back") { at = current - 1 } }
            Button {
              if last { Task { await submit(steps: steps, event: event) } } else { next(current) }
            } label: {
              HStack(spacing: 6) {
                if busy { ProgressView().controlSize(.small) }
                Text(last ? (c.fields["submitLabel"] != nil ? engine.data.text(c["submitLabel"], scope: scope) : "Submit") : "Next")
              }
            }
            .buttonStyle(.borderedProminent).keyboardShortcut(.defaultAction)
            .disabled(!engine.interactive || busy || (last && event["name"].text.isEmpty))
          }
          InlineError(message: error)
        }
      }
      .onChange(of: engine.surface["revision"]) {
        guard reusable, sentValues != nil else { return }
        sentValues = nil
        at = 0
      }
    }
  }

  private func failing(_ i: Int, steps: [Value]) -> [Value] {
    let child = steps[i]["child"].text
    guard !child.isEmpty else { return [] }
    return engine.subtree(child).filter { !engine.data.failingChecks($0).isEmpty }
  }

  private func next(_ current: Int) {
    let bad = failing(current, steps: c["steps"].list)
    if bad.isEmpty { at = current + 1 } else { engine.shown.formUnion(bad.map { $0["id"].text }) }
  }

  private func submit(steps: [Value], event: Value) async {
    for i in steps.indices {
      let bad = failing(i, steps: steps)
      if !bad.isEmpty {
        at = i
        engine.shown.formUnion(bad.map { $0["id"].text })
        return
      }
    }
    busy = true
    error = nil
    defer { busy = false }
    do {
      let values = engine.data.context(event["context"])
      try await engine.send(source: c["id"].text, event: event, scope: nil, index: nil)
      if reusable && event["name"] == "rei:mutate" { at = 0 } else { sentValues = values }
    } catch { self.error = surfaceError(error) }
  }
}

/// A sheet for a Library file or Knowledge page a surface or Canvas links to.
struct SurfaceLinkSheet: View {
  let link: SurfaceLink
  let model: Workspace
  @State private var name: String?
  @State private var error: String?
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    switch link.kind {
    case .page(let anchor): KnowledgeQuickView(id: link.id, model: model, anchor: anchor)
    case .file(let version):
      if let name {
        DocumentPreview(
          item: PreviewItem(path: "files/" + link.id.segment + (version.map { "/versions/" + $0.segment } ?? "") + "/content", name: name),
          model: model)
      } else {
        VStack(spacing: 12) {
          if let error {
            FailureState(message: error)
            Button("Close") { dismiss() }.keyboardShortcut(.cancelAction)
          } else {
            ProgressView("Opening file…")
          }
        }
        .frame(width: 420, height: 220)
        .task {
          do {
            let detail = try await model.api.call("files/" + link.id.segment)
            name = detail["file"]["name"].text.isEmpty ? "Library file" : detail["file"]["name"].text
          } catch { self.error = error.localizedDescription }
        }
      }
    }
  }
}
