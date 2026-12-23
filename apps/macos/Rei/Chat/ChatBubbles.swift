import SwiftUI

// The bubbles of a chat, with the shapes, widths and tones web uses (DESIGN.md, "One chat on every client").

enum ChatMetrics {
  static let column: CGFloat = 760
  static let gap: CGFloat = 24
  /// Extra space above each of your messages after the first.
  static let turnGap: CGFloat = 12
  static let corner: CGFloat = 18
  static let mineWidth: CGFloat = 576
}

/// Puts its one view at the trailing edge, at most 80% of the column wide and never wider than `ChatMetrics.mineWidth`.
struct ChatTrailing: Layout {
  private func limit(_ width: CGFloat) -> CGFloat { min(ChatMetrics.mineWidth, width * 0.8) }

  func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
    guard let view = subviews.first else { return .zero }
    guard let width = proposal.width, width.isFinite else { return view.sizeThatFits(proposal) }
    return CGSize(width: width, height: view.sizeThatFits(.init(width: limit(width), height: nil)).height)
  }

  func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
    subviews.first?.place(
      at: CGPoint(x: bounds.maxX, y: bounds.minY), anchor: .topTrailing,
      proposal: .init(width: limit(bounds.width), height: nil))
  }
}

extension View {
  /// A reply's container: as wide as what it holds, on the reply tone.
  func replyBubble(compact: Bool = false) -> some View {
    padding(.horizontal, compact ? 12 : 18).padding(.vertical, compact ? 8 : 12)
      .background(Ink.reply, in: RoundedRectangle(cornerRadius: ChatMetrics.corner))
  }

  /// Your message's container. Pass `onCard: true` when hosted on `Ink.card`, whose dark tone matches `Ink.mine`.
  func mineBubble(onCard: Bool = false, compact: Bool = false) -> some View {
    padding(.horizontal, compact ? 14 : 16).padding(.vertical, compact ? 9 : 10)
      .background(onCard ? Ink.mineOnCard : Ink.mine, in: RoundedRectangle(cornerRadius: ChatMetrics.corner))
  }
}

/// What you typed, as typed: line breaks kept, web links and mentions marked, never Markdown. A long message is cut at
/// six lines with Show more.
struct ChatPlainText: View {
  let text: String
  var mentions: [Value] = []
  let model: Workspace
  @State private var expanded = false
  @State private var overflowing = false
  @State private var page: PageLink?
  private struct PageLink: Identifiable { let id: String }

  var body: some View {
    let content = Text(Self.marked(text, mentions: mentions))
    VStack(alignment: .leading, spacing: 4) {
      content.lineLimit(expanded ? nil : 6)
        .background {
          // Whichever fits the space the cut text got says whether anything was cut.
          if !expanded {
            ViewThatFits(in: .vertical) {
              content.fixedSize(horizontal: false, vertical: true).hidden().onAppear { overflowing = false }
              Color.clear.onAppear { overflowing = true }
            }
            .accessibilityHidden(true)
          }
        }
        .textSelection(.enabled)
      if overflowing || expanded {
        Button(expanded ? "Show less" : "Show more") { expanded.toggle() }
          .buttonStyle(.plain).font(.callout).foregroundStyle(Ink.support)
      }
    }
    .font(.system(size: 16)).lineSpacing(3)
    .environment(
      \.openURL,
      OpenURLAction { url in
        let id = String(url.absoluteString.drop { $0 != ":" }.dropFirst())
        switch url.scheme {
        case "rei-chat": model.openChat(id)
        case "rei-page": page = PageLink(id: id)
        case "rei-space": SpaceRoute.open(id, model: model)
        case "http", "https": return .systemAction
        default: return .discarded
        }
        return .handled
      }
    )
    .sheet(item: $page) { KnowledgeQuickView(id: $0.id, model: model) }
  }

