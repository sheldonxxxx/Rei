import SwiftUI
import WebKit

/// Runs a Canvas Space's own HTML in an isolated web view, with the same message bridge web's sandboxed iframe uses.
///
/// Isolation: a non-persistent data store, a unique `rei-canvas://` origin served by a `WKURLSchemeHandler` with a real
/// HTTP `Content-Security-Policy` header (including `sandbox allow-scripts`), and every navigation refused. The
/// document never sees the device token: Library files it asks for are fetched here and handed over as bytes. Messages
/// are accepted only with this frame's nonce and a known type, as in web.
struct CanvasDocument: Equatable {
  let url: URL
  let html: String
  let csp: String
}

struct SpaceCanvas: View {
  let detail: Value
  let model: Workspace
  /// A data change from the Canvas: `{op, path, value?, clearPath?}`. Returns the new revision.
  let mutate: @MainActor (Value) async throws -> Double
  /// An action from the Canvas: name and context.
  let action: @MainActor (String, Value) async throws -> Void
  let openLink: @MainActor (String) -> Void

  @State private var document: CanvasDocument?
  @State private var pendingExternalURL: URL?
  @State private var loadError: String?
  @State private var runtimeError: String?
  @State private var height: CGFloat = 420
  @State private var painted = false
  @State private var showFallback = false
  @State private var attempt = 0
  @State private var nonce = SpaceCanvas.makeNonce()
  @Environment(\.colorScheme) private var scheme

