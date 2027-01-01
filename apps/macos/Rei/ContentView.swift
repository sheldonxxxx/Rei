import SwiftUI
import UserNotifications

struct ContentView: View {
  @AppStorage("server") private var server = ""
  @Environment(AppModel.self) private var app
  @Environment(\.openWindow) private var openWindow
  private var workspace: Workspace? { app.workspace }
  @State private var busy = false
  @State private var error: String?
  /// True while a saved sign-in is being restored at launch: the window shows a quiet start, not the sign-in form.
  @State private var restoring = !(UserDefaults.standard.string(forKey: "server") ?? "").isEmpty

  var body: some View {
    Group {
      if let workspace {
        ChatWindow(model: workspace)
        .id(workspace.id)
        .transition(.opacity)
        .onChange(of: workspace.expired, initial: true) {
          if workspace.expired { disconnect(ClientError.expired.localizedDescription) }
        }
      } else if restoring {
        Launching(error: error, busy: busy) {
          Task { await connect(server) }
        } signIn: {
          restoring = false
        }.transition(.opacity)
      } else {
        SignIn(address: server, error: error, busy: busy) { address, password, code, method in
          Task { await connect(address, password: password, code: code, method: method) }
        }.id(server)
      }
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .animation(.easeOut(duration: 0.22), value: workspace?.id)
    .animation(.easeOut(duration: 0.22), value: restoring)
    .background(Ink.canvas.ignoresSafeArea()).foregroundStyle(Ink.primary).tint(Ink.accent)
    .appearance()
    .windowOpensSmoothly()
    .disabled(busy && !restoring)
    .onAppear {
      AppModel.shared.openMainWindow = { openWindow(id: "main") }
      AppModel.shared.openSettingsWindow = { openWindow(id: "settings") }
    }
    .task {
      UNUserNotificationCenter.current().delegate = Alerts.shared
      // A window opened again shows the workspace that is still there, with its drafts and its open chat.
      if app.workspace == nil { await restore() }
      restoring = false
    }
  }

  /// Opens the saved sign-in, and keeps trying while the server can't be reached: the sign-in is still good.
  private func restore() async {
    var backoff = Backoff(most: 30)
    while !Task.isCancelled, restoring, app.workspace == nil, !server.isEmpty {
      if !busy { await connect(server) }
      guard restoring, app.workspace == nil, !server.isEmpty else { return }
      try? await Task.sleep(for: .seconds(backoff.wait()))
    }
  }

  private func connect(_ address: String, password: String? = nil, code: String = "", method: String = "login") async {
    guard !busy else { return }
    busy = true
    // The start screen keeps saying what is wrong until a try works.
    if !restoring { error = nil }
    defer { busy = false }
    do {
      let client = try API(address)
      let key = client.origin.absoluteString
      let token: String
      if let password {
        try await client.verify()
        if method == "login" {
          token = try await client.login(password: password, code: code)
        } else {
          let result: Value
          if method == "setup" {
            result = try await client.call(
              "auth/setup", method: "POST",
              body: ["setupCode": .string(code), "password": .string(password), "deviceLabel": "Rei for Mac"])
          } else {
            result = try await Passkey().authorize(client)
          }
          token = result["token"].text
          guard !token.isEmpty else { throw ClientError.incompatible }
        }
        do {
          try Keychain.save(token, for: key)
        } catch {
          try? await API(key, token: token).post("auth/logout")
          throw error
        }
        server = key
      } else {
        guard let saved = try Keychain.read(key) else {
          server = ""
          return
        }
        token = saved
        try await client.verify()
      }
      let api = try API(key, token: token)
      async let directory = api.directory()
      async let chats = api.chats()
      app.workspace = try await Workspace(api: api, directory: directory, chats: chats)
      error = nil
      await LinkHelper.shared.signedIn(key)
    } catch ClientError.expired {
      disconnect(ClientError.expired.localizedDescription)
    } catch { self.error = error.localizedDescription }
  }

  private func disconnect(_ reason: String?) {
    app.workspace = nil
    Task { await LinkHelper.shared.signedOut() }
    error = reason
    do {
      try Keychain.remove(server)
      server = ""
    } catch {
      self.error = error.localizedDescription
      server = ""
    }
  }

}

/// The window while a saved sign-in is restored: the app's canvas, a spinner only if it takes a while, and what is
/// wrong when the server can't be reached.
private struct Launching: View {
  let error: String?
  let busy: Bool
  let retry: () -> Void
  let signIn: () -> Void
  @State private var slow = false

  var body: some View {
    Group {
      if let error {
        VStack(spacing: 12) {
          Text("Can’t connect to your Rei server").font(.title2.bold())
          Text(error).foregroundStyle(Ink.support).multilineTextAlignment(.center).textSelection(.enabled)
          Text("You’re still signed in. Rei keeps trying.").foregroundStyle(Ink.support)
          HStack {
            Button("Sign In Again…", action: signIn)
            Button(busy ? "Connecting…" : "Try Again", action: retry)
              .buttonStyle(.borderedProminent).keyboardShortcut(.defaultAction).disabled(busy)
          }
        }
        .frame(maxWidth: 420).padding(24)
      } else {
        ProgressView().controlSize(.small).opacity(slow ? 1 : 0)
          .accessibilityLabel("Connecting to Rei")
      }
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .task {
      try? await Task.sleep(for: .milliseconds(700))
      withAnimation(.easeIn(duration: 0.2)) { slow = true }
    }
  }
}

private struct SignIn: View {
  @State var address: String
  let error: String?
  let busy: Bool
  let submit: (String, String, String, String) -> Void
  @State private var password = ""
  @State private var code = ""
  @State private var setup = false

  var body: some View {
    VStack(spacing: 13) {
      Image(nsImage: NSApplication.shared.applicationIconImage)
        .resizable().frame(width: 62, height: 62).accessibilityHidden(true)
      VStack(spacing: 6) {
        Text(setup ? "Set up Rei" : "Sign in to Rei").font(.largeTitle.bold())
        Text("Connect to your Rei server.").foregroundStyle(.secondary)
      }
      VStack(alignment: .leading, spacing: 8) {
        Text("Server").font(.headline)
        TextField("https://rei.example.com", text: $address)
        Text("Password").font(.headline).padding(.top, 4)
        SecureField("Password", text: $password)
        SecureField(setup ? "Setup code" : "Two-factor code, if enabled", text: $code)
      }
      .textFieldStyle(.roundedBorder)
      .controlSize(.large)
      if let error { Text(error).foregroundStyle(Ink.error).textSelection(.enabled) }
      Button {
        submit(address, password, code, setup ? "setup" : "login")
        password = ""
        code = ""
      } label: {
        Text(busy ? "Connecting…" : setup ? "Create account" : "Sign In").frame(maxWidth: .infinity)
      }
      .buttonStyle(.borderedProminent).controlSize(.large)
      .keyboardShortcut(.defaultAction)
      .disabled(password.isEmpty || address.isEmpty || busy)
      HStack {
        if !setup {
          Button("Passkey", systemImage: "person.badge.key") { submit(address, "", "", "passkey") }.disabled(
            address.isEmpty)
        }
        Spacer()
        Button(setup ? "Back to sign in" : "Set up a new server") {
          setup.toggle()
          password = ""
          code = ""
        }
      }.buttonStyle(.borderless)
      Label("Your device token is saved in Keychain.", systemImage: "lock")
        .font(.callout).foregroundStyle(.secondary)
    }
    .frame(width: 340).padding(24).floatingControl()
  }
}
