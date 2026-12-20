import SwiftUI

/// Watches the gateway's resumable ChatGPT sign-in, like web's useOpenAiOAuth: start opens the system browser, status is
/// polled each second while an attempt is pending, and a pasted return address finishes it when the browser cannot
/// reach Rei's callback. Leaving the view never cancels sign-in.
@MainActor @Observable
final class ProviderOpenAISignIn {
  var pending = false
  var authorizationURL = ""
  var busy = false
  var error: String?
  /// True once an attempt this view watched finished without an error.
  var connected = false
  @ObservationIgnored private let model: Workspace
  @ObservationIgnored private var generation = 0
  @ObservationIgnored private var poller: Task<Void, Never>?
  @ObservationIgnored var settled: (() async -> Void)?

  init(model: Workspace) { self.model = model }

  /// Picks up an attempt started earlier (in this app, another client, or before a relaunch).
  func attach() {
    generation += 1
    poll(generation, notify: false, wait: false)
  }

  func detach() {
    generation += 1
    poller?.cancel()
    poller = nil
  }

  func start() async {
    guard !busy, !pending else { return }
    generation += 1
    let mine = generation
    poller?.cancel()
    busy = true
    error = nil
    connected = false
    defer { if mine == generation { busy = false } }
    do {
      let result = try await model.api.call("providers/openai/oauth/start", method: "POST", body: [:])
      guard mine == generation else { return }
      let address = result["authorizationUrl"].text
      guard address.lowercased().hasPrefix("https://") else { throw ClientError.incompatible }
      pending = true
      authorizationURL = address
      if !ProviderFormat.open(address) {
        error = "Couldn’t open your browser. Use Open Sign-in Page to try again."
      }
      poll(mine, notify: true, wait: true)
    } catch {
      if mine == generation { fail(error) }
    }
  }

  /// Opens the pending attempt's page again.
  func reopen() {
    if !ProviderFormat.open(authorizationURL) { error = "Couldn’t open your browser." }
  }

  /// Finishes sign-in with the address the browser ended on. Returns true when the gateway accepted it.
  func submit(_ address: String) async -> Bool {
    guard !busy, pending, let start = URL(string: authorizationURL) else { return false }
    generation += 1
    let mine = generation
    poller?.cancel()
    busy = true
    error = nil
    defer {
      if mine == generation {
        busy = false
        poll(mine, notify: true, wait: false)
      }
    }
    do {
      let body = try SignInReturn.payload(start: start, address: address, connector: false)
      try await model.api.call("providers/openai/oauth/callback", method: "POST", body: body)
      return mine == generation
    } catch {
      if mine == generation { fail(error) }
      return false
    }
  }

  func cancel() async -> Bool {
    generation += 1
    let mine = generation
    poller?.cancel()
    busy = true
    error = nil
    defer { if mine == generation { busy = false } }
    do {
      try await model.api.call("providers/openai/oauth", method: "DELETE")
      guard mine == generation else { return false }
      pending = false
      authorizationURL = ""
      return true
    } catch {
      if mine == generation {
        fail(error)
        if pending { poll(mine, notify: true, wait: true) }
      }
      return false
    }
  }

  private func fail(_ failure: Error) {
    if case ClientError.expired = failure { model.report(failure) } else { error = failure.localizedDescription }
  }

  private func poll(_ mine: Int, notify: Bool, wait: Bool) {
    poller?.cancel()
    poller = Task { [weak self] in
      var notifyNow = notify
      var waitNow = wait
      while !Task.isCancelled {
        if waitNow { try? await Task.sleep(for: .seconds(1)) }
        waitNow = true
        guard let self, !Task.isCancelled, self.generation == mine else { return }
        do {
          let status = try await self.model.api.call("providers/openai/oauth/status")
            .decoded(APIModels.OpenAiOAuthStatus.self)
          guard !Task.isCancelled, self.generation == mine else { return }
          self.pending = status.pending
          if self.pending {
            if let address = status.authorizationUrl, !address.isEmpty { self.authorizationURL = address }
            notifyNow = true
            continue
          }
          self.authorizationURL = ""
          if let failure = status.error, !failure.isEmpty {
            self.error = failure
          } else if notifyNow {
            self.connected = true
          }
          if notifyNow { await self.settled?() }
          return
        } catch {
          guard !Task.isCancelled, self.generation == mine else { return }
          self.fail(error)
          if case ClientError.expired = error { return }
          if !self.pending { return }
        }
      }
    }
  }
}

/// The waiting state of a ChatGPT sign-in: reopen the page, paste the return address, or cancel.
struct ProviderOAuthPanel: View {
  @Bindable var oauth: ProviderOpenAISignIn
  @State private var address = ""
  @State private var pasting = false

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack(spacing: 8) {
        ProgressView().controlSize(.small)
        Text("Waiting for you to sign in to ChatGPT in your browser…").font(.body.weight(.medium))
      }
      Text("Rei finishes connecting on its own when the browser returns. If the last page can’t connect, copy its full address from the browser’s address bar and paste it here.")
        .font(.callout).foregroundStyle(Ink.support).fixedSize(horizontal: false, vertical: true)
      HStack {
        Button("Open Sign-in Page", systemImage: "safari") { oauth.reopen() }.disabled(oauth.busy)
        Button("Paste Return Address…") { pasting.toggle() }.disabled(oauth.busy)
        Spacer()
        Button("Cancel Sign-in", role: .cancel) {
          Task { if await oauth.cancel() { address = "" } }
        }.disabled(oauth.busy)
      }
      if pasting {
        HStack {
          SecureField("Full return address, starting with http", text: $address)
            .onSubmit { finish() }
          Button("Finish Sign-in") { finish() }
            .buttonStyle(.borderedProminent).disabled(address.isEmpty || oauth.busy)
        }
      }
      InlineError(message: oauth.error)
    }
  }

  private func finish() {
    guard !address.isEmpty else { return }
    Task {
      if await oauth.submit(address) {
        address = ""
        pasting = false
      }
    }
  }
}