  static func marked(_ text: String, mentions: [Value]) -> AttributedString {
    let source = text as NSString
    var out = AttributedString()
    var cursor = 0
    for mention in mentions.sorted(by: { $0["start"].numeric < $1["start"].numeric }) {
      let start = Int(mention["start"].numeric)
      let end = Int(mention["end"].numeric)
      guard start >= cursor, end > start, end <= source.length else { continue }
      let label = source.substring(with: NSRange(location: start, length: end - start))
      guard label == "@" + mention["label"].text else { continue }
      out += linked(source.substring(with: NSRange(location: cursor, length: start - cursor)))
      var chip = AttributedString(label)
      chip.swiftUI.foregroundColor = Ink.accent
      chip.swiftUI.font = .system(size: 16, weight: .medium)
      if ["chat", "page", "space"].contains(mention["kind"].text) {
        chip.link = URL(string: "rei-\(mention["kind"].text):\(mention["id"].text.segment)")
      }
      out += chip
      cursor = end
    }
    return out + linked(source.substring(from: cursor))
  }

  private static let links = try? NSDataDetector(types: NSTextCheckingResult.CheckingType.link.rawValue)

  private static func linked(_ text: String) -> AttributedString {
    let source = text as NSString
    var out = AttributedString()
    var cursor = 0
    for match in links?.matches(in: text, range: NSRange(location: 0, length: source.length)) ?? [] {
      // Only an address typed in full is a link, as on web: "example.com" stays text.
      let typed = source.substring(with: match.range)
      guard let url = match.url, typed.lowercased().hasPrefix("http") else { continue }
      out += AttributedString(source.substring(with: NSRange(location: cursor, length: match.range.location - cursor)))
      var link = AttributedString(typed)
      link.link = url
      link.swiftUI.underlineStyle = .single
      out += link
      cursor = match.range.upperBound
    }
    return out + AttributedString(source.substring(from: cursor))
  }
}

/// Quoted earlier message shown at the top of a user bubble.
struct ReplyQuoteView: View {
  let reference: MessageReference
  let author: String
  var onJump: (() -> Void)? = nil

  var body: some View {
    let content = HStack(alignment: .top, spacing: 8) {
      Capsule()
        .fill(Ink.accent)
        .frame(width: 2)
      VStack(alignment: .leading, spacing: 2) {
        Text(author)
          .font(.caption.weight(.semibold))
          .foregroundStyle(Ink.primary.opacity(0.85))
          .lineLimit(1)
        Text(reference.preview.isEmpty ? "Message" : reference.preview)
          .font(.caption)
          .foregroundStyle(Ink.support)
          .lineLimit(2)
          .multilineTextAlignment(.leading)
      }
      .frame(maxWidth: .infinity, alignment: .leading)
    }
    .fixedSize(horizontal: false, vertical: true)
    .padding(.horizontal, 10)
    .padding(.vertical, 6)
    .background(Ink.canvas.opacity(0.6), in: RoundedRectangle(cornerRadius: 12))

    if let onJump {
      Button(action: onJump) { content }
        .buttonStyle(.plain)
        .accessibilityLabel("Jump to referenced message from \(author)")
    } else {
      content
    }
  }
}

/// Reply banner shown inside the composer (or message editor) with a clear button.
struct ComposerReplyBar: View {
  let reference: MessageReference
  let author: String
  var onJump: (() -> Void)? = nil
  var onClear: () -> Void

