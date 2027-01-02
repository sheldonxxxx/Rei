import AppKit
import SwiftUI
import UniformTypeIdentifiers

/// The message box, laid out as on web: add, text and Send in one box with files and skills above the text, and the
/// model, permissions, folder and context usage in a quiet row under it. Return sends, Shift-Return adds a line, and
/// ⌘Return sends with the other Steer/Queue choice while a reply runs.
struct Composer: View {
  @Bindable var model: Workspace
  let id: String
  let view: Conversation
  let room: ChatRoom
  @State private var cursor = 0
  @State private var picker: ComposerPicker?
  @State private var active = 0
  @State private var importing = false
  @State private var library = false
  @State private var requested: String?
  @State private var focusToken = UUID()
  @State private var pickerRegion = ComposerPickerRegion()
  @State private var listRegion = ComposerPickerRegion()
  @State private var pickerMonitor: Any?
  @State private var voice: VoiceSession?
  @State private var voiceCursor = 0
  @State private var voiceAutoSend = false
  @State private var voiceLanguage = ""
  @State private var voiceVocabulary: [String] = []
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private var text: String { model.drafts[id] ?? "" }
  private var mentions: [Value] { model.mentions[id] ?? [] }
  private var files: [Value] { model.files[id] ?? [] }
  private var skills: [Value] { model.skills[id] ?? [] }
  private var queued: Bool { model.messages.contains { $0.role == "user" && $0.status == "pending" } }

  var body: some View {
    VStack(spacing: 4) {
      box
      if let voiceError = voice?.error {
        voiceErrorRow(voiceError)
      }
      toolbar
    }
    .frame(maxWidth: ChatMetrics.column)
    .overlay(alignment: .top) {
      if let picker {
        ComposerPickerList(
          picker: picker, choices: choices(picker), active: $active, choose: { choose($0, in: picker) })
          .padding(8)
          .background(Ink.card, in: RoundedRectangle(cornerRadius: 16))
          .overlay { RoundedRectangle(cornerRadius: 16).strokeBorder(Ink.divider).allowsHitTesting(false) }
          .shadow(color: .black.opacity(0.16), radius: 14, y: 4)
          .background(ComposerPickerRegionProbe(region: listRegion))
          // No height of its own, held at its bottom edge: the list grows upward over the transcript.
          .frame(height: 0, alignment: .bottom).offset(y: -8)
      }
    }
    .padding(.horizontal, 24).padding(.bottom, 10)
    // The transcript keeps a gutter for its scroll bar; share it, so the box lines up with the messages.
    .padding(.trailing, Scroller<EmptyView>.gutter)
    .background(ComposerPickerRegionProbe(region: pickerRegion))
    .disabled(!model.connected)
    .onAppear {
      focusToken = UUID()
      ensureVoiceSession()
    }
    .onDisappear {
      stopPickerMonitor()
      voice?.teardown()
    }
    .onChange(of: id) {
      voice?.teardown()
      voice = nil
      ensureVoiceSession()
    }
    .task(id: id) {
      if let s = try? await model.api.call("settings/voice") {
        voiceAutoSend = s["autoSend"].flag
        voiceLanguage = s["language"].text
        voiceVocabulary = s["vocabulary"].list.map(\.text).filter { !$0.isEmpty }
      }
    }
    .onChange(of: room.focusComposer) { focusToken = UUID() }
    .onChange(of: model.working) { if !model.working { focusToken = UUID() } }
    .onChange(of: room.restore?.id) { restoreDraft() }
    .onChange(of: picker == nil) { _, hidden in
      if hidden { stopPickerMonitor() } else { startPickerMonitor() }
    }
    .task(id: picker?.source == .slash ? "slash" : picker == nil ? "" : "context") { await loadPickerData() }
    .dropDestination(for: URL.self) { urls, _ in
      let local = urls.filter(\.isFileURL)
      guard !local.isEmpty else { return false }
      Task { await model.upload(local, to: id) }
      return true
    }
    .fileImporter(isPresented: $importing, allowedContentTypes: [.data], allowsMultipleSelection: true) { result in
      do {
        let urls = try result.get()
        Task { await model.upload(urls, to: id) }
      } catch { model.report(error) }
    }
    .sheet(isPresented: $library) { ComposerLibraryPicker(model: model, id: id) }
    .alert(
      "Change permission profile?",
      isPresented: Binding(get: { requested != nil }, set: { if !$0 { requested = nil } }), presenting: requested
    ) { profile in
      Button("Cancel", role: .cancel) {}
      Button("Use " + ChatWords.profile(profile)) {
        Task { await model.perform("sessions/" + id, method: "PATCH", body: ["profile": .string(profile)]) }
      }
    } message: { profile in
      Text(
        profile == "yolo"
          ? "YOLO lets tools act without routine approval prompts in this chat."
          : profile == "strict"
            ? "Strict asks before every action that changes something."
            : "Standard asks before actions that change things outside Rei.")
    }
  }

  // MARK: Pieces

  /// Circular, because a continuous corner this close to half the one-line height draws stray ticks at the sides.
  private static let boxShape = RoundedRectangle(cornerRadius: 24, style: .circular)