  private var space: Value { detail["space"] }
  /// Reload when the source, CDN policy or status changes; data changes go over the bridge.
  private var frameKey: String {
    "\(detail["canvasHtml"].text.hashValue)|\(space["canvasAllowCdn"].flag)|\(space["status"].text)|\(attempt)"
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      if let runtimeError {
        HStack(alignment: .firstTextBaseline) {
          Label("This Canvas hit an error: \(runtimeError)", systemImage: "exclamationmark.triangle")
            .foregroundStyle(Ink.attention).textSelection(.enabled)
          Spacer()
          Button(showFallback ? "Hide Text Version" : "Show Text Version") { showFallback.toggle() }
          Button("Dismiss") { self.runtimeError = nil }
        }.font(.callout)
      }
      if let loadError {
        VStack(alignment: .leading, spacing: 8) {
          Label("The Canvas couldn’t load: \(loadError)", systemImage: "exclamationmark.triangle")
            .foregroundStyle(Ink.error)
          Button("Try Again") { attempt += 1 }
          fallback
        }
      } else if let document {
        SpaceCanvasWeb(
          document: document, nonce: nonce, scheme: scheme == .dark ? "dark" : "light",
          data: detail["dataModel"], revision: space["revision"].numeric, model: model,
          height: $height, painted: $painted, error: $runtimeError, mutate: mutate, action: action,
          openLink: openLink,
          confirmExternalLink: { url in
            if pendingExternalURL == nil { pendingExternalURL = url }
          }
        )
        .frame(height: height)
        .overlay { if !painted { ProgressView("Loading Canvas…").frame(maxWidth: .infinity, maxHeight: .infinity).background(Ink.canvas) } }
        .clipShape(RoundedRectangle(cornerRadius: 12))
        .overlay { RoundedRectangle(cornerRadius: 12).strokeBorder(Ink.divider) }
        if showFallback { fallback }
      } else {
        ProgressView("Loading Canvas…").frame(maxWidth: .infinity, minHeight: 200)
      }
      DisclosureGroup("Source") {
        SidewaysScroll {
          Text(verbatim: detail["canvasHtml"].text).font(.system(size: 12, design: .monospaced))
            .textSelection(.enabled).fixedSize().padding(10)
        }.frame(maxHeight: 320).background(Ink.inset, in: RoundedRectangle(cornerRadius: 10))
      }.foregroundStyle(Ink.support)
    }
    .task(id: frameKey) { await load() }
    .alert(
      "Open external link?",
      isPresented: Binding(get: { pendingExternalURL != nil }, set: { if !$0 { pendingExternalURL = nil } }),
      presenting: pendingExternalURL
    ) { url in
      Button("Cancel", role: .cancel) { pendingExternalURL = nil }
      Button("Open") {
        pendingExternalURL = nil
        NSWorkspace.shared.open(url)
      }
    } message: { url in
      let text = url.absoluteString
      Text(text.count > 300 ? String(text.prefix(300)) + "…" : text)
    }
  }

  private var fallback: some View {
    Reading(text: detail["fallback"].text, model: model).padding(12)
      .background(Ink.inset, in: RoundedRectangle(cornerRadius: 10))
  }

  private func load() async {
    loadError = nil
    document = nil
    painted = false
    nonce = Self.makeNonce()
    do {
      let reply = try await model.api.document(
        "spaces/\(space["id"].text.segment)/canvas",
        query: ["nonce": nonce, "k": String(abs(frameKey.hashValue)), "scheme": scheme == .dark ? "dark" : "light"])
      try Task.checkCancellation()
      document = CanvasDocument(
        url: URL(string: "rei-canvas://\(UUID().uuidString.lowercased())/index.html")!,
        html: reply.text,
        csp: Self.policyHeader(reply.headers["content-security-policy"]))
    } catch {
      if !Task.isCancelled { loadError = error.localizedDescription }
    }
  }

  static let strictCSP =
    "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'"

  /// Builds the real HTTP `Content-Security-Policy` header served to WebKit (dropping `frame-ancestors`, which only
  /// applies to embedded frames, and ensuring `sandbox allow-scripts` is enforced).
  static func policyHeader(_ raw: String?) -> String {
    let cleaned = (raw ?? "")
      .replacingOccurrences(of: "[\r\n\0]", with: " ", options: .regularExpression)
      .trimmingCharacters(in: .whitespacesAndNewlines)
    let directives = cleaned.split(separator: ";")
      .map { $0.trimmingCharacters(in: .whitespaces) }
      .filter { d in !d.isEmpty && !d.lowercased().hasPrefix("frame-ancestors") }
    guard !directives.isEmpty else { return strictCSP }
    if directives.contains(where: { $0.lowercased().hasPrefix("sandbox") }) {
      return directives.joined(separator: "; ")
    }
    return (["sandbox allow-scripts"] + directives).joined(separator: "; ")
  }

  static func makeNonce() -> String {
    var bytes = [UInt8](repeating: 0, count: 18)
    _ = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
    return Data(bytes).base64EncodedString().replacingOccurrences(of: "+", with: "-")
      .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
  }
}

@MainActor
private final class CanvasSchemeHandler: NSObject, WKURLSchemeHandler {
  var document: CanvasDocument?

  func webView(_ webView: WKWebView, start urlSchemeTask: any WKURLSchemeTask) {
    guard let doc = document, urlSchemeTask.request.url == doc.url,
      let response = HTTPURLResponse(
        url: doc.url, statusCode: 200, httpVersion: "HTTP/1.1",
        headerFields: [
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": doc.csp,
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
        ])
    else {
      urlSchemeTask.didFailWithError(URLError(.noPermissionsToReadFile))
      return
    }
    urlSchemeTask.didReceive(response)
    urlSchemeTask.didReceive(Data(doc.html.utf8))
    urlSchemeTask.didFinish()
  }

  func webView(_ webView: WKWebView, stop urlSchemeTask: any WKURLSchemeTask) {}
}

private struct SpaceCanvasWeb: NSViewRepresentable {
  let document: CanvasDocument
  let nonce: String
  let scheme: String
  let data: Value
  let revision: Double
  let model: Workspace
  @Binding var height: CGFloat
  @Binding var painted: Bool
  @Binding var error: String?
  let mutate: @MainActor (Value) async throws -> Double
  let action: @MainActor (String, Value) async throws -> Void
  let openLink: @MainActor (String) -> Void
  let confirmExternalLink: @MainActor (URL) -> Void

