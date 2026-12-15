@preconcurrency import AuthenticationServices
import CoreImage.CIFilterBuiltins
import SwiftUI

/// General → Account: the server this Mac is signed in to, passkeys, two-factor authentication and devices.
struct AccountSettings: View {
  let model: Workspace
  @State private var devices: [Value]?
  @State private var devicesError: String?
  @State private var signingOut = false

  var body: some View {
    Form {
      Section("Server") {
        LabeledContent("Address") {
          Text(model.api.origin.absoluteString).textSelection(.enabled)
        }
        if let me = devices?.first(where: { $0["current"].flag }) {
          LabeledContent("This Mac is signed in as", value: me["label"].text.isEmpty ? "Unnamed device" : me["label"].text)
        }
        HStack {
          Text("Signing out removes this Mac’s device token from Keychain and from the server.")
            .font(.callout).foregroundStyle(Ink.support).fixedSize(horizontal: false, vertical: true)
          Spacer()
          Button("Sign Out", systemImage: "rectangle.portrait.and.arrow.right") {
            signingOut = true
            Task { await GeneralSession.signOut(model) }
          }
          .disabled(signingOut)
        }
      }
      AccountPasskeys(model: model)
      AccountTwoFactor(model: model)
      AccountDevices(model: model, devices: $devices, error: $devicesError, reload: loadDevices)
    }
    .generalForm()
    .task { await loadDevices() }
  }

  private func loadDevices() async {
    do {
      devices = try await model.api.call("devices")["devices"].list
      devicesError = nil
    } catch { devicesError = model.generalMessage(error) }
  }
}

// MARK: - Passkeys

/// Passkeys: sign in with Touch ID, the screen lock or a security key instead of a password and code.
private struct AccountPasskeys: View {
  let model: Workspace
  @State private var passkeys: [Value]?
  @State private var adding = false
  @State private var password = ""
  @State private var label = ""
  @State private var busy = false
  @State private var error: String?
  @State private var renaming: Value?
  @State private var newName = ""
  @State private var removing: Value?