  /// One line by default: add, text, send. It grows with the text, and files and skills sit above it.
  private var box: some View {
    VStack(alignment: .leading, spacing: 6) {
      if let ref = model.replyTo[id] {
        ComposerReplyBar(
          reference: ref,
          author: ref.authorLabel(agentName: model.agent?.name),
          onJump: { model.targetMessage = ref.messageId },
          onClear: { model.replyTo[id] = nil }
        )
      }
      if !files.isEmpty || !skills.isEmpty { chips }
      if let loc = model.attachedLocation[id] {
        ComposerChip(text: loc.formatSummary(), systemImage: "location.fill") {
          model.attachedLocation[id] = nil
        }
        .help(loc.formatCoords())
      }
      HStack(alignment: .bottom, spacing: 6) {
        Button {
          if picker?.source == .plus {
            picker = nil
          } else {
            open(.init(source: .plus, start: cursor, end: cursor, query: ""))
          }
        } label: {
          Image(systemName: "plus").font(.system(size: 16)).frame(width: 34, height: 34).contentShape(Circle())
        }
        .buttonStyle(.plain).foregroundStyle(Ink.support)
        .accessibilityLabel("Add").help("Attach files or add context (@ to mention, / for skills)")
        ZStack(alignment: .topLeading) {
          if voice?.active == true {
            voicePreviewText
          } else {
            if text.isEmpty {
              Text("Message \(model.agent?.name ?? "Rei")").lineLimit(1)
                .font(.system(size: 16)).foregroundStyle(Ink.support).padding(.leading, 5).padding(.top, 2)
                .allowsHitTesting(false).accessibilityHidden(true)
            }
            ComposerTextView(
              text: text, mentions: mentions, cursor: $cursor, focusToken: focusToken, changed: edited, key: key)
          }
        }
        .padding(.vertical, 5.5)
        if let voice, voice.active {
          voiceControls(voice)
        } else {
          micButton
          if view.busy { stopButton }
          if !view.busy || hasDraft { sendButton }
        }
      }
    }
    .padding(8)
    .background(Ink.card, in: Self.boxShape)
    .overlay {
      Self.boxShape.strokeBorder(
        voice?.active == true ? Ink.accent : Ink.control,
        lineWidth: voice?.active == true ? 1.5 : 1
      ).allowsHitTesting(false)
    }
    .background {
      Button("Send With the Other Choice") { submit(flip: true) }
        .keyboardShortcut(.return, modifiers: .command).disabled(!canSend || room.edit != nil || voice?.active == true)
        .opacity(0).allowsHitTesting(false).accessibilityHidden(true)
      if voice?.active == true {
        Button("Cancel Dictation") { voice?.cancel() }
          .keyboardShortcut(.escape, modifiers: [])
          .opacity(0).allowsHitTesting(false).accessibilityHidden(true)
        Button("Stop Dictating") { voice?.stop() }
          .keyboardShortcut(.return, modifiers: [])
          .opacity(0).allowsHitTesting(false).accessibilityHidden(true)
      }
    }
  }

  private var voicePreviewText: some View {
    let ns = text as NSString
    let safeStart = max(0, min(voiceCursor, ns.length))
    let before = ns.substring(to: safeStart)
    let after = ns.substring(from: safeStart)
    let activeVoice = voice
    let preview: String = {
      guard let activeVoice else { return "Listening…" }
      switch activeVoice.status {
      case .connecting: return "Connecting…"
      case .finalizing: return activeVoice.interimText.isEmpty ? "Finalizing…" : activeVoice.interimText
      case .listening:
        return activeVoice.interimText.isEmpty ? (activeVoice.streaming ? "Listening…" : "Recording…") : activeVoice.interimText
      case .idle: return ""
      }
    }()
    let needLead = !before.isEmpty && !(before.last?.isWhitespace ?? false)
    let needTrail = !after.isEmpty && !(after.first?.isWhitespace ?? false)
    return (Text(before).foregroundStyle(Ink.primary)
      + Text("\(needLead ? " " : "")\(preview)\(needTrail ? " " : "")").foregroundStyle(Ink.support)
      + Text(after).foregroundStyle(Ink.primary))
      .font(.system(size: 16))
      .padding(.leading, 5).padding(.top, 2)
      .frame(maxWidth: .infinity, minHeight: 24, alignment: .topLeading)
      .accessibilityLabel("Live voice preview")
  }

  private var micButton: some View {
    Button {
      ensureVoiceSession()
      voice?.engine = LocalVoicePreferences.useOnDevice ? .onDevice : .server
      voice?.language = voiceLanguage
      voice?.vocabulary = voiceVocabulary
      voiceCursor = cursor
      picker = nil
      voice?.clearError()
      Task { await voice?.start() }
    } label: {
      Image(systemName: "mic").font(.system(size: 15))
        .foregroundStyle(Ink.support)
        .frame(width: 34, height: 34).contentShape(Circle())
    }
    .buttonStyle(.plain)
    .disabled(compacting || model.working)
    .accessibilityLabel("Dictate").help("Dictate")
  }

