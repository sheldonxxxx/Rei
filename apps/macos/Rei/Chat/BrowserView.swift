import SwiftUI

@MainActor @Observable
final class BrowserSession {
  let api: API
  let id: String
  var socket: URLSessionWebSocketTask?
  var frame: NSImage?
  var viewport = CGSize(width: 1280, height: 720)
  var control = false
  var takeover: Value = .null
  var address = ""
  var error: String?
  var prompt: Value?
  var reply = ""
  var choices = Set<String>()
  var closed = false
  var changing = false
  /// A live view worked since the last try, so the next one comes soon.
  private var live = false

  init(api: API, id: String) {
    self.api = api
    self.id = id
  }

  /// Keeps the live view open for as long as the panel is: a dropped connection comes back by itself. Ends when the
  /// chat has no browser window.
  func run() async {
    var backoff = Backoff(most: 15)
    while !Task.isCancelled {
      live = false
      guard await connect() else { return }
      if live { backoff.worked() }
      try? await Task.sleep(for: .seconds(backoff.wait()))
    }
  }

  /// One connection, from start to end. False when another try makes no sense.
  private func connect() async -> Bool {
    do {
      let state = try await api.call("sessions/" + id + "/browser")
      guard state["window"].flag else {
        error = nil
        closed = true
        return false
      }
      closed = false
      takeover = state["takeover"]
      address = state["url"].text
      let connection = api.browser(id)
      socket = connection
      connection.resume()
      defer {
        connection.cancel(with: .goingAway, reason: nil)
        control = false
      }
      while !Task.isCancelled {
        let received = try await connection.receive()
        if !live {
          live = true
          error = nil
        }
        switch received {
        case .data(let data): frame = NSImage(data: data)
        case .string(let text):
          let msg = try JSONDecoder().decode(Value.self, from: Data(text.utf8))
          if msg["viewport"]["width"].numeric > 0 && msg["viewport"]["height"].numeric > 0 {
            viewport = CGSize(width: msg["viewport"]["width"].numeric, height: msg["viewport"]["height"].numeric)
          }
          if msg["control"] != .null { control = msg["control"].flag }
          if msg["url"] != .null { address = msg["url"].text }
          switch msg["type"].text {
          case "closed":
            closed = true
            return false
          case "dialog", "select":
            reply = msg["defaultPrompt"].text
            choices = Set(msg["options"].list.filter { $0["selected"].flag }.map { $0["value"].text })
            prompt = msg
          default: break
          }
        @unknown default: break
        }
      }
      return false
    } catch {
      guard !Task.isCancelled else { return false }
      self.error = error.localizedDescription
      if case ClientError.expired = error { return false }
      return true
    }
  }

  func send(_ value: Value) {
    guard control, let socket, let data = try? JSONEncoder().encode(value) else { return }
    socket.send(.string(String(decoding: data, as: UTF8.self))) { [weak self] failure in
      if let failure { Task { @MainActor in self?.error = failure.localizedDescription } }
    }
  }

  func change(_ action: String, note: String) async {
    guard !changing else { return }
    changing = true
    defer { changing = false }
    do {
      if action == "start" {
        let result = try await api.call("sessions/" + id + "/browser/takeover", method: "POST", body: [:])
        takeover = result["takeover"]
      } else {
        let takeoverID = takeover["id"].text
        guard !takeoverID.isEmpty else { throw ClientError.server("Refresh the browser to check the active takeover.") }
        try await api.call(
          "takeovers/" + takeoverID + "/end", method: "POST", body: ["action": .string(action), "note": .string(note)])
        takeover = .null
        control = false
      }
    } catch { self.error = error.localizedDescription }
  }
}

/// The chat's browser window, live, and taking it over. Beside the chat, or expanded over the whole chat area with the
/// chat floating in the corner, like web. Your input goes to that window only while the server says you are in control.
struct BrowserView: View {
  enum Layout { case side, focus }
  let layout: Layout
  /// The linked device whose browser the window is in, by name; nil for Rei's own browser.
  let device: String?
  /// The chat has a browser window now. The panel connects again when one appears.
  let hasWindow: Bool
  /// Its `takeoverSignal` asks to take over now (the "Take over" button on a takeover card).
  let room: ChatRoom
  let close: () -> Void
  let toggleExpand: () -> Void
  @State private var session: BrowserSession
  @State private var note = ""
  @State private var refresh = UUID()

  init(
    api: API, id: String, layout: Layout, device: String? = nil, hasWindow: Bool, room: ChatRoom,
    close: @escaping () -> Void,
    toggleExpand: @escaping () -> Void
  ) {
    _session = State(initialValue: BrowserSession(api: api, id: id))
    self.layout = layout
    self.device = device
    self.hasWindow = hasWindow
    self.room = room
    self.close = close
    self.toggleExpand = toggleExpand
  }

