@preconcurrency import AuthenticationServices
import SwiftUI
@preconcurrency import UserNotifications

extension Data {
  init?(web: String) {
    let s = web.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
    self.init(base64Encoded: s + String(repeating: "=", count: (4 - s.count % 4) % 4))
  }
  var web: Value {
    .string(
      base64EncodedString().replacingOccurrences(of: "+", with: "-")
        .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: ""))
  }
}

@MainActor
final class Passkey: NSObject, ASAuthorizationControllerDelegate, ASAuthorizationControllerPresentationContextProviding
{
  private var pending: CheckedContinuation<Value, Error>?
  private var window: NSWindow?
  private var controller: ASAuthorizationController?

  /// Signs in with a passkey, or with `password` registers a new one called `label` (default "Rei for Mac").
  func authorize(_ api: API, password: String? = nil, label: String? = nil) async throws -> Value {
    let path = password == nil ? "auth/passkeys/login" : "auth/passkeys/register"
    let fields: Value = password.map { ["password": .string($0)] } ?? [:]
    let result = try await api.call(path + "/options", method: "POST", body: fields)
    let options = result["options"]
    let relyingParty = password == nil ? options["rpId"].text : options["rp"]["id"].text
    guard api.origin.scheme == "https", let host = api.origin.host(),
      !relyingParty.isEmpty, host == relyingParty || host.hasSuffix("." + relyingParty),
      let challenge = Data(web: options["challenge"].text), !challenge.isEmpty,
      let window = NSApp.keyWindow ?? NSApp.mainWindow
    else {
      throw ClientError.server("Passkeys require an HTTPS server with a matching associated domain.")
    }
    self.window = window
    let provider = ASAuthorizationPlatformPublicKeyCredentialProvider(relyingPartyIdentifier: relyingParty)
    let request: ASAuthorizationRequest
    if password != nil {
      guard let user = Data(web: options["user"]["id"].text) else { throw ClientError.incompatible }
      request = provider.createCredentialRegistrationRequest(
        challenge: challenge, name: options["user"]["name"].text, userID: user)
    } else {
      let assertion = provider.createCredentialAssertionRequest(challenge: challenge)
      assertion.allowedCredentials = options["allowCredentials"].list.compactMap { entry in
        Data(web: entry["id"].text).map { ASAuthorizationPlatformPublicKeyCredentialDescriptor(credentialID: $0) }
      }
      request = assertion
    }
    let response = try await withCheckedThrowingContinuation { continuation in
      pending = continuation
      controller = ASAuthorizationController(authorizationRequests: [request])
      controller?.presentationContextProvider = self
      controller?.delegate = self
      controller?.performRequests()
    }
    var body: Value = ["challengeId": result["challengeId"], "response": response]
    let name = label?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    body[password == nil ? "deviceLabel" : "label"] = .string(name.isEmpty ? "Rei for Mac" : String(name.prefix(60)))
    return try await api.call(path, method: "POST", body: body)
  }

  func presentationAnchor(for controller: ASAuthorizationController) -> ASPresentationAnchor { window! }

  func authorizationController(
    controller: ASAuthorizationController, didCompleteWithAuthorization authorization: ASAuthorization
  ) {
    var payload: Value = ["type": "public-key", "clientExtensionResults": [:], "authenticatorAttachment": "platform"]
    if let credential = authorization.credential as? ASAuthorizationPlatformPublicKeyCredentialAssertion {
      payload["id"] = credential.credentialID.web
      payload["response"] = [
        "clientDataJSON": credential.rawClientDataJSON.web, "userHandle": credential.userID.web,
        "authenticatorData": credential.rawAuthenticatorData.web, "signature": credential.signature.web,
      ]
    } else if let credential = authorization.credential as? ASAuthorizationPlatformPublicKeyCredentialRegistration,
      let attestation = credential.rawAttestationObject
    {
      payload["id"] = credential.credentialID.web
      payload["response"] = ["clientDataJSON": credential.rawClientDataJSON.web, "attestationObject": attestation.web]
    } else {
      finish(.failure(ClientError.incompatible))
      return
    }
    payload["rawId"] = payload["id"]
    finish(.success(payload))
  }

  func authorizationController(controller: ASAuthorizationController, didCompleteWithError error: Error) {
    finish(.failure(error))
  }

  private func finish(_ outcome: Result<Value, Error>) {
    pending?.resume(with: outcome)
    pending = nil
    controller = nil
    window = nil
  }
}

struct RegisterPasskey: View {
  let model: Workspace
  let refresh: () -> Void
  @State private var password = ""
  @State private var busy = false
  var body: some View {
    DisclosureGroup("Add a Mac passkey") {
      SecureField("Account password", text: $password)
      Button("Register Passkey") {
        Task {
          busy = true
          defer {
            password = ""
            busy = false
          }
          do {
            _ = try await Passkey().authorize(model.api, password: password)
            refresh()
          } catch { model.report(error) }
        }
      }.disabled(password.isEmpty || busy)
    }.padding().paper()
  }
}

struct NotificationPreferences: View {
  @AppStorage("alerts") private var enabled = false
  @State private var error: String?
  var body: some View {
    VStack(alignment: .leading) {
      Toggle("Notify me while Rei is in the background", isOn: $enabled)
        .onChange(of: enabled) {
          guard enabled else { return }
          Task {
            do {
              enabled = try await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound])
              error = enabled ? nil : "Allow alerts for Rei in System Settings."
            } catch {
              enabled = false
              self.error = error.localizedDescription
            }
          }
        }
      Text("Replies, approvals and browser requests while the app is running.").foregroundStyle(Ink.support)
      if let error { Text(error).foregroundStyle(Ink.error) }
    }.frame(maxWidth: .infinity, alignment: .leading).padding().paper()
  }
}

final class Alerts: NSObject, UNUserNotificationCenterDelegate, Sendable {
  static let shared = Alerts()
  @MainActor static func send(id: String, title: String) {
    guard UserDefaults.standard.bool(forKey: "alerts"), !NSApp.isActive || NSApp.mainWindow?.isVisible != true else {
      return
    }
    let content = UNMutableNotificationContent()
    content.title = "Rei"
    content.body = title
    content.sound = .default
    content.userInfo = ["chat": id]
    UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: id, content: content, trigger: nil))
  }

  func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
    let info = response.notification.request.content.userInfo
    guard let id = (info["chat"] ?? info["sessionId"]) as? String else { return }
    await MainActor.run {
      NSApp.activate(ignoringOtherApps: true)
      NotificationCenter.default.post(name: .init("OpenReiChat"), object: id)
    }
  }
}