  private func voiceControls(_ voice: VoiceSession) -> some View {
    HStack(spacing: 6) {
      HStack(spacing: 2) {
        ForEach([0.45, 0.9, 0.7, 0.5], id: \.self) { weight in
          let height = reduceMotion ? 8.0 : max(4.0, min(16.0, 4.0 + voice.level * 12.0 * weight))
          RoundedRectangle(cornerRadius: 1)
            .fill(Ink.accent)
            .frame(width: 2, height: height)
        }
      }
      .padding(.horizontal, 2)
      .accessibilityHidden(true)
      Text(VoiceWire.formatElapsed(voice.elapsedMs))
        .font(.caption.monospacedDigit())
        .foregroundStyle(Ink.support)
      Button {
        voice.cancel()
      } label: {
        Image(systemName: "xmark").font(.system(size: 12, weight: .medium))
          .foregroundStyle(Ink.support)
          .frame(width: 30, height: 30).contentShape(Circle())
      }
      .buttonStyle(.plain)
      .accessibilityLabel("Cancel dictation").help("Cancel dictation (Esc)")
      Button {
        voice.stop()
      } label: {
        Image(systemName: "stop.fill").font(.system(size: 12))
          .foregroundStyle(Ink.canvas)
          .frame(width: 34, height: 34).background(Ink.accent, in: Circle()).contentShape(Circle())
      }
      .buttonStyle(.plain)
      .disabled(voice.status == .finalizing)
      .accessibilityLabel("Stop dictating")
      .help(voice.status == .finalizing ? "Finalizing…" : "Stop dictating (Return)")
    }
  }

  private func voiceErrorRow(_ message: String) -> some View {
    HStack(spacing: 8) {
      Image(systemName: "exclamationmark.triangle.fill")
        .font(.caption).foregroundStyle(Ink.error)
      Text(message)
        .font(.caption).foregroundStyle(Ink.error)
        .fixedSize(horizontal: false, vertical: true)
      Spacer(minLength: 4)
      if voice?.keepablePreview != nil {
        Button("Keep preview") {
          voice?.keepPreview()
        }
        .buttonStyle(.plain).font(.caption.weight(.medium)).foregroundStyle(Ink.accent)
      }
      Button {
        voice?.clearError()
      } label: {
        Image(systemName: "xmark").font(.caption2).foregroundStyle(Ink.support)
          .frame(width: 20, height: 20).contentShape(Circle())
      }
      .buttonStyle(.plain)
      .accessibilityLabel("Dismiss voice error")
    }
    .padding(.horizontal, 12).padding(.vertical, 6)
    .background(Ink.error.opacity(0.1), in: RoundedRectangle(cornerRadius: 12))
  }

  private func ensureVoiceSession() {
    if voice?.sessionID == id { return }
    voice = VoiceSession(
      api: model.api,
      sessionID: id,
      engine: LocalVoicePreferences.useOnDevice ? .onDevice : .server,
      language: voiceLanguage,
      vocabulary: voiceVocabulary
    ) { spoken in
      let currentText = model.drafts[id] ?? ""
      let currentMentions = model.mentions[id] ?? []
      let ns = currentText as NSString
      let pos = max(0, min(voiceCursor, ns.length))
      let spliced = ChatDraftText.spliceVoice(currentText, pos, pos, spoken)
      guard !spliced.isEmpty else {
        focusToken = UUID()
        return
      }
      let edit = ChatDraftText.replace(currentText, currentMentions, pos, pos, spliced)
      model.drafts[id] = edit.text.isEmpty ? nil : edit.text
      model.mentions[id] = edit.mentions.isEmpty ? nil : edit.mentions
      cursor = edit.cursor
      focusToken = UUID()
      if voiceAutoSend && canSend {
        submit()
      }
    }
  }

  private var sendButton: some View {
    Button { submit() } label: {
      Image(systemName: "arrow.up").font(.system(size: 15, weight: .semibold))
        .foregroundStyle(canSend ? Ink.canvas : Ink.support)
        .frame(width: 34, height: 34).background(canSend ? Ink.accent : Ink.mine, in: Circle()).contentShape(Circle())
    }
    .buttonStyle(.plain).disabled(!canSend)
    .accessibilityLabel(view.busy ? (room.whenBusy == "steer" ? "Steer the reply" : "Queue message") : "Send")
    .help(view.busy ? "\(busyHint)" : "Send (Return)")
  }

  private var stopButton: some View {
    Button {
      Task { await model.action("sessions/\(id)/cancel") }
    } label: {
      Image(systemName: "stop.fill").font(.system(size: 12)).foregroundStyle(Ink.primary)
        .frame(width: 34, height: 34).overlay { Circle().strokeBorder(Ink.control) }.contentShape(Circle())
    }
    .buttonStyle(.plain).keyboardShortcut(".", modifiers: .command)
    .accessibilityLabel("Stop").help("Stop the reply (⌘.)")
  }

  private var chips: some View {
    Scroller(.horizontal, showsIndicators: false) {
      HStack(spacing: 6) {
        ForEach(files, id: \.self) { file in
          ComposerChip(text: file["name"].text, systemImage: "doc") { model.files[id]?.removeAll { $0 == file } }
        }
        ForEach(skills, id: \.self) { skill in
          ComposerChip(text: skill["name"].text, systemImage: "wand.and.stars") {
            model.skills[id]?.removeAll { $0 == skill }
          }
        }
      }
    }
  }

  private var busyHint: String {
    room.whenBusy == "steer" ? "Return to steer · ⌘Return to queue" : "Return to queue · ⌘Return to steer"
  }

  /// The one thing worth saying under the box right now, if anything.
  private var hint: String? {
    if let voiceNotice = voice?.notice { return voiceNotice }
    if let sendReason { return sendReason }
    if view.busy && queued { return "Stop also cancels messages still waiting." }
    if view.busy && hasDraft { return busyHint }
    return nil
  }