  /// Makes `window.parent.postMessage` reach the app and lets the app deliver messages as `message` events.
  private static let shim = """
    (function () {
      var handler = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.rei;
      if (!handler) return;
      var host = { postMessage: function (m) { try { handler.postMessage(JSON.parse(JSON.stringify(m))); } catch (e) {} } };
      try { window.parent = host; } catch (e) {}
      try { Object.defineProperty(window, "parent", { value: host, configurable: false }); } catch (e) {}
      window.__reiDeliver = function (m) { window.dispatchEvent(new MessageEvent("message", { data: m })); };
      window.__reiDeliverFile = function (nonce, callId, b64, mediaType) {
        var raw = atob(b64), bytes = new Uint8Array(raw.length);
        for (var i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
        window.__reiDeliver({ type: "rei:reply", nonce: nonce, callId: callId, ok: true,
          result: { bytes: bytes.buffer, mediaType: mediaType } });
      };
    })();
    """

  func makeCoordinator() -> Coordinator { Coordinator(self) }

  func makeNSView(context: Context) -> CanvasWebView {
    let config = WKWebViewConfiguration()
    config.websiteDataStore = .nonPersistent()
    config.limitsNavigationsToAppBoundDomains = false
    config.preferences.javaScriptCanOpenWindowsAutomatically = false
    let controller = WKUserContentController()
    controller.addUserScript(WKUserScript(source: Self.shim, injectionTime: .atDocumentStart, forMainFrameOnly: true))
    controller.add(context.coordinator, name: "rei")
    config.userContentController = controller
    config.setURLSchemeHandler(context.coordinator.schemeHandler, forURLScheme: "rei-canvas")
    context.coordinator.schemeHandler.document = document
    let view = CanvasWebView(frame: .zero, configuration: config)
    view.navigationDelegate = context.coordinator
    view.uiDelegate = context.coordinator
    view.setValue(false, forKey: "drawsBackground")
    view.allowsMagnification = true
    context.coordinator.webView = view
    view.load(URLRequest(url: document.url))
    return view
  }

  func updateNSView(_ view: CanvasWebView, context: Context) {
    let coordinator = context.coordinator
    coordinator.parent = self
    if coordinator.loaded != document {
      coordinator.loaded = document
      coordinator.schemeHandler.document = document
      coordinator.ready = false
      view.load(URLRequest(url: document.url))
      return
    }
    if coordinator.ready {
      if coordinator.sentScheme != scheme { coordinator.sendTheme() }
      if coordinator.sentRevision != revision || coordinator.sentData != data { coordinator.sendData() }
    }
  }

  static func dismantleNSView(_ view: CanvasWebView, coordinator: Coordinator) {
    view.configuration.userContentController.removeScriptMessageHandler(forName: "rei")
    view.stopLoading()
  }

  @MainActor
  final class Coordinator: NSObject, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate {
    var parent: SpaceCanvasWeb
    weak var webView: CanvasWebView?
    let schemeHandler = CanvasSchemeHandler()
    var loaded: CanvasDocument
    var ready = false
    var sentScheme: String?
    var sentRevision: Double?
    var sentData: Value?

    init(_ parent: SpaceCanvasWeb) {
      self.parent = parent
      loaded = parent.document
    }

    // Only the initial main-frame load of the active document URL is allowed; links go through `rei:open-link`.
    func webView(
      _ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
      decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void
    ) {
      let allowed =
        action.targetFrame?.isMainFrame == true
        && action.navigationType == .other
        && action.request.url == loaded.url
      decisionHandler(allowed ? .allow : .cancel)
    }

    func webView(
      _ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
      for action: WKNavigationAction, windowFeatures: WKWindowFeatures
    ) -> WKWebView? { nil }