  var body: some View {
    Section {
      if let passkeys {
        if passkeys.isEmpty {
          Text("No passkeys yet.").foregroundStyle(Ink.support)
        }
        ForEach(passkeys, id: \.self) { key in
          HStack(spacing: 10) {
            Image(systemName: "person.badge.key").foregroundStyle(Ink.accent).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
              Text(key["label"].text).lineLimit(1)
              Text(detail(key)).font(.callout).foregroundStyle(Ink.support)
            }
            Spacer()
            IconButton("Rename \(key["label"].text)", systemImage: "pencil") {
              newName = key["label"].text
              renaming = key
            }
            IconButton("Remove \(key["label"].text)", systemImage: "trash", role: .destructive) { removing = key }
          }
          .accessibilityElement(children: .contain)
        }
      } else if error == nil {
        ProgressView().controlSize(.small)
      }
      if adding {
        SecureField("Current password", text: $password).textContentType(.password)
        TextField("Name (optional)", text: $label, prompt: Text("MacBook, YubiKey…"))
        HStack {
          Spacer()
          Button("Cancel") { reset() }.disabled(busy)
          Button(busy ? "Waiting for your Mac…" : "Create Passkey") { create() }
            .buttonStyle(.borderedProminent).disabled(busy || password.isEmpty)
        }
      } else if passkeys != nil {
        Button("Add a Passkey…", systemImage: "plus") { adding = true }
      }
      InlineError(message: error)
    } header: {
      Text("Passkeys")
    } footer: {
      Text(
        passkeys?.isEmpty == false
          ? "Sign in with Touch ID, your Mac’s password or a security key. A passkey replaces the password and the authenticator code."
          : "Sign in with Touch ID, your Mac’s password or a security key instead of typing a password."
      ).font(.callout).foregroundStyle(Ink.support)
    }
    .task { await load() }
    .alert(
      "Rename passkey", isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } }),
      presenting: renaming
    ) { key in
      TextField("Name", text: $newName)
      Button("Cancel", role: .cancel) {}
      Button("Rename") { rename(key) }
        .disabled(newName.trimmingCharacters(in: .whitespaces).isEmpty)
    }
    .confirmDestructive(
      $removing, title: { "Remove “\($0["label"].text)”?" },
      message: { _ in "This passkey can no longer sign in. You can still sign in with your password." },
      action: "Remove"
    ) { key in remove(key) }
  }

  private func detail(_ key: Value) -> String {
    var parts = ["Added \(Format.date(key["createdAt"].numeric).formatted(date: .abbreviated, time: .omitted))"]
    if key["lastUsedAt"].numeric > 0 { parts.append("last used \(Format.relative(key["lastUsedAt"].numeric))") }
    if key["synced"].flag { parts.append("synced") }
    return parts.joined(separator: " · ")
  }

  private func load() async {
    do {
      passkeys = try await model.api.call("auth/passkeys")["passkeys"].list
      error = nil
    } catch {
      passkeys = passkeys ?? []
      self.error = model.generalMessage(error)
    }
  }

  private func reset() {
    adding = false
    password = ""
    label = ""
  }

  private func create() {
    busy = true
    error = nil
    Task {
      defer { busy = false }
      do {
        _ = try await Passkey().authorize(model.api, password: password, label: label)
        reset()
        await load()
      } catch {
        password = ""
        if (error as? ASAuthorizationError)?.code != .canceled { self.error = model.generalMessage(error) }
      }
    }
  }

  private func rename(_ key: Value) {
    let name = newName.trimmingCharacters(in: .whitespacesAndNewlines)
    Task {
      do {
        _ = try await model.api.call(
          "auth/passkeys/" + key["id"].text.segment, method: "PATCH", body: ["label": .string(String(name.prefix(60)))])
        await load()
      } catch { self.error = model.generalMessage(error) }
    }
  }

  private func remove(_ key: Value) {
    Task {
      do {
        _ = try await model.api.call("auth/passkeys/" + key["id"].text.segment, method: "DELETE")
        await load()
      } catch { self.error = model.generalMessage(error) }
    }
  }
}

// MARK: - Two-factor authentication

/// An authenticator code as a second sign-in step: set up with a QR code and a confirming code, or turn off.
private struct AccountTwoFactor: View {
  let model: Workspace
  @State private var enabled: Bool?
  @State private var editing = false
  @State private var password = ""
  @State private var code = ""
  @State private var enrollment: (uri: String, secret: String)?
  @State private var busy = false
  @State private var error: String?

  var body: some View {
    Section {
      LabeledContent {
        if let enabled, !editing {
          Button(enabled ? "Turn Off…" : "Set Up Authenticator…") { editing = true }
        }
      } label: {
        GeneralLabel(
          "Status",
          help: enabled == nil
            ? "Loading…"
            : enabled!
              ? "On. Sign in with your password and an authenticator code."
              : "Off. Sign in with your password. Add an authenticator for an extra sign-in step.")
      }
      if editing {
        SecureField("Current password", text: $password).textContentType(.password)
          .disabled(enrollment != nil || busy)
        if let enrollment {
          HStack(alignment: .top, spacing: 16) {
            AccountQRCode(text: enrollment.uri).frame(width: 148, height: 148)
            VStack(alignment: .leading, spacing: 8) {
              Text("Scan this with your authenticator app, or enter this key:")
                .fixedSize(horizontal: false, vertical: true)
              GeneralCode(text: enrollment.secret, copyLabel: "Copy key")
              Text("Two-factor authentication stays off until you confirm a code.")
                .font(.callout).foregroundStyle(Ink.support).fixedSize(horizontal: false, vertical: true)
            }
          }
        }
        if enabled == true || enrollment != nil {
          TextField("6-digit code", text: $code).textContentType(.oneTimeCode)
            .onChange(of: code) {
              let digits = String(code.filter(\.isNumber).prefix(6))
              if digits != code { code = digits }
            }
        }
        HStack {
          Spacer()
          Button("Cancel") { cancel() }.disabled(busy)
          Button(submitTitle) { submit() }
            .buttonStyle(.borderedProminent)
            .keyboardShortcut(.defaultAction)
            .disabled(busy || password.isEmpty || ((enabled == true || enrollment != nil) && code.count != 6))
        }
      }
      InlineError(message: error)
    } header: {
      Text("Two-factor authentication")
    }
    .task {
      do {
        enabled = try await model.api.call("auth/state")["totpEnabled"].flag
      } catch { self.error = model.generalMessage(error) }
    }
  }