  private var toolbar: some View {
    HStack(spacing: 14) {
      if model.working { ProgressView().controlSize(.small) }
      if let hint {
        Text(hint).font(.caption).lineLimit(2).fixedSize(horizontal: false, vertical: true)
          .accessibilityAddTraits(.updatesFrequently)
      }
      Spacer(minLength: 0)
      // The folder chip is often hidden, so it and its neighbors bring their own space.
      HStack(spacing: 0) {
        ComposerModelMenu(model: model, room: room)
        profileMenu.padding(.leading, 14)
        ComposerWorkspaceChip(model: model, id: id, session: view.session)
        ContextUsageButton(model: model, id: id, running: view.busy, revision: room.runs.last.map { $0.id + $0.status })
          .padding(.leading, 12)
      }
    }
    .buttonStyle(.plain).font(.callout).foregroundStyle(Ink.support)
    .padding(.horizontal, 12).frame(minHeight: 30)
  }

  private var profileMenu: some View {
    let current = view.session.profile ?? "standard"
    return Menu {
      ForEach(ChatWords.profiles, id: \.self) { profile in
        Button {
          if profile != current { requested = profile }
        } label: {
          if profile == current {
            Label(ChatWords.profile(profile), systemImage: "checkmark")
          } else {
            Text(ChatWords.profile(profile))
          }
        }
      }
    } label: {
      Label(ChatWords.profile(current), systemImage: "shield")
    }
    .menuStyle(.button).menuIndicator(.hidden).fixedSize()
    .foregroundStyle(current == "yolo" ? Ink.attentionText : Ink.support)
    .help("Permissions: " + ChatWords.profileHelp(current))
    .accessibilityLabel("Permissions: " + ChatWords.profile(current))
  }

  // MARK: Sending

  private var hasDraft: Bool { model.canSend(id) }

  private var compacting: Bool { view.liveInfo["manualCompaction"] != .null }

  private var sendReason: String? {
    if compacting { return "The conversation is being compacted. You can send when it finishes." }
    if skills.contains(where: { $0["unavailable"].flag }) { return "A selected skill is unavailable. Remove it to send." }
    if !skills.isEmpty && text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && files.isEmpty {
      return "Add a message to send with the selected skills."
    }
    return nil
  }

  private var canSend: Bool {
    model.canSend(id) && sendReason == nil && !model.working
      && !(view.busy && ChatDraftText.compact(text) != nil)
  }

  /// `flip` sends with the other choice than your setting (Settings > Runtime), for one message.
  private func submit(flip: Bool = false) {
    guard canSend else { return }
    picker = nil
    if let compact = ChatDraftText.compact(text), files.isEmpty, skills.isEmpty {
      var body: Value = ["requestId": .string(UUID().uuidString)]
      if let guidance = compact.instructions { body["instructions"] = .string(guidance) }
      Task {
        if await model.perform("sessions/\(id.segment)/compact", body: body) != nil {
          model.drafts[id] = nil
          model.mentions[id] = nil
        }
      }
      return
    }
    let chosen = room.whenBusy
    let sent = flip ? (chosen == "steer" ? "queue" : "steer") : chosen
    Task { await model.send(mode: view.busy ? sent : nil) }
  }

  private func restoreDraft() {
    guard let message = room.restore else { return }
    room.restore = nil
    model.drafts[id] = message.text
    model.mentions[id] = message.mentions ?? []
    model.skills[id] = message.selectedSkills ?? []
    model.replyTo[id] = message.replyTo
    focusToken = UUID()
  }

  // MARK: Editing

  private func edited(_ next: String, _ caret: Int) {
    let edit = ChatDraftText.changed(text, mentions, next)
    model.drafts[id] = edit.text.isEmpty ? nil : edit.text
    model.mentions[id] = edit.mentions.isEmpty ? nil : edit.mentions
    cursor = edit.text == next ? caret : edit.cursor
    updatePicker(edit.text, cursor)
  }

  private func updatePicker(_ text: String, _ caret: Int) {
    if let slash = ChatDraftText.slashQuery(text, cursor: caret),
      !mentions.contains(where: { slash.start < Int($0["end"].numeric) && slash.end > Int($0["start"].numeric) })
    {
      open(.init(source: .slash, start: slash.start, end: slash.end, query: slash.query))
    } else if let at = ChatDraftText.mentionQuery(text, cursor: caret),
      !mentions.contains(where: { at.start >= Int($0["start"].numeric) && at.start < Int($0["end"].numeric) })
    {
      open(.init(source: .at, start: at.start, end: caret, query: at.query))
    } else if picker?.source != .plus {
      picker = nil
    }
  }

  private func open(_ next: ComposerPicker) {
    let changedSource = picker?.source != next.source
    picker = next
    if changedSource { active = 0 }
    let list = choices(next)
    active = ChatDraftText.best(list.map { ($0.label, $0.disabled) }, query: next.query)
  }

