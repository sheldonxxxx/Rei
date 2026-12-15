import SwiftUI
import UserNotifications

struct ChatWindow: View {
  @Bindable var model: Workspace
  @AppStorage("showDetails") private var inspecting = false
  @State private var columns: NavigationSplitViewVisibility = .all
  /// The open chat's room, for its browser panel.
  private var room: ChatRoom? { model.panel == nil ? model.selection.map(ChatRoom.open) : nil }
  private var inspectorShown: Bool { inspecting && model.panel == nil && room?.browserOpen != true }
  private var chatSubtitle: String {
    let agent = model.agent?.name ?? ""
    guard let ws = model.conversation?.session.workspace, ws != .null else { return agent }
    let folder = ws["folderName"].text.isEmpty ? ws["folderKey"].text : ws["folderName"].text
    let device = ws["deviceLabel"].text.isEmpty ? "a linked device" : ws["deviceLabel"].text
    let place = "\(folder) on \(device)"
    return agent.isEmpty ? place : "\(agent) · \(place)"
  }
  @Environment(\.scenePhase) private var phase
  @Environment(\.openWindow) private var openWindow

  var body: some View {
    let area = Area.all.first { $0.id == model.panel }
    NavigationSplitView(columnVisibility: $columns) {
      Sidebar(model: model)
        .navigationSplitViewColumnWidth(min: 212, ideal: 252, max: 350)
    } detail: {
      VStack(spacing: 0) {
        if let error = model.error {
          HStack {
            Text(error).foregroundStyle(Ink.error).textSelection(.enabled)
            Spacer()
            Button("Dismiss") { model.error = nil }
          }.padding()
        }
        if let area {
          MainArea(id: area.id, model: model).id(area.id)
        } else if let id = model.selection {
          ChatArea(model: model, id: id).id(id)
        } else {
          ContentUnavailableView(
            "Select a chat", systemImage: "bubble.left.and.bubble.right",
            description: Text("Press ⌘N to start a chat."))
        }
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity)
      .background(Ink.canvas.ignoresSafeArea())
      .navigationTitle(area?.name ?? model.conversation?.session.name ?? "Rei")
      .navigationSubtitle(area == nil ? chatSubtitle : "")
      .toolbar {
        if area == nil {
          Button("Browser", systemImage: "globe") {
            if let room { room.browserOpen.toggle() }
          }.help(room?.browserOpen == true ? "Close the browser" : "Show this chat's browser")
          Button("Inspect", systemImage: "sidebar.right") {
            // One panel beside the chat at a time, like web.
            if room?.browserOpen == true {
              room?.browserOpen = false
              inspecting = true
            } else {
              inspecting.toggle()
            }
          }
          .keyboardShortcut("i", modifiers: [.command, .option]).help("Inspect")
          Button("Refresh", systemImage: "arrow.clockwise") {
            model.generation = UUID()
            model.connected = false
            Task { await model.refresh() }
          }.keyboardShortcut("r").help("Refresh")
        }
        Button("New Chat", systemImage: "square.and.pencil") { Task { await model.create() } }
          .keyboardShortcut("n").disabled(model.working).help("New chat")
      }
      .inspector(isPresented: Binding(get: { inspectorShown }, set: { inspecting = $0 })) {
        if let id = model.selection {
          Inspector(model: model, id: id).id(id).inspectorColumnWidth(min: 260, ideal: 330, max: 540)
        }
      }
    }
    // The split view doesn't report its columns' minimums to the window, so the window would let the sidebar
    // be clipped. Keep room for the sidebar and Inspector at the widths they open at, and a readable chat.
    .windowMinWidth(
      (columns == .detailOnly ? 0 : 252) + 380 + (inspectorShown ? 330 : 0)
        + (model.panel == nil && room?.browserOpen == true && room?.browserExpanded == false ? 400 : 0))
    .task {
      Delivery.current?.workspace = model
      await model.loadPins()
    }
    .task(id: phase) {
      repeat {
        let visible = phase == .active
        let presence: Value = ["visible": .bool(visible)]
        _ = try? await model.api.call("devices/current/presence", method: "POST", body: presence)
        if !visible { return }
        do { try await Task.sleep(for: .seconds(25)) } catch { return }
      } while !Task.isCancelled
    }
    .onReceive(NotificationCenter.default.publisher(for: .init("OpenReiChat"))) { note in
      if let id = note.object as? String, model.chats.contains(where: { $0.id == id }) { model.openChat(id) }
    }
    .task(id: model.generation) { await model.watch() }
    .task { await model.listen { Alerts.send(id: $0, title: $1) } }
  }
}

/// A chat with its browser: beside it, or expanded over it with the chat floating in the corner, like web.
private struct ChatArea: View {
  let model: Workspace
  let id: String
  @State private var room: ChatRoom

  /// The linked device the chat's browser window is on, when it is not Rei's own browser.
  private var browserDevice: String? {
    let name = model.chats.first { $0.id == id }?.browser?["device"].text ?? ""
    return name.isEmpty ? nil : name
  }

  init(model: Workspace, id: String) {
    self.model = model
    self.id = id
    _room = State(initialValue: ChatRoom.open(id))
  }

  var body: some View {
    GeometryReader { space in
      HStack(spacing: 0) {
        if !(room.browserOpen && room.browserExpanded) {
          ConversationView(model: model, id: id)
        }
        if room.browserOpen {
          if !room.browserExpanded { Divider() }
          BrowserView(
            api: model.api, id: id, layout: room.browserExpanded ? .focus : .side,
            device: browserDevice, room: room,
            close: { room.browserOpen = false },
            toggleExpand: { room.browserExpanded.toggle() }
          )
          .frame(width: room.browserExpanded ? nil : min(640, max(400, space.size.width * 0.45)))
        }
      }
      .overlay {
        if room.browserOpen && room.browserExpanded {
          FloatingChat(
            model: model, sessionID: id, agentID: model.chats.first { $0.id == id }?.agentId,
            showChat: { room.browserExpanded = false })
        }
      }
    }
  }
}