  private var submitTitle: String {
    if busy { return "Saving…" }
    if enabled == true { return "Turn Off Authenticator" }
    return enrollment == nil ? "Continue" : "Turn On Authenticator"
  }

  private func cancel() {
    editing = false
    enrollment = nil
    password = ""
    code = ""
    error = nil
  }

  private func submit() {
    busy = true
    error = nil
    Task {
      defer { busy = false }
      do {
        let fields: Value = ["password": .string(password), "totpCode": .string(code)]
        if enabled == true {
          _ = try await model.api.call("auth/totp/disable", method: "POST", body: fields)
          enabled = false
        } else if enrollment != nil {
          _ = try await model.api.call("auth/totp/confirm", method: "POST", body: fields)
          enabled = true
        } else {
          let reply = try await model.api.call(
            "auth/totp/start", method: "POST", body: ["password": .string(password)])
          enrollment = (reply["totpUri"].text, reply["totpSecret"].text)
          return
        }
        cancel()
      } catch {
        code = ""
        self.error = model.generalMessage(error)
      }
    }
  }
}

/// A QR code for an authenticator link, drawn crisp at any size.
private struct AccountQRCode: View {
  let text: String
  var body: some View {
    if let image = Self.render(text) {
      Image(nsImage: image).interpolation(.none).resizable().aspectRatio(1, contentMode: .fit)
        .padding(8).background(Color.white, in: RoundedRectangle(cornerRadius: 8))
        .accessibilityLabel("QR code for your authenticator app")
    } else {
      Text("The QR code could not be drawn. Enter the key instead.").foregroundStyle(Ink.support)
    }
  }

  static func render(_ text: String) -> NSImage? {
    let filter = CIFilter.qrCodeGenerator()
    filter.message = Data(text.utf8)
    filter.correctionLevel = "M"
    guard let output = filter.outputImage,
      let cg = CIContext().createCGImage(output, from: output.extent)
    else { return nil }
    return NSImage(cgImage: cg, size: NSSize(width: output.extent.width, height: output.extent.height))
  }
}

// MARK: - Devices

/// Every sign-in, newest use first: rename one, or sign it out. Signing this Mac out signs you out here.
private struct AccountDevices: View {
  let model: Workspace
  @Binding var devices: [Value]?
  @Binding var error: String?
  let reload: () async -> Void
  @State private var renaming: Value?
  @State private var newName = ""
  @State private var revoking: Value?

  private static let channels = [
    "webpush": "Browser notifications", "apns": "Apple notifications", "fcm": "Android notifications",
  ]