  private func startPickerMonitor() {
    stopPickerMonitor()
    pickerMonitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) { event in
      if !pickerRegion.contains(event) && !listRegion.contains(event) { picker = nil }
      return event
    }
  }

  private func stopPickerMonitor() {
    if let monitor = pickerMonitor {
      NSEvent.removeMonitor(monitor)
      pickerMonitor = nil
    }
  }

  /// Keys the text view hands over while the list is open, plus Return to send.
  private func key(_ key: ComposerKey) -> Bool {
    if let picker {
      let list = choices(picker)
      switch key {
      case .up:
        active = max(0, active - 1)
        return true
      case .down:
        active = min(max(0, list.count - 1), active + 1)
        return true
      case .escape:
        self.picker = nil
        return true
      case .submit, .tab:
        if list.indices.contains(active), !list[active].disabled {
          choose(list[active], in: picker)
          return true
        }
        if key == .tab { return false }
      }
    }
    switch key {
    case .submit:
      submit()
      return true
    case .escape:
      if model.replyTo[id] != nil {
        model.replyTo[id] = nil
        return true
      }
      if view.busy {
        Task { await model.action("sessions/\(id)/cancel") }
        return true
      }
      return false
    default: return false
    }
  }

  // MARK: Choices

  private func choices(_ picker: ComposerPicker) -> [ComposerChoice] {
    picker.source == .slash ? slashChoices(picker.query) : contextChoices(picker)
  }

  private func slashChoices(_ query: String) -> [ComposerChoice] {
    var out: [ComposerChoice] = [
      .init(
        kind: .command, id: "compact", label: "/compact",
        detail: "Summarize older messages to free up context. Add guidance after it.", disabled: view.busy)
    ]
    let full = skills.count >= 5
    for skill in pickerData.skills {
      let chosen = skills.contains { $0["id"] == skill["id"] }
      let chars = skill["bodyChars"].numeric
      let size = chars >= 1000 ? String(format: "%.1fk characters", chars / 1000) : "\(Int(chars)) characters"
      out.append(
        .init(
          kind: .skill, id: skill["id"].text, label: skill["name"].text,
          detail: chosen
            ? "Already added to this message"
            : full
              ? "Up to 5 skills per message"
              : (skill["description"].text.isEmpty ? "" : skill["description"].text + " · ") + size,
          disabled: chosen || full, value: skill))
    }
    let q = query.lowercased()
    return out.filter { q.isEmpty || ($0.label + " " + $0.detail).lowercased().contains(q) }
  }

  private func contextChoices(_ picker: ComposerPicker) -> [ComposerChoice] {
    let q = picker.query.lowercased()
    var out: [ComposerChoice] = [
      .init(kind: .upload, id: "upload", label: "Upload Attachment", detail: "Files from this Mac", systemImage: "paperclip")
    ]
    if picker.source == .plus {
      out.append(
        .init(kind: .library, id: "library", label: "Choose from Library", detail: "Files saved in your Library", systemImage: "books.vertical"))
      out.append(
        .init(
          kind: .location, id: "location",
          label: model.attachedLocation[id] == nil ? "Attach Current Location" : "Refresh Location",
          detail: model.attachedLocation[id].map { "Attached: \($0.formatSummary())" }
            ?? "Share your GPS coordinates with this message",
          systemImage: "location"))
    }
    for connector in pickerData.connectors {
      let status = connector["status"].text
      out.append(
        .init(
          kind: .mention("connector"), id: connector["id"].text, label: connector["name"].text,
          detail: status == "connected" ? "Connector" : status == "needs_auth" ? "Sign in required" : "Unavailable",
          disabled: status != "connected", systemImage: "cable.connector"))
    }
    for chat in model.chats.filter({ $0.id != id }).prefix(q.isEmpty ? 5 : 8) {
      out.append(.init(kind: .mention("chat"), id: chat.id, label: chat.name, detail: "Chat", systemImage: "bubble.left"))
    }
    let pages = pickerData.pages.filter {
      q.isEmpty || ($0["title"].text + " " + $0["description"].text).lowercased().contains(q)
    }
    for page in pages.prefix(q.isEmpty ? 5 : 8) {
      out.append(
        .init(
          kind: .mention("page"), id: page["id"].text, label: page["title"].text,
          detail: page["description"].text.isEmpty ? "Knowledge page" : "Knowledge page · " + page["description"].text,
          systemImage: "doc.text"))
    }
    let spaces = pickerData.spaces.filter {
      q.isEmpty || ($0["title"].text + " " + $0["description"].text).lowercased().contains(q)
    }
    for space in spaces.prefix(q.isEmpty ? 5 : 8) {
      out.append(
        .init(
          kind: .mention("space"), id: space["id"].text, label: space["title"].text,
          detail: space["description"].text.isEmpty ? "Space" : "Space · " + space["description"].text,
          systemImage: "square.grid.2x2"))
    }
    return out.filter { q.isEmpty || ($0.label + " " + $0.detail).lowercased().contains(q) }
  }

  @State private var pickerData = ComposerPickerData()

  private func choose(_ choice: ComposerChoice, in picker: ComposerPicker) {
    switch choice.kind {
    case .upload:
      clearToken(picker)
      importing = true
    case .library:
      clearToken(picker)
      library = true
    case .location:
      clearToken(picker)
      Task {
        do {
          let loc = try await DeviceLocationManager.shared.requestLocation(precision: "fine")
          model.attachedLocation[id] = loc
        } catch {
          model.report(error)
        }
      }
    case .command:
      let edit = ChatDraftText.replace(text, mentions, picker.start, picker.end, "/compact ")
      model.drafts[id] = edit.text
      cursor = edit.cursor
    case .skill:
      clearToken(picker)
      if let skill = choice.value { model.skills[id, default: []].append(skill) }
    case .mention(let kind):
      let label = "@" + choice.label
      let edit = ChatDraftText.replace(text, mentions, picker.start, picker.end, label + " ")
      let start = edit.cursor - (label as NSString).length - 1
      var next = edit.mentions
      next.append([
        "kind": .string(kind), "id": .string(choice.id), "label": .string(choice.label),
        "start": .number(Double(start)), "end": .number(Double(start + (label as NSString).length)),
      ])
      model.drafts[id] = edit.text
      model.mentions[id] = next
      cursor = edit.cursor
    }
    self.picker = nil
    focusToken = UUID()
  }

  /// Removes the typed `/word` or `@word` that opened the list.
  private func clearToken(_ picker: ComposerPicker) {
    guard picker.source != .plus, picker.end > picker.start else { return }
    let edit = ChatDraftText.replace(text, mentions, picker.start, picker.end, "")
    model.drafts[id] = edit.text.isEmpty ? nil : edit.text
    model.mentions[id] = edit.mentions
    cursor = edit.cursor
  }
}

