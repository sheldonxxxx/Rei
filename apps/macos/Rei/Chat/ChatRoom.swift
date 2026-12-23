import SwiftUI

/// State one open chat shares between the transcript, the composer, the Inspector and the browser panel: the run trace,
/// what the Inspector should show, the side panels, and settings read from the server.
@MainActor @Observable
final class ChatRoom: Identifiable {
  let id: String
  /// Newest first, as the server sends them.
  var runs: [ChatRun] = []
  var traceNext: String?
  var olderRuns: [ChatRun] = []
  var traceLoaded = false
  var traceError: String?
  var olderTraceError: String?
  var loadingOlder = false

  struct Focus: Equatable {
    var run: String?
    var step: String?
    var nonce = UUID()
  }
  /// Set to open the Inspector at a run or step.
  var inspect: Focus?
  /// The browser panel beside the chat, and whether it is expanded over the chat.
  var browserOpen = false {
    didSet { if !browserOpen { browserExpanded = false } }
  }
  var browserExpanded = false
  /// Rises when a takeover card asks the panel to take over now; the panel answers each rise once.
  var takeoverSignal = 0
  var takeoverHandled = 0
  /// What a message sent while a reply runs does by default (Settings > Runtime).
  var whenBusy = "steer"
  var agent = ChatAgentInfo()
  var modelLabels: [String: String] = [:]
  var defaultModel: String?
  /// The model catalog for the composer's model menu: ids, the server default, efforts each model supports.
  var modelIDs: [String] = []
  var defaultModelID = ""
  var thinkingLevels: Value = .null
  /// A draft to put back in the composer ("Use as draft").
  var restore: Message?
  struct Edit {
    let id: String
    var text: String
    var mentions, skills: [Value]
    var replyTo: MessageReference?
    var clearReplyTo = false
    init(_ message: Message) {
      id = message.id
      text = message.text
      mentions = message.mentions ?? []
      skills = message.selectedSkills ?? []
      replyTo = message.replyTo
    }
  }
  /// The message of yours being edited in the transcript.
  var edit: Edit?
  /// Forces the composer to take focus.
  var focusComposer = UUID()

  init(id: String) { self.id = id }

  var allRuns: [ChatRun] { runs + olderRuns.filter { old in !runs.contains { $0.id == old.id } } }
  var live: Bool { runs.contains(where: \.live) }

  func openInspector(run: String? = nil, step: String? = nil) {
    browserOpen = false
    inspect = Focus(run: run, step: step)
  }

  func loadTrace(_ api: API) async {
    do {
      let result = try await api.call("sessions/" + id.segment + "/trace")
      try Task.checkCancellation()
      runs = result["runs"].list.map(ChatRun.init)
      if olderRuns.isEmpty { traceNext = result["next"] == .null ? nil : result["next"].text }
      traceLoaded = true
      traceError = nil
    } catch is CancellationError {
    } catch {
      if !Task.isCancelled { traceError = error.localizedDescription }
    }
  }

  func loadOlderTrace(_ api: API, beforeInsert: (() -> Void)? = nil) async {
    guard let next = traceNext, !loadingOlder else { return }
    loadingOlder = true
    olderTraceError = nil
    defer { loadingOlder = false }
    do {
      let result = try await api.call("sessions/" + id.segment + "/trace", query: ["before": next])
      try Task.checkCancellation()
      beforeInsert?()
      olderRuns += result["runs"].list.map(ChatRun.init)
      let nextCursor = result["next"] == .null ? nil : result["next"].text
      traceNext = nextCursor == next ? nil : nextCursor
    } catch is CancellationError {
    } catch {
      if !Task.isCancelled {
        olderTraceError = error.localizedDescription
        traceError = error.localizedDescription
      }
    }
  }

  /// The agent record, the model labels and the busy-send default: read when the chat opens.
  func loadSettings(_ api: API, agentID: String) async {
    async let agents = try? api.call("agents")
    async let models = try? api.call("models")
    async let behavior = try? api.call("settings/behavior")
    if let list = await agents?["agents"].list, let found = list.first(where: { $0["id"].text == agentID }) {
      agent = ChatAgentInfo(value: found)
    }
    if let catalog = await models {
      modelLabels = catalog["labels"].fields.mapValues(\.text)
      let all = catalog["models"].list.map(\.text)
      modelIDs = all
      defaultModelID = catalog["default"].text
      thinkingLevels = catalog["thinkingLevels"]
      defaultModel =
        all.contains(catalog["default"].text)
        ? catalog["default"].text : all.isEmpty ? "No models available" : "Default unavailable"
    }
    if let mode = await behavior?["settings"]["chat"]["whenBusy"].text, !mode.isEmpty { whenBusy = mode }
  }
}