  var body: some View {
    Section {
      if let devices {
        ForEach(devices, id: \.self) { device in
          HStack(alignment: .top, spacing: 10) {
            Image(systemName: icon(device)).foregroundStyle(Ink.accent).frame(width: 20).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 3) {
              HStack(spacing: 6) {
                Text(name(device)).lineLimit(1)
                if device["current"].flag { Badge(text: "This Mac", tone: .accent) }
                if device["active"].flag && !device["current"].flag { Badge(text: "In use") }
              }
              Text(detail(device)).font(.callout).foregroundStyle(Ink.support)
                .fixedSize(horizontal: false, vertical: true)
            }
            Spacer()
            IconButton("Rename \(name(device))", systemImage: "pencil") {
              newName = device["label"].text
              renaming = device
            }
            IconButton("Sign out \(name(device))", systemImage: "rectangle.portrait.and.arrow.right", role: .destructive)
            { revoking = device }
          }
          .accessibilityElement(children: .contain)
        }
      } else if error == nil {
        ProgressView().controlSize(.small)
      }
      InlineError(message: error)
    } header: {
      Text("Devices")
    } footer: {
      Text("Every browser and app signed in to Rei. Notifications wait while you are using any of them.")
        .font(.callout).foregroundStyle(Ink.support)
    }
    .alert(
      "Rename device", isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } }),
      presenting: renaming
    ) { device in
      TextField("Device name", text: $newName)
      Button("Cancel", role: .cancel) {}
      Button("Rename") { rename(device) }.disabled(newName.trimmingCharacters(in: .whitespaces).isEmpty)
    }
    .confirmDestructive(
      $revoking,
      title: { $0["current"].flag ? "Sign out this Mac?" : "Sign out “\(name($0))”?" },
      message: {
        $0["current"].flag
          ? "Rei for Mac signs out here. Sign in again to keep using it."
          : "That device is signed out and has to sign in again. Its notifications stop."
      },
      action: "Sign Out"
    ) { device in revoke(device) }
  }

  private func name(_ device: Value) -> String { device["label"].text.isEmpty ? "Unnamed device" : device["label"].text }

  private func icon(_ device: Value) -> String {
    switch device["kind"].text {
    case "macos": "laptopcomputer"
    case "ios": "iphone"
    case "android": "candybarphone"
    case "web": "globe"
    default: "desktopcomputer"
    }
  }

  private func detail(_ device: Value) -> String {
    var text = "Last used \(Format.generalAgo(device["lastSeenAt"].numeric))"
    let channels = device["channels"].list.map { channel in
      let kind = Self.channels[channel["kind"].text] ?? channel["kind"].text
      switch channel["state"].text {
      case "not_configured": return kind + " (not set up on this server)"
      case "failing": return kind + " (failing)"
      default: return kind
      }
    }
    if !channels.isEmpty { text += " · " + channels.joined(separator: ", ") }
    if let lending = Self.lending(device["link"]) { text += " · " + lending }
    return text
  }

  /// What a native device lends over its link (ADR 0033); nil for a device that cannot lend.
  static func lending(_ link: Value) -> String? {
    func isObject(_ value: Value) -> Bool {
      if case .object = value { return true }
      return false
    }
    guard isObject(link) else { return nil }
    guard link["online"].flag, isObject(link["offers"]) else { return "Not linked" }
    let offers = link["offers"]
    var parts: [String] = []
    if isObject(offers["browser"]) { parts.append(offers["browser"]["name"].text) }
    let folders = offers["workspace"]["folders"].list.count
    if folders > 0 { parts.append(folders == 1 ? "1 folder" : "\(folders) folders") }
    let servers = offers["mcp"].list.count
    if servers > 0 { parts.append(servers == 1 ? "1 MCP server" : "\(servers) MCP servers") }
    return parts.isEmpty ? "Linked, lending nothing" : "Lending: " + parts.joined(separator: ", ")
  }

  private func rename(_ device: Value) {
    let label = String(newName.trimmingCharacters(in: .whitespacesAndNewlines).prefix(60))
    Task {
      do {
        _ = try await model.api.call(
          "devices/" + device["id"].text.segment, method: "PATCH", body: ["label": .string(label)])
        await reload()
      } catch { self.error = model.generalMessage(error) }
    }
  }

  private func revoke(_ device: Value) {
    Task {
      do {
        _ = try await model.api.call("devices/" + device["id"].text.segment, method: "DELETE")
        if device["current"].flag {
          await GeneralSession.signOut(model, revoke: false)
        } else {
          await reload()
        }
      } catch { self.error = model.generalMessage(error) }
    }
  }
}