// MARK: - Picker model

struct ComposerPicker: Equatable {
  enum Source: Equatable { case plus, at, slash }
  var source: Source
  var start: Int
  var end: Int
  var query: String
}

/// The composer's frame in its window, so a click outside it closes the picker list.
@MainActor
private final class ComposerPickerRegion {
  var frame: NSRect = .zero
  var windowNumber = 0

  func contains(_ event: NSEvent) -> Bool {
    guard let window = event.window, window.windowNumber == windowNumber else { return false }
    return frame.contains(event.locationInWindow)
  }
}

private struct ComposerPickerRegionProbe: NSViewRepresentable {
  let region: ComposerPickerRegion

  func makeNSView(context: Context) -> RegionView {
    let view = RegionView()
    view.region = region
    return view
  }

  func updateNSView(_ view: RegionView, context: Context) {
    view.region = region
    view.report()
  }

  final class RegionView: NSView {
    var region: ComposerPickerRegion?

    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    override func viewDidMoveToWindow() {
      super.viewDidMoveToWindow()
      report()
    }

    override func layout() {
      super.layout()
      report()
    }

    override func setFrameSize(_ newSize: NSSize) {
      super.setFrameSize(newSize)
      report()
    }

    override func setFrameOrigin(_ newOrigin: NSPoint) {
      super.setFrameOrigin(newOrigin)
      report()
    }

    func report() {
      guard let window else { return }
      region?.frame = convert(bounds, to: nil)
      region?.windowNumber = window.windowNumber
    }
  }
}

struct ComposerChoice: Identifiable {
  enum Kind: Equatable { case upload, library, location, command, skill, mention(String) }
  let kind: Kind
  let id: String
  let label: String
  let detail: String
  var disabled = false
  var systemImage = "wand.and.stars"
  var value: Value?

  init(
    kind: Kind, id: String, label: String, detail: String, disabled: Bool = false, systemImage: String? = nil,
    value: Value? = nil
  ) {
    self.kind = kind
    self.id = id
    self.label = label
    self.detail = detail
    self.disabled = disabled
    self.systemImage = systemImage ?? (kind == .command ? "text.badge.minus" : "wand.and.stars")
    self.value = value
  }
}

/// What the lists offer, fetched when the composer opens a list.
@MainActor @Observable
final class ComposerPickerData {
  var skills: [Value] = []
  var connectors: [Value] = []
  var pages: [Value] = []
  var spaces: [Value] = []
  var loadedFor: String?
}

private struct ComposerPickerList: View {
  let picker: ComposerPicker
  let choices: [ComposerChoice]
  @Binding var active: Int
  let choose: (ComposerChoice) -> Void

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      Text(picker.source == .slash ? "Commands and skills" : picker.source == .at ? "Mention" : "Add to this message")
        .font(.caption.weight(.semibold)).foregroundStyle(Ink.support).padding(.horizontal, 10).padding(.bottom, 4)
      if choices.isEmpty {
        Text(picker.query.isEmpty ? "Nothing to add." : "No matches for “\(picker.query)”.")
          .font(.callout).foregroundStyle(Ink.support).padding(10)
      }
      ScrollViewReader { proxy in
        Scroller {
          VStack(spacing: 2) {
            ForEach(Array(choices.enumerated()), id: \.element.id) { index, choice in
              Button {
                choose(choice)
              } label: {
                HStack(spacing: 10) {
                  Image(systemName: choice.systemImage).frame(width: 18).foregroundStyle(Ink.support)
                  VStack(alignment: .leading, spacing: 1) {
                    Text(choice.label).lineLimit(1)
                    if !choice.detail.isEmpty {
                      Text(choice.detail).font(.caption).foregroundStyle(Ink.support).lineLimit(1)
                    }
                  }
                  Spacer(minLength: 0)
                }
                .padding(.horizontal, 10).padding(.vertical, 6)
                .background(index == active ? Ink.selected : .clear, in: RoundedRectangle(cornerRadius: 8))
                .contentShape(Rectangle())
              }
              .buttonStyle(.plain).disabled(choice.disabled).opacity(choice.disabled ? 0.5 : 1)
              .onHover { if $0 { active = index } }
              .id(index)
            }
          }
        }
        .frame(maxHeight: 260)
        .onChange(of: active) { proxy.scrollTo(active) }
      }
    }
    .padding(.top, 2)
    .fixedSize(horizontal: false, vertical: true)
  }
}