  private var status: (text: String, tone: Tone) {
    if session.closed { return ("Window closed", .neutral) }
    if session.error != nil { return ("Reconnecting…", .attention) }
    if session.control { return ("You're in control", .accent) }
    return session.frame == nil ? ("Connecting…", .neutral) : ("Live", .accent)
  }

  var body: some View {
    VStack(spacing: 0) {
      header
      Divider()
      VStack(spacing: 10) {
        navigation
        if let error = session.error {
          HStack {
            Text(error).foregroundStyle(Ink.error).font(.callout)
            Spacer()
            Button("Reconnect") {
              session.socket?.cancel(with: .goingAway, reason: nil)
              refresh = UUID()
            }
          }
        }
        controls
        picture
      }
      .padding(12)
    }
    .background(Ink.canvas)
    .task(id: refresh) { await session.run() }
    .onChange(of: hasWindow) {
      if hasWindow && session.closed { refresh = UUID() }
    }
    .task(id: room.takeoverSignal) {
      guard room.takeoverSignal > room.takeoverHandled else { return }
      room.takeoverHandled = room.takeoverSignal
      if !session.control { await session.change("start", note: "") }
    }
    .onDisappear { session.socket?.cancel(with: .goingAway, reason: nil) }
    .sheet(isPresented: Binding(get: { session.prompt != nil }, set: { if !$0 { session.prompt = nil } })) {
      if let prompt = session.prompt { promptSheet(prompt) }
    }
  }

  private var header: some View {
    HStack(spacing: 8) {
      Text("Browser").font(.headline)
      if let device {
        Text("On " + device).font(.caption).foregroundStyle(Ink.support).lineLimit(1)
      }
      Badge(text: status.text, tone: status.tone)
      Spacer(minLength: 4)
      IconButton(
        layout == .side ? "Expand Browser" : "Back to Chat",
        systemImage: layout == .side ? "arrow.up.left.and.arrow.down.right" : "arrow.down.right.and.arrow.up.left"
      ) { toggleExpand() }
      IconButton("Close Browser", systemImage: "xmark") { close() }
        .disabled(session.control && session.error == nil)
    }
    .padding(.leading, 14).padding(.trailing, 8).frame(minHeight: 44)
  }

  private var navigation: some View {
    HStack(spacing: 4) {
      ForEach(["back", "forward", "reload"], id: \.self) { action in
        IconButton(action.displayName, systemImage: ["back": "chevron.backward", "forward": "chevron.forward"][action] ?? "arrow.clockwise") {
          session.send(["type": "nav", "action": .string(action)])
        }.disabled(!session.control)
      }
      TextField("Address", text: $session.address)
        .textFieldStyle(.roundedBorder).disabled(!session.control)
        .onSubmit {
          if let url = URL(string: session.address), ["https", "http"].contains(url.scheme?.lowercased() ?? "") {
            session.send(["type": "goto", "url": .string(session.address)])
          }
        }
    }
  }

  @ViewBuilder private var picture: some View {
    if session.closed {
      EmptyState(title: "No browser window", systemImage: "globe", message: "This chat has no open browser window.")
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    } else if let frame = session.frame {
      Image(nsImage: frame).resizable().aspectRatio(session.viewport, contentMode: .fit)
        .overlay { BrowserInput(session: session) }
        .clipShape(RoundedRectangle(cornerRadius: 8))
        .overlay {
          RoundedRectangle(cornerRadius: 8)
            .strokeBorder(session.control ? Ink.attention : Ink.divider, lineWidth: session.control ? 2 : 1)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: layout == .side ? .top : .center)
    } else {
      VStack {
        if session.error == nil { ProgressView("Connecting…") }
      }.frame(maxWidth: .infinity, maxHeight: .infinity)
    }
  }

  @ViewBuilder private var controls: some View {
    if session.control {
      ViewThatFits(in: .horizontal) {
        HStack {
          TextField("Note for the agent", text: $note).textFieldStyle(.roundedBorder)
          Button("Cancel Takeover") { change("cancel") }
          Button("Finish") { change("done") }.buttonStyle(.borderedProminent)
        }
        VStack(alignment: .trailing) {
          TextField("Note for the agent", text: $note).textFieldStyle(.roundedBorder)
          HStack {
            Button("Cancel Takeover") { change("cancel") }
            Button("Finish") { change("done") }.buttonStyle(.borderedProminent)
          }
        }
      }.disabled(session.changing)
    } else if session.frame != nil {
      HStack(alignment: .firstTextBaseline) {
        Text(session.takeover["reason"].text).font(.callout).foregroundStyle(Ink.support).lineLimit(3)
        Spacer(minLength: 8)
        if session.takeover["status"] == "pending" { Button("Decline") { change("cancel") } }
        Button("Take Over") { change("start") }.buttonStyle(.borderedProminent)
      }.disabled(session.changing)
    }
  }