    // A Canvas that never posts `rei:ready` still shows once its page has loaded.
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
      Task { @MainActor in
        try? await Task.sleep(for: .milliseconds(400))
        self.parent.painted = true
      }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
      parent.error = "The Canvas stopped responding."
      ready = false
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
      guard let body = message.body as? [String: Any],
        let json = try? JSONSerialization.data(withJSONObject: body),
        let msg = try? JSONDecoder().decode(Value.self, from: json),
        msg["nonce"].text == parent.nonce
      else { return }
      let callID = msg["callId"].text
      switch msg["type"].text {
      case "rei:ready":
        ready = true
        parent.painted = true
        sendTheme()
        sendData()
      case "rei:resize":
        let h = msg["height"].numeric
        if h.isFinite && h > 0 {
          parent.height = CGFloat(max(300, min(CanvasWebView.tallest, ceil(h) + 12)))
          webView?.pageFits = ceil(h) + 12 <= CanvasWebView.tallest
        }
      case "rei:error":
        if case .string(let text) = msg["message"] { parent.error = text }
      case "rei:open-link":
        let url = msg["url"].text.trimmingCharacters(in: .whitespaces)
        if let components = URLComponents(string: url),
          let scheme = components.scheme?.lowercased(), ["http", "https"].contains(scheme),
          let host = components.host, !host.isEmpty, let target = components.url
        {
          parent.confirmExternalLink(target)
        } else if url.hasPrefix("space:") || url.hasPrefix("page:") || url.hasPrefix("file:") {
          parent.openLink(url)
        }
      case "rei:file":
        guard !callID.isEmpty else { return }
        Task { await file(callID, ref: msg["ref"].text) }
      case "rei:mutate":
        let op = msg["op"].text
        let path = msg["path"].text
        guard ["set", "toggle", "append", "remove"].contains(op), path.hasPrefix("/") else {
          if !callID.isEmpty { reply(callID, ok: false, error: "Invalid mutate operation.") }
          return
        }
        var change: Value = ["op": .string(op), "path": .string(path)]
        if msg.fields["value"] != nil { change["value"] = msg["value"] }
        if case .string(let clear) = msg["clearPath"] { change["clearPath"] = .string(clear) }
        Task {
          do {
            let revision = try await parent.mutate(change)
            if !callID.isEmpty { reply(callID, ok: true, result: ["revision": .number(revision)]) }
          } catch {
            if !callID.isEmpty { reply(callID, ok: false, error: error.localizedDescription) }
          }
        }
      case "rei:action":
        let name = msg["name"].text.trimmingCharacters(in: .whitespaces)
        guard !name.isEmpty else {
          if !callID.isEmpty { reply(callID, ok: false, error: "Action name is required.") }
          return
        }
        let context = msg["context"].fields.isEmpty ? Value.object([:]) : msg["context"]
        Task {
          do {
            try await parent.action(name, context)
            if !callID.isEmpty { reply(callID, ok: true, result: ["ok": .bool(true)]) }
          } catch {
            if !callID.isEmpty { reply(callID, ok: false, error: error.localizedDescription) }
          }
        }
      default: break
      }
    }

    private func file(_ callID: String, ref raw: String) async {
      let trimmed = raw.trimmingCharacters(in: .whitespaces)
      let normalized =
        !trimmed.contains(":") && trimmed.wholeMatch(of: /[A-Za-z0-9_-]+/) != nil ? "file:" + trimmed : trimmed
      guard let m = normalized.wholeMatch(of: /file:([A-Za-z0-9_-]+)(?:@([A-Za-z0-9_-]+))?/) else {
        reply(callID, ok: false, error: "Invalid Library file reference.")
        return
      }
      let id = String(m.output.1)
      let path = m.output.2.map { "files/\(id)/versions/\($0)/content" } ?? "files/\(id)/content"
      do {
        let file = try await parent.model.api.bytes(path, query: ["thumbnail": "1"])
        guard file.data.count <= 15 * 1024 * 1024 else {
          reply(callID, ok: false, error: "Library file exceeds 15 MiB Canvas bridge limit.")
          return
        }
        let script =
          "window.__reiDeliverFile(\(Self.js(.string(parent.nonce))), \(Self.js(.string(callID))), \"\(file.data.base64EncodedString())\", \(Self.js(.string(file.mediaType))))"
        webView?.evaluateJavaScript(script, completionHandler: nil)
      } catch {
        reply(callID, ok: false, error: error.localizedDescription)
      }
    }