struct ComposerChip: View {
  let text: String
  let systemImage: String
  let remove: () -> Void
  var body: some View {
    HStack(spacing: 5) {
      Image(systemName: systemImage).foregroundStyle(Ink.support)
      Text(text).lineLimit(1)
      Button("Remove \(text)", systemImage: "xmark", action: remove).labelStyle(.iconOnly).buttonStyle(.plain)
        .foregroundStyle(Ink.support)
    }
    .font(.callout).padding(.horizontal, 9).padding(.vertical, 4)
    .background(Ink.mine, in: Capsule())
  }
}

extension Composer {
  /// Loads what the lists offer whenever one opens.
  func loadPickerData() async {
    guard let picker else { return }
    if picker.source == .slash {
      if let result = try? await model.api.call("sessions/\(id.segment)/skills") {
        pickerData.skills = result["skills"].list
      }
    } else if pickerData.loadedFor != id {
      async let connectors = try? model.api.call("connectors")
      async let pages = try? model.api.call("knowledge/tree")
      async let spaces = try? model.api.call("spaces", query: ["status": "active"])
      let found = await (connectors, pages, spaces)
      // The list closed first: nothing was learned, so the next one asks again.
      guard !Task.isCancelled else { return }
      if let connectors = found.0 { pickerData.connectors = connectors["connectors"].list }
      if let pages = found.1 { pickerData.pages = pages["pages"].list }
      if let spaces = found.2 { pickerData.spaces = spaces["spaces"].list }
      if found.0 != nil && found.1 != nil && found.2 != nil { pickerData.loadedFor = id }
    }
    if let current = self.picker { open(current) }
  }
}

// MARK: - Text view

enum ComposerKey { case submit, up, down, escape, tab }

/// A plain-text editor as tall as its text, from one line up to `maxHeight`, that reports the caret and hands list keys
/// to the composer. Mentions are tinted.
struct ComposerTextView: NSViewRepresentable {
  let text: String
  let mentions: [Value]
  @Binding var cursor: Int
  let focusToken: UUID
  let changed: (String, Int) -> Void
  let key: (ComposerKey) -> Bool
  /// One line with its inset, centered beside the 34-point buttons.
  private static let minHeight: CGFloat = 23
  private static let maxHeight: CGFloat = 220

  /// Measured for the width on offer each time, so the box shrinks when a message is sent and follows the window.
  func sizeThatFits(_ proposal: ProposedViewSize, nsView: NSScrollView, context: Context) -> CGSize? {
    guard let width = proposal.width, width.isFinite, width > 0 else { return nil }
    return CGSize(width: width, height: min(max(context.coordinator.height(for: width), Self.minHeight), Self.maxHeight))
  }

  func makeCoordinator() -> Coordinator { Coordinator(self) }

  func makeNSView(context: Context) -> NSScrollView {
    let scroll = NSTextView.scrollableTextView()
    scroll.drawsBackground = false
    scroll.hasVerticalScroller = true
    scroll.autohidesScrollers = true
    scroll.borderType = .noBorder
    let view = scroll.documentView as! NSTextView
    view.delegate = context.coordinator
    view.isRichText = false
    view.importsGraphics = false
    view.allowsUndo = true
    view.drawsBackground = false
    view.font = .systemFont(ofSize: 16)
    view.textColor = .labelColor
    view.textContainerInset = NSSize(width: 0, height: 2)
    view.textContainer?.lineFragmentPadding = 5
    view.isAutomaticQuoteSubstitutionEnabled = false
    view.isAutomaticDashSubstitutionEnabled = false
    view.setAccessibilityLabel("Message")
    context.coordinator.view = view
    view.string = text
    context.coordinator.tint()
    return scroll
  }

  func updateNSView(_ scroll: NSScrollView, context: Context) {
    let coordinator = context.coordinator
    coordinator.parent = self
    guard let view = coordinator.view else { return }
    if view.string != text {
      view.string = text
      let length = (text as NSString).length
      view.setSelectedRange(NSRange(location: min(cursor, length), length: 0))
    } else if view.selectedRange().location != cursor, view.selectedRange().length == 0,
      coordinator.lastReported != cursor
    {
      view.setSelectedRange(NSRange(location: min(cursor, (text as NSString).length), length: 0))
    }
    coordinator.tint()
    if coordinator.focused != focusToken {
      coordinator.focused = focusToken
      DispatchQueue.main.async { view.window?.makeFirstResponder(view) }
    }
  }

  @MainActor
  final class Coordinator: NSObject, NSTextViewDelegate {
    var parent: ComposerTextView
    weak var view: NSTextView?
    var focused: UUID?
    var lastReported = 0

    init(_ parent: ComposerTextView) { self.parent = parent }

    func textDidChange(_ notification: Notification) {
      guard let view else { return }
      let caret = view.selectedRange().location
      lastReported = caret
      parent.changed(view.string, caret)
    }

    func textViewDidChangeSelection(_ notification: Notification) {
      guard let view, view.selectedRange().length == 0 else { return }
      let caret = view.selectedRange().location
      if caret != parent.cursor {
        lastReported = caret
        DispatchQueue.main.async { self.parent.cursor = caret }
      }
    }