  private func promptSheet(_ prompt: Value) -> some View {
    VStack(alignment: .leading) {
      Text(prompt["message"].text).textSelection(.enabled)
      if prompt["kind"] == "prompt" { TextField("Reply", text: $session.reply) }
      if prompt["type"] == "select" {
        Scroller {
          ForEach(prompt["options"].list, id: \.self) { option in
            let key = option["value"].text
            Toggle(
              option["label"].text,
              isOn: Binding(
                get: { session.choices.contains(key) },
                set: { on in
                  if on {
                    if !prompt["multiple"].flag { session.choices.removeAll() }
                    session.choices.insert(key)
                  } else {
                    session.choices.remove(key)
                  }
                }))
          }
        }
      }
      HStack {
        Button("Cancel") { respond(prompt, accept: false) }
        Button("OK") { respond(prompt, accept: true) }
      }
    }.padding(20).frame(width: 380).interactiveDismissDisabled()
  }

  private func change(_ action: String) { Task { await session.change(action, note: note) } }
  private func respond(_ prompt: Value, accept: Bool) {
    if prompt["type"] == "select" {
      let values =
        accept
        ? session.choices.map(Value.string) : prompt["options"].list.filter { $0["selected"].flag }.map { $0["value"] }
      session.send(["type": "select", "values": .array(values)])
    } else {
      session.send(["type": "dialog", "accept": .bool(accept), "text": .string(session.reply)])
    }
    session.prompt = nil
  }
}

private struct BrowserInput: NSViewRepresentable {
  let session: BrowserSession
  func makeNSView(context: Context) -> Input { Input() }
  func updateNSView(_ view: Input, context: Context) { view.session = session }

  final class Input: NSView {
    weak var session: BrowserSession?
    override var acceptsFirstResponder: Bool { true }
    override var isFlipped: Bool { true }
    override func mouseDown(with event: NSEvent) {
      window?.makeFirstResponder(self)
      mouse(event, "down")
    }
    override func mouseDragged(with event: NSEvent) { mouse(event, "move") }
    override func mouseUp(with event: NSEvent) { mouse(event, "up") }
    override func rightMouseDown(with event: NSEvent) { mouse(event, "down") }
    override func rightMouseUp(with event: NSEvent) { mouse(event, "up") }
    override func scrollWheel(with event: NSEvent) { mouse(event, "wheel") }
    private func mouse(_ event: NSEvent, _ action: String) {
      guard let session, session.control, bounds.width > 0, bounds.height > 0 else { return }
      let point = convert(event.locationInWindow, from: nil)
      let x = Value.number((point.x * session.viewport.width / bounds.width).rounded(.down))
      let y = Value.number((point.y * session.viewport.height / bounds.height).rounded(.down))
      if action == "wheel" {
        session.send([
          "type": "wheel", "x": x, "y": y, "dx": .number(-event.scrollingDeltaX), "dy": .number(-event.scrollingDeltaY),
        ])
      } else {
        session.send([
          "type": "mouse", "action": .string(action), "x": x, "y": y,
          "button": event.buttonNumber == 1 ? "right" : "left",
          "clickCount": .number(action == "move" ? 0 : Double(event.clickCount)),
        ])
      }
    }
    override func keyDown(with event: NSEvent) {
      let keys: [UInt16: String] = [
        36: "Enter", 48: "Tab", 51: "Backspace", 53: "Escape", 117: "Delete", 123: "ArrowLeft", 124: "ArrowRight",
        125: "ArrowDown", 126: "ArrowUp",
      ]
      if let key = keys[event.keyCode] {
        for action in ["down", "up"] {
          session?.send([
            "type": "key", "action": .string(action), "key": .string(key), "code": .string(key),
            "modifiers": .number(event.modifierFlags.contains(.shift) ? 8 : 0),
          ])
        }
      } else if let text = event.characters, !event.modifierFlags.contains(.command) {
        session?.send(["type": "text", "text": .string(text)])
      }
    }
    @objc func paste(_ sender: Any?) {
      if let text = NSPasteboard.general.string(forType: .string) {
        session?.send(["type": "text", "text": .string(text)])
      }
    }
  }
}