  var body: some View {
    HStack(spacing: 8) {
      let body = HStack(spacing: 8) {
        Capsule()
          .fill(Ink.accent)
          .frame(width: 2, height: 28)
        VStack(alignment: .leading, spacing: 1) {
          Text("Replying to \(author)")
            .font(.caption.weight(.semibold))
            .foregroundStyle(Ink.primary.opacity(0.85))
            .lineLimit(1)
          Text(reference.preview.isEmpty ? "Message" : reference.preview)
            .font(.caption)
            .foregroundStyle(Ink.support)
            .lineLimit(1)
        }
        Spacer(minLength: 0)
      }
      if let onJump {
        Button(action: onJump) { body }
          .buttonStyle(.plain)
          .accessibilityLabel("Jump to referenced message from \(author)")
      } else {
        body
      }
      Button(action: onClear) {
        Image(systemName: "xmark")
          .font(.system(size: 11, weight: .medium))
          .foregroundStyle(Ink.support)
          .frame(width: 24, height: 24)
          .contentShape(Circle())
      }
      .buttonStyle(.plain)
      .help("Cancel reply")
      .accessibilityLabel("Cancel reply")
    }
    .padding(.leading, 10)
    .padding(.trailing, 6)
    .padding(.vertical, 5)
    .background(Ink.inset, in: RoundedRectangle(cornerRadius: 14))
  }
}

/// Edits one of your messages where it stands. Esc cancels, ⌘Return saves and sends.
struct ChatMessageEditor: View {
  let model: Workspace
  let room: ChatRoom
  let message: Message
  @State private var busy = false
  @FocusState private var focused: Bool

  private var edit: ChatRoom.Edit { room.edit ?? .init(message) }
  private var ready: Bool {
    !busy
      && (!edit.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || message.attachments?.isEmpty == false)
  }

  var body: some View {
    VStack(alignment: .trailing, spacing: 8) {
      if let ref = edit.replyTo, !edit.clearReplyTo {
        ComposerReplyBar(
          reference: ref,
          author: ref.authorLabel(agentName: model.agent?.name),
          onClear: { room.edit?.clearReplyTo = true }
        )
      }
      TextEditor(text: Binding(get: { edit.text }, set: { change($0) }))
        .font(.system(size: 16)).lineSpacing(3).scrollContentBackground(.hidden)
        .focused($focused)
        .frame(minHeight: 64, maxHeight: 260).fixedSize(horizontal: false, vertical: true)
        .padding(.horizontal, 10).padding(.vertical, 10)
        .background(Ink.card, in: RoundedRectangle(cornerRadius: ChatMetrics.corner))
        .overlay { RoundedRectangle(cornerRadius: ChatMetrics.corner).strokeBorder(Ink.control).allowsHitTesting(false) }
        .accessibilityLabel("Edit your message")
        .onKeyPress(.return, phases: .down) { press in
          guard press.modifiers.contains(.command) else { return .ignored }
          save()
          return .handled
        }
        .onExitCommand { room.edit = nil }
      HStack(spacing: 8) {
        ForEach(edit.skills, id: \.self) { skill in
          ComposerChip(text: skill["name"].text, systemImage: "wand.and.stars") {
            room.edit?.skills.removeAll { $0 == skill }
          }
        }
        Spacer(minLength: 0)
        Button("Cancel") { room.edit = nil }.disabled(busy)
        Button(busy ? "Sending…" : "Save & Send") { save() }.buttonStyle(.borderedProminent).disabled(!ready)
          .help("Save and send (⌘Return)")
      }
    }
    .frame(maxWidth: ChatMetrics.mineWidth)
    .frame(maxWidth: .infinity, alignment: .trailing)
    .onAppear { focused = true }
  }

  private func change(_ next: String) {
    guard let current = room.edit else { return }
    let edit = ChatDraftText.changed(current.text, current.mentions, next)
    room.edit?.text = edit.text
    room.edit?.mentions = edit.mentions
  }

  private func save() {
    guard ready, let id = model.selection else { return }
    let edit = edit
    var body: Value = ["messageId": .string(message.id), "text": .string(edit.text)]
    if message.mentions?.isEmpty == false { body["mentions"] = .array(edit.mentions) }
    if message.selectedSkills?.isEmpty == false { body["selectedSkills"] = .array(edit.skills) }
    if edit.clearReplyTo { body["clearReplyTo"] = .bool(true) }
    busy = true
    Task {
      // The rewound view replaces this message; a refused edit keeps the text to try again.
      if await model.perform("sessions/\(id.segment)/edit", body: body) != nil { room.edit = nil }
      busy = false
    }
  }
}