    func textView(_ textView: NSTextView, doCommandBy selector: Selector) -> Bool {
      let shift = NSApp.currentEvent?.modifierFlags.contains(.shift) == true
      switch selector {
      case #selector(NSResponder.insertNewline(_:)):
        if shift { return false }
        return textView.hasMarkedText() ? false : parent.key(.submit)
      case #selector(NSResponder.moveUp(_:)): return parent.key(.up)
      case #selector(NSResponder.moveDown(_:)): return parent.key(.down)
      case #selector(NSResponder.cancelOperation(_:)): return parent.key(.escape)
      case #selector(NSResponder.insertTab(_:)): return parent.key(.tab)
      default: return false
      }
    }

    /// The height the text needs at `width`. Laid out apart from the view, whose own width can lag behind.
    func height(for width: CGFloat) -> CGFloat {
      guard let view, let font = view.font else { return 0 }
      let storage = NSTextStorage(string: view.string, attributes: [.font: font])
      let layout = NSLayoutManager()
      let container = NSTextContainer(size: NSSize(width: width, height: .greatestFiniteMagnitude))
      container.lineFragmentPadding = view.textContainer?.lineFragmentPadding ?? 0
      layout.addTextContainer(container)
      storage.addLayoutManager(layout)
      layout.ensureLayout(for: container)
      // An empty text has no line of its own to measure.
      let text = max(layout.usedRect(for: container).height, layout.defaultLineHeight(for: font))
      return ceil(text + view.textContainerInset.height * 2)
    }

    /// Tints mention ranges so they read as one token.
    func tint() {
      guard let view, let storage = view.textStorage, !view.hasMarkedText() else { return }
      let full = NSRange(location: 0, length: storage.length)
      storage.beginEditing()
      storage.removeAttribute(.backgroundColor, range: full)
      storage.addAttribute(.foregroundColor, value: NSColor.labelColor, range: full)
      for mention in parent.mentions {
        let start = Int(mention["start"].numeric)
        let end = Int(mention["end"].numeric)
        guard start >= 0, end <= storage.length, end > start else { continue }
        let range = NSRange(location: start, length: end - start)
        storage.addAttribute(.foregroundColor, value: NSColor.controlAccentColor, range: range)
        storage.addAttribute(.backgroundColor, value: NSColor.controlAccentColor.withAlphaComponent(0.12), range: range)
      }
      storage.endEditing()
    }
  }
}

// MARK: - Library picker

private struct ComposerLibraryPicker: View {
  let model: Workspace
  let id: String
  @State private var query = ""
  @State private var items: [Value]?
  @State private var error: String?
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack {
        Text("Choose from Library").font(.title3.bold())
        Spacer()
        SearchField(prompt: "Search files", text: $query).frame(width: 220)
      }
      InlineError(message: error)
      if let items {
        if items.isEmpty {
          EmptyState(title: query.isEmpty ? "Library is empty" : "No files match", systemImage: "books.vertical")
        } else {
          List(KeyedValue.rows(items, key: "id")) { row in
            let item = row.value
            let added = (model.files[id] ?? []).contains { $0["fileId"] == item["id"] }
            Button {
              var current = item["current"]
              current["name"] = item["name"]
              if current["fileId"] == .null { current["fileId"] = item["id"] }
              if current["versionId"] == .null { current["versionId"] = item["current"]["id"] }
              model.files[id, default: []].append(current)
              dismiss()
            } label: {
              HStack {
                Image(systemName: "doc").foregroundStyle(Ink.support)
                Text(item["name"].text).lineLimit(1)
                Spacer()
                if added { Image(systemName: "checkmark").foregroundStyle(Ink.accent) }
                Text(Format.relative(item["updatedAt"].numeric)).font(.caption).foregroundStyle(Ink.support)
              }.contentShape(Rectangle())
            }.buttonStyle(.plain).disabled(added)
          }
        }
      } else {
        ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
      }
      HStack {
        Spacer()
        Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction)
      }
    }
    .padding(20).frame(width: 560, height: 460)
    .task(id: query) {
      do {
        try await Task.sleep(for: .milliseconds(query.isEmpty ? 0 : 250))
        let result = try await model.api.call("files", query: query.isEmpty ? [:] : ["q": query])
        items = result["files"].list
        error = nil
      } catch { if !Task.isCancelled { self.error = error.localizedDescription } }
    }
  }
}

/// "Fork from here": a plain confirm, then a new chat that starts with this conversation up to the message.
struct ForkSheet: View {
  let model: Workspace
  let chatID: String
  let messageID: String
  @State private var busy = false
  @State private var error: String?
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      Text("Fork from here").font(.headline)
      Text("The original stays as it is.").foregroundStyle(Ink.support)
      InlineError(message: error)
      HStack {
        Spacer()
        Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction).disabled(busy)
        Button(busy ? "Forking…" : "Fork into a New Chat") { Task { await fork() } }
          .keyboardShortcut(.defaultAction).buttonStyle(.borderedProminent).disabled(busy)
      }
    }
    .padding(20).frame(width: 380)
    .interactiveDismissDisabled(busy)
  }

  private func fork() async {
    busy = true
    error = nil
    do {
      try await model.fork(chatID, at: messageID)
      dismiss()
    } catch {
      self.error = error.localizedDescription
      busy = false
    }
  }
}