    func sendTheme() {
      sentScheme = parent.scheme
      let dark = parent.scheme == "dark"
      let tokens: Value = [
        "--background": .string(dark ? "#1c1a19" : "#f7f5f1"), "--foreground": .string(dark ? "#eee9e2" : "#292725"),
        "--card": .string(dark ? "#302c29" : "#fffefc"), "--card-foreground": .string(dark ? "#eee9e2" : "#292725"),
        "--primary": .string(dark ? "#ae9680" : "#736052"), "--primary-foreground": .string(dark ? "#1c1a19" : "#fffefc"),
        "--secondary": .string(dark ? "#242120" : "#eeeae5"), "--secondary-foreground": .string(dark ? "#eee9e2" : "#292725"),
        "--muted": .string(dark ? "#242120" : "#eeeae5"), "--muted-foreground": .string(dark ? "#b3aaa1" : "#716b65"),
        "--accent": .string(dark ? "#544b45" : "#ded7cf"), "--accent-foreground": .string(dark ? "#eee9e2" : "#292725"),
        "--border": .string(dark ? "#49423d" : "#dcd6ce"), "--destructive": .string(dark ? "#ed998f" : "#a93636"),
        "--radius": "0.75rem",
      ]
      deliver(["type": "rei:theme", "scheme": .string(parent.scheme), "tokens": tokens])
    }

    func sendData() {
      sentRevision = parent.revision
      sentData = parent.data
      deliver(["type": "rei:data", "data": parent.data, "revision": .number(parent.revision)])
    }

    private func reply(_ callID: String, ok: Bool, result: Value = .null, error: String? = nil) {
      var message: Value = ["type": "rei:reply", "callId": .string(callID), "ok": .bool(ok)]
      if ok { message["result"] = result } else { message["error"] = .string(error ?? "Host call failed") }
      deliver(message)
    }

    private func deliver(_ message: Value) {
      var message = message
      message["nonce"] = .string(parent.nonce)
      webView?.evaluateJavaScript("window.__reiDeliver && window.__reiDeliver(\(Self.js(message)))", completionHandler: nil)
    }

    /// JSON is valid JavaScript; escaping U+2028/2029 keeps it valid inside a script string.
    static func js(_ value: Value) -> String {
      let data = (try? JSONEncoder().encode(value)) ?? Data("null".utf8)
      return String(decoding: data, as: UTF8.self).replacingOccurrences(of: "\u{2028}", with: "\\u2028")
        .replacingOccurrences(of: "\u{2029}", with: "\\u2029")
    }
  }
}

/// The canvas grows to its page's height, so the page itself has nothing to scroll; a plain web view would still take
/// every scroll and the Space around it could not scroll while the pointer is over the canvas. Up-and-down scrolls go
/// to the Space while the page fits; sideways ones, and every scroll on a page taller than the canvas, stay here.
final class CanvasWebView: WKWebView {
  static let tallest: CGFloat = 2400
  var pageFits = true

  override func scrollWheel(with event: NSEvent) {
    let upDown = abs(event.scrollingDeltaY) >= abs(event.scrollingDeltaX)
    if pageFits && upDown, let outer = enclosingScrollView ?? nextResponder {
      outer.scrollWheel(with: event)
    } else {
      super.scrollWheel(with: event)
    }
  }
}
