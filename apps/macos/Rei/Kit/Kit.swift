import SwiftUI

// Shared building blocks for every area. Areas use these instead of their own one-off chrome, so the app keeps one
// look: Engawa colors (Ink), one header per page, plain-language states, and icon buttons with help text.

// MARK: - Pages

/// A main-window area: a compact header bar and scrolling content at a readable width.
struct AreaPage<Actions: View, Content: View>: View {
  let title: String
  var subtitle: String? = nil
  var width: CGFloat = 960
  var back: (() -> Void)? = nil
  @ViewBuilder var actions: () -> Actions
  @ViewBuilder var content: () -> Content

  var body: some View {
    Scroller {
      VStack(alignment: .leading, spacing: 14) { content() }
        .padding(24).frame(maxWidth: width, alignment: .leading).frame(maxWidth: .infinity)
    }
    .background(Ink.canvas)
    .navigationTitle(title)
    .navigationSubtitle(subtitle ?? "")
    .toolbar {
      if let back {
        ToolbarItem(placement: .navigation) {
          Button("Back", systemImage: "chevron.left", action: back).help("Back")
        }
      }
    }
    .toolbar { actions() }
  }
}

extension AreaPage where Actions == EmptyView {
  init(
    title: String, subtitle: String? = nil, width: CGFloat = 960, back: (() -> Void)? = nil,
    @ViewBuilder content: @escaping () -> Content
  ) {
    self.init(title: title, subtitle: subtitle, width: width, back: back, actions: { EmptyView() }, content: content)
  }
}

/// A Settings pane: a title, an optional lead, then a grouped form. Put `Section`s inside.
struct SettingsPage<Content: View>: View {
  let title: String
  var lead: String? = nil
  @ViewBuilder var content: () -> Content

  var body: some View {
    Form {
      Section {
        VStack(alignment: .leading, spacing: 4) {
          Text(title).font(.title2.bold())
          if let lead { Text(lead).foregroundStyle(Ink.support).fixedSize(horizontal: false, vertical: true) }
        }.listRowBackground(Color.clear).listRowInsets(EdgeInsets(top: 0, leading: 0, bottom: 4, trailing: 0))
      }
      content()
    }
    .formStyle(.grouped)
    .scrollContentBackground(.hidden)
    .background(Ink.canvas)
  }
}

/// Full-width tabs for an editor with several parts. Every tab stays mounted, so unsaved edits survive switching.
struct PaneTabs<Tab: Hashable, Content: View>: View {
  let tabs: [(Tab, String)]
  @Binding var selection: Tab
  @ViewBuilder var content: (Tab) -> Content

  var body: some View {
    VStack(spacing: 0) {
      Picker("Section", selection: $selection) {
        ForEach(tabs, id: \.0) { tab in Text(tab.1).tag(tab.0) }
      }
      .pickerStyle(.segmented).labelsHidden().padding(.horizontal, 20).padding(.vertical, 10)
      ZStack {
        ForEach(tabs, id: \.0) { tab in
          content(tab.0).opacity(tab.0 == selection ? 1 : 0).allowsHitTesting(tab.0 == selection)
            .accessibilityHidden(tab.0 != selection)
        }
      }
    }
  }
}

// MARK: - Loading

/// Loads a value once per `id` and shows loading, failure (with Try again) and the content. A later load that fails
/// says so above the content that is still there; another `id` starts empty.
struct Loaded<ID: Equatable, Content: View>: View {
  var id: ID
  /// Loads the same thing again when it changes, with the content kept meanwhile.
  var refresh = 0
  let load: () async throws -> Value
  @ViewBuilder var content: (Value, _ reload: @escaping () -> Void) -> Content
  @State private var value: Value?
  /// What `value` was loaded for.
  @State private var loaded: ID?
  @State private var error: String?
  @State private var attempt = 0

  var body: some View {
    Group {
      if let value, loaded == id {
        VStack(alignment: .leading, spacing: 10) {
          if let error {
            HStack(alignment: .firstTextBaseline) {
              InlineError(message: error)
              Spacer(minLength: 8)
              Button("Try Again") { attempt += 1 }
            }.padding(.horizontal, 20).padding(.top, 10)
          }
          content(value) { attempt += 1 }
        }
      } else if let error {
        FailureState(message: error) { attempt += 1 }
      } else {
        ProgressView().frame(maxWidth: .infinity, minHeight: 120)
      }
    }
    .task(id: Key(id: id, attempt: attempt + refresh)) {
      if loaded != id { error = nil }
      do {
        let result = try await load()
        try Task.checkCancellation()
        value = result
        loaded = id
        error = nil
      } catch {
        if !Task.isCancelled { self.error = error.localizedDescription }
      }
    }
  }

  private struct Key: Equatable {
    let id: ID
    let attempt: Int
  }
}

extension Loaded where ID == Int {
  init(
    load: @escaping () async throws -> Value,
    @ViewBuilder content: @escaping (Value, _ reload: @escaping () -> Void) -> Content
  ) {
    self.init(id: 0, load: load, content: content)
  }
}

// MARK: - States

struct FailureState: View {
  let message: String
  var retry: (() -> Void)? = nil
  var body: some View {
    VStack(spacing: 10) {
      Label("Couldn’t load this", systemImage: "exclamationmark.triangle").font(.headline).foregroundStyle(Ink.error)
      Text(message).foregroundStyle(Ink.support).multilineTextAlignment(.center).textSelection(.enabled)
      if let retry { Button("Try Again", action: retry) }
    }.frame(maxWidth: .infinity, minHeight: 140).padding()
  }
}

struct EmptyState: View {
  let title: String
  let systemImage: String
  var message: String? = nil
  var body: some View {
    ContentUnavailableView {
      Label(title, systemImage: systemImage)
    } description: {
      if let message { Text(message) }
    }.frame(maxWidth: .infinity, minHeight: 180)
  }
}

/// An error line that sits next to the control that caused it.
struct InlineError: View {
  let message: String?
  var body: some View {
    if let message, !message.isEmpty {
      Label(message, systemImage: "exclamationmark.circle").foregroundStyle(Ink.error)
        .textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
    }
  }
}

enum Tone {
  case neutral, attention, error, success, accent
  var color: Color {
    switch self {
    case .neutral: Ink.support
    case .attention: Ink.attention
    case .error: Ink.error
    case .success: Ink.support
    case .accent: Ink.accent
    }
  }
}

/// A small status label. Color is always paired with text.
struct Badge: View {
  let text: String
  var tone: Tone = .neutral
  var systemImage: String? = nil
  var body: some View {
    HStack(spacing: 4) {
      if let systemImage { Image(systemName: systemImage) }
      Text(text)
    }
    .font(.caption.weight(.medium)).foregroundStyle(tone.color)
    .padding(.horizontal, 7).padding(.vertical, 2)
    .background(tone.color.opacity(0.12), in: Capsule())
  }
}

/// Shows "Saving…", "Saved" or an error after a settings change.
struct SaveStatus: View {
  enum Phase: Equatable { case idle, saving, saved, failed(String) }
  let phase: Phase
  var body: some View {
    switch phase {
    case .idle: EmptyView()
    case .saving: HStack(spacing: 6) { ProgressView().controlSize(.small); Text("Saving…") }.foregroundStyle(Ink.support)
    case .saved: Label("Saved", systemImage: "checkmark").foregroundStyle(Ink.support)
    case .failed(let message): InlineError(message: message)
    }
  }
}

// MARK: - Controls

/// An icon-only button with a tooltip and an accessible name.
struct IconButton: View {
  let label: String
  let systemImage: String
  var role: ButtonRole? = nil
  let action: () -> Void
  init(_ label: String, systemImage: String, role: ButtonRole? = nil, action: @escaping () -> Void) {
    self.label = label
    self.systemImage = systemImage
    self.role = role
    self.action = action
  }
  var body: some View {
    Button(label, systemImage: systemImage, role: role, action: action)
      .labelStyle(.iconOnly).buttonStyle(.borderless).help(label)
  }
}

/// A search field with a clear button.
struct SearchField: View {
  let prompt: String
  @Binding var text: String
  var body: some View {
    HStack(spacing: 6) {
      Image(systemName: "magnifyingglass").foregroundStyle(Ink.support)
      TextField(prompt, text: $text).textFieldStyle(.plain)
      if !text.isEmpty {
        Button("Clear", systemImage: "xmark.circle.fill") { text = "" }
          .labelStyle(.iconOnly).buttonStyle(.plain).foregroundStyle(Ink.support)
      }
    }
    .padding(.horizontal, 9).padding(.vertical, 6)
    .background(Ink.card, in: RoundedRectangle(cornerRadius: 8))
    .overlay { RoundedRectangle(cornerRadius: 8).strokeBorder(Ink.divider) }
  }
}

/// A row in a list of objects: icon, title, subtitle, trailing accessories. The whole row is the primary action.
struct ObjectRow<Trailing: View>: View {
  var systemImage: String? = nil
  let title: String
  var subtitle: String? = nil
  var selected = false
  var action: (() -> Void)? = nil
  @ViewBuilder var trailing: () -> Trailing

  var body: some View {
    HStack(spacing: 12) {
      if let systemImage { Image(systemName: systemImage).foregroundStyle(Ink.accent).frame(width: 20) }
      VStack(alignment: .leading, spacing: 3) {
        Text(title).font(.body.weight(.medium)).lineLimit(1)
        if let subtitle, !subtitle.isEmpty {
          Text(subtitle).font(.callout).foregroundStyle(Ink.support).lineLimit(2)
        }
      }
      Spacer(minLength: 8)
      trailing()
    }
    .padding(.horizontal, 14).padding(.vertical, 10)
    .background(selected ? Ink.selected : Ink.card, in: RoundedRectangle(cornerRadius: 10))
    .overlay { RoundedRectangle(cornerRadius: 10).strokeBorder(selected ? Ink.accent.opacity(0.6) : Ink.divider) }
    .contentShape(Rectangle())
    .onTapGesture { action?() }
    .accessibilityElement(children: .combine)
    .accessibilityAddTraits(action == nil ? [] : .isButton)
    .accessibilityAction { action?() }
  }
}

extension ObjectRow where Trailing == EmptyView {
  init(systemImage: String? = nil, title: String, subtitle: String? = nil, selected: Bool = false,
       action: (() -> Void)? = nil) {
    self.init(systemImage: systemImage, title: title, subtitle: subtitle, selected: selected, action: action,
              trailing: { EmptyView() })
  }
}

extension View {
  /// Asks before an irreversible action, naming the item and the consequence.
  func confirmDestructive<Item>(
    _ item: Binding<Item?>, title: @escaping (Item) -> String, message: @escaping (Item) -> String,
    action label: String = "Delete", perform: @escaping (Item) -> Void
  ) -> some View {
    alert(
      item.wrappedValue.map(title) ?? "", isPresented: Binding(get: { item.wrappedValue != nil }, set: { if !$0 { item.wrappedValue = nil } }),
      presenting: item.wrappedValue
    ) { value in
      Button("Cancel", role: .cancel) {}
      Button(label, role: .destructive) { perform(value) }
    } message: { value in
      Text(message(value))
    }
  }

  /// A card surface for a distinct object.
  func card(padding: CGFloat = 16) -> some View { self.padding(padding).paper() }
}

// MARK: - Formatting

enum Format {
  /// Rei timestamps are milliseconds since 1970.
  static func date(_ ms: Double) -> Date { Date(timeIntervalSince1970: ms / 1000) }
  static func relative(_ ms: Double) -> String {
    guard ms > 0 else { return "" }
    return date(ms).formatted(.relative(presentation: .named))
  }
  static func dateTime(_ ms: Double) -> String {
    guard ms > 0 else { return "" }
    return date(ms).formatted(date: .abbreviated, time: .shortened)
  }
  static func bytes(_ count: Double) -> String { ByteCountFormatter.string(fromByteCount: Int64(count), countStyle: .file) }
  static func number(_ value: Double) -> String { value.formatted(.number.precision(.fractionLength(0...2))) }
  /// 12.3K, 1.2M: compact counts with the same K/M labels as web.
  static func compact(_ value: Double) -> String {
    value.formatted(.number.notation(.compactName).precision(.fractionLength(0...1)).locale(Locale(identifier: "en_US")))
  }
  static func money(_ usd: Double) -> String { usd.formatted(.currency(code: "USD").precision(.fractionLength(2...4))) }
  static func duration(ms: Double) -> String {
    Duration.milliseconds(Int64(ms)).formatted(.units(allowed: [.hours, .minutes, .seconds], width: .abbreviated))
  }
}

// MARK: - API helpers

extension Workspace {
  /// Runs a request and reports failure in the window's error bar. Unlike `perform`, it does not block on `working`.
  @discardableResult
  func send(_ path: String, method: String = "POST", body: Value? = nil, query: [String: String] = [:]) async -> Value? {
    do {
      return try await api.call(path, method: method, body: body, query: query)
    } catch {
      report(error)
      return nil
    }
  }
}

extension String {
  /// Escapes one path segment for an API path.
  var segment: String { addingPercentEncoding(withAllowedCharacters: .urlPathAllowed.subtracting(CharacterSet(charactersIn: "/"))) ?? self }
}

extension View {
  /// Sizes a sheet to `width` × `idealHeight`, but never taller than the window it is attached to,
  /// so its buttons stay on screen in a small window.
  func fittingSheet(width: CGFloat, idealHeight: CGFloat) -> some View {
    modifier(FittingSheet(width: width, ideal: idealHeight))
  }
}

private struct FittingSheet: ViewModifier {
  let width: CGFloat
  let ideal: CGFloat
  @State private var limit: CGFloat?

  func body(content: Content) -> some View {
    content
      .frame(width: width, height: min(ideal, limit ?? ideal))
      .background(SheetParentProbe { height in
        let fit = max(360, height - 40)
        if limit != fit { limit = fit }
      })
  }
}

/// Reports the content height of the window a sheet is attached to.
private struct SheetParentProbe: NSViewRepresentable {
  let found: (CGFloat) -> Void

  func makeNSView(context: Context) -> Probe {
    let view = Probe()
    view.found = found
    return view
  }

  func updateNSView(_ view: Probe, context: Context) { view.found = found }

  final class Probe: NSView {
    var found: ((CGFloat) -> Void)?

    override func viewDidMoveToWindow() {
      super.viewDidMoveToWindow()
      // The sheet is attached to its parent just after its view moves into the sheet window.
      DispatchQueue.main.async { [weak self] in
        guard let parent = self?.window?.sheetParent else { return }
        self?.found?(parent.contentLayoutRect.height)
      }
    }
  }
}

extension View {
  /// Keeps the window at least `width` wide, widening it now if it is narrower. SwiftUI doesn't pass
  /// a split view's column minimums to its window, so the window has to be told.
  func windowMinWidth(_ width: CGFloat) -> some View {
    background(WindowMinWidth(width: width))
  }
}

private struct WindowMinWidth: NSViewRepresentable {
  let width: CGFloat

  func makeNSView(context: Context) -> Probe { Probe() }

  func updateNSView(_ view: Probe, context: Context) {
    view.width = width
    view.apply()
  }

  final class Probe: NSView {
    var width: CGFloat = 0

    override func viewDidMoveToWindow() {
      super.viewDidMoveToWindow()
      apply()
    }

    func apply() {
      DispatchQueue.main.async { [weak self] in
        guard let self, let window = self.window, window.sheetParent == nil else { return }
        window.contentMinSize.width = self.width
        let content = window.contentRect(forFrameRect: window.frame)
        guard content.width < self.width, !window.styleMask.contains(.fullScreen) else { return }
        var frame = window.frame
        frame.size.width += self.width - content.width
        if let screen = window.screen?.visibleFrame, frame.maxX > screen.maxX {
          frame.origin.x = max(screen.minX, screen.maxX - frame.width)
        }
        window.setFrame(frame, display: true, animate: true)
      }
    }
  }
}

/// An ⓘ that explains a figure or a column: it opens as you point at it (after a moment, so passing over it does
/// nothing) and on a click, and VoiceOver reads the explanation as its hint. Quicker and easier to read than a tooltip.
struct InfoTip: View {
  let text: String
  var label = "More information"
  @State private var shown = false
  @State private var hovering = false

  var body: some View {
    Button {
      shown.toggle()
    } label: {
      Image(systemName: "info.circle").font(.caption).foregroundStyle(hovering || shown ? Ink.primary : Ink.support)
        .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .onHover { hovering = $0 }
    .task(id: hovering) {
      if hovering {
        try? await Task.sleep(for: .milliseconds(250))
        if !Task.isCancelled && hovering { shown = true }
      } else {
        try? await Task.sleep(for: .milliseconds(150))
        if !Task.isCancelled && !hovering { shown = false }
      }
    }
    .popover(isPresented: $shown, arrowEdge: .bottom) {
      Text(text).font(.callout).foregroundStyle(Ink.primary)
        .fixedSize(horizontal: false, vertical: true)
        .frame(width: 260, alignment: .leading).padding(12)
    }
    .accessibilityLabel(label).accessibilityHint(text)
  }
}

extension View {
  /// Keeps an enclosing lazy `ScrollView` from resting past the end of its content. A lazy stack places rows it has
  /// not drawn yet by estimate; when they draw shorter (a long chat's tables, tool activity loading in), the view
  /// can be left scrolled into blank space below the last row. Put this inside the scroll view's content.
  func clampsScrollToContent() -> some View { background(ScrollClamp()) }

  /// Reports whether the reader is at the end of an enclosing vertical scroll view as they scroll it. Growing content
  /// does not count as leaving the end, so a transcript keeps following new rows unless the reader scrolls up.
  func followsBottom(_ following: Binding<Bool>) -> some View { background(ScrollFollow(following: following)) }

  /// Triggers `load` when an enclosing vertical scroll view scrolls within `threshold` points of its top (or fits
  /// without scrolling after initial layout settles), and asks `anchor` to keep the reader's place when content
  /// prepends above the viewport.
  func loadsOlderAtTop(
    anchor: TopScrollAnchor,
    enabled: Bool,
    threshold: CGFloat = 320,
    load: @escaping @MainActor () -> Void
  ) -> some View {
    background(ScrollTopLoader(anchor: anchor, enabled: enabled, threshold: threshold, load: load))
  }
}

/// Preserves the reader's viewport position across a brief settle window when older rows prepend above the visible area.
@MainActor
final class TopScrollAnchor {
  private weak var scrollView: NSScrollView?
  private var anchorFromBottom: CGFloat = 0
  private var lastHeight: CGFloat = 0
  private var anchorDeadline: Date?
  private var adjusting = false
  private var lastSize = CGSize.zero

  fileprivate var isAdjusting: Bool { adjusting }

  fileprivate func attach(to scrollView: NSScrollView) {
    self.scrollView = scrollView
    lastSize = scrollView.contentView.bounds.size
  }

  /// Captures the current scroll offset from the bottom when the list overflows and the reader has scrolled up.
  func preparePrepend() {
    guard let scroll = scrollView, let document = scroll.documentView else { return }
    let clip = scroll.contentView
    let visible = clip.bounds
    let height = document.frame.height
    guard height > visible.height + 1 else { return }
    let atEnd = document.isFlipped ? visible.maxY >= height - 12 : visible.minY <= 12
    guard !atEnd else { return }
    anchorFromBottom = document.isFlipped ? height - visible.origin.y : visible.origin.y
    lastHeight = height
    anchorDeadline = Date().addingTimeInterval(0.35)
  }

  fileprivate func documentFrameDidChange() {
    guard let deadline = anchorDeadline else { return }
    if Date() > deadline {
      anchorDeadline = nil
      return
    }
    guard let scroll = scrollView, let document = scroll.documentView else { return }
    let clip = scroll.contentView
    let visible = clip.bounds
    let newHeight = document.frame.height
    guard abs(newHeight - lastHeight) > 0.5 else { return }
    lastHeight = newHeight
    let maxY = max(0, newHeight - visible.height)
    let rawY = document.isFlipped ? newHeight - anchorFromBottom : anchorFromBottom
    let targetY = min(max(0, rawY), maxY)
    guard abs(visible.origin.y - targetY) > 0.5 else { return }
    adjusting = true
    clip.scroll(to: NSPoint(x: visible.origin.x, y: targetY))
    scroll.reflectScrolledClipView(clip)
    adjusting = false
  }

  @discardableResult
  fileprivate func clipBoundsDidChange() -> Bool {
    guard !adjusting, let scroll = scrollView, let document = scroll.documentView else { return false }
    let visible = scroll.contentView.bounds
    if abs(visible.width - lastSize.width) > 0.5 || abs(visible.height - lastSize.height) > 0.5 {
      lastSize = visible.size
      return false
    }
    guard let deadline = anchorDeadline else { return true }
    if Date() > deadline {
      anchorDeadline = nil
      return true
    }
    let height = document.frame.height
    if abs(height - lastHeight) > 0.5 {
      documentFrameDidChange()
      return false
    }
    anchorFromBottom = document.isFlipped ? height - visible.origin.y : visible.origin.y
    return true
  }
}

private struct ScrollTopLoader: NSViewRepresentable {
  let anchor: TopScrollAnchor
  let enabled: Bool
  let threshold: CGFloat
  let load: @MainActor () -> Void

  func makeNSView(context: Context) -> Probe { Probe() }

  func updateNSView(_ view: Probe, context: Context) {
    let reenabled = !view.enabled && enabled
    view.anchor = anchor
    view.enabled = enabled
    view.threshold = threshold
    view.load = load
    view.attach()
    if reenabled { view.scheduleChainCheck() }
  }

  final class Probe: NSView {
    var anchor: TopScrollAnchor?
    var enabled = false
    var threshold: CGFloat = 320
    var load: (@MainActor () -> Void)?
    private weak var watched: NSScrollView?
    private var observers: [NSObjectProtocol] = []
    private var readyForBackfill = false
    private var armTask: Task<Void, Never>?
    private var chainTask: Task<Void, Never>?

    override func viewDidMoveToWindow() {
      super.viewDidMoveToWindow()
      attach()
    }

    func attach() {
      guard let scroll = enclosingScrollView else { return }
      anchor?.attach(to: scroll)
      guard scroll !== watched else { return }
      observers.forEach(NotificationCenter.default.removeObserver)
      observers = []
      watched = scroll
      readyForBackfill = false
      armTask?.cancel()
      let clip = scroll.contentView
      clip.postsBoundsChangedNotifications = true
      scroll.documentView?.postsFrameChangedNotifications = true
      let center = NotificationCenter.default
      observers.append(
        center.addObserver(forName: NSView.boundsDidChangeNotification, object: clip, queue: .main) { [weak self] _ in
          MainActor.assumeIsolated {
            guard let self else { return }
            if let anchor = self.anchor {
              guard anchor.clipBoundsDidChange() else { return }
            }
            self.maybeLoadMore()
          }
        })
      if let document = scroll.documentView {
        observers.append(
          center.addObserver(forName: NSView.frameDidChangeNotification, object: document, queue: .main) {
            [weak self] _ in
            MainActor.assumeIsolated {
              guard let self else { return }
              self.anchor?.documentFrameDidChange()
              if self.anchor?.isAdjusting != true { self.scheduleChainCheck() }
            }
          })
      }
      armTask = Task { @MainActor [weak self] in
        try? await Task.sleep(for: .milliseconds(150))
        guard !Task.isCancelled, let self else { return }
        self.readyForBackfill = true
        self.maybeLoadMore()
      }
    }

    func scheduleChainCheck() {
      chainTask?.cancel()
      chainTask = Task { @MainActor [weak self] in
        try? await Task.sleep(for: .milliseconds(50))
        guard !Task.isCancelled, let self else { return }
        self.maybeLoadMore()
      }
    }

    func maybeLoadMore() {
      guard enabled, let scroll = watched, let document = scroll.documentView else { return }
      let visible = scroll.contentView.bounds
      let height = document.frame.height
      guard height > 0, visible.height > 0 else { return }
      let overflows = height > visible.height + 1
      let atEnd = document.isFlipped ? visible.maxY >= height - 12 : visible.minY <= 12
      let distanceFromTop = document.isFlipped ? visible.minY : height - visible.maxY
      if (overflows && !atEnd && distanceFromTop <= threshold) || (!overflows && readyForBackfill) {
        load?()
      }
    }

    override func viewWillMove(toWindow window: NSWindow?) {
      super.viewWillMove(toWindow: window)
      guard window == nil else { return }
      armTask?.cancel()
      chainTask?.cancel()
      observers.forEach(NotificationCenter.default.removeObserver)
      observers = []
      watched = nil
    }
  }
}

private struct ScrollFollow: NSViewRepresentable {
  @Binding var following: Bool
  func makeNSView(context: Context) -> Probe { Probe() }
  func updateNSView(_ view: Probe, context: Context) {
    view.following = $following
    view.attach()
  }

  final class Probe: NSView {
    var following: Binding<Bool>?
    private weak var watched: NSScrollView?
    private var observers: [NSObjectProtocol] = []
    private var lastSize = CGSize.zero

    override func viewDidMoveToWindow() {
      super.viewDidMoveToWindow()
      attach()
    }

    func attach() {
      guard let scroll = enclosingScrollView, scroll !== watched else { return }
      observers.forEach(NotificationCenter.default.removeObserver)
      observers = []
      watched = scroll
      let clip = scroll.contentView
      clip.postsBoundsChangedNotifications = true
      lastSize = clip.bounds.size
      observers.append(
        NotificationCenter.default.addObserver(
          forName: NSView.boundsDidChangeNotification, object: clip, queue: .main
        ) { [weak self] _ in
          MainActor.assumeIsolated { self?.scrolled() }
        })
    }

    private func scrolled() {
      guard let scroll = watched, let document = scroll.documentView else { return }
      let clip = scroll.contentView
      let visible = clip.bounds
      let height = document.frame.height
      guard height > 0 else { return }
      // Resizing the window or panel changes the clip's size, not where the reader stopped reading.
      if abs(visible.width - lastSize.width) > 0.5 || abs(visible.height - lastSize.height) > 0.5 {
        lastSize = visible.size
        return
      }
      let atEnd = document.isFlipped ? visible.maxY >= height - 12 : visible.minY <= 12
      if following?.wrappedValue != atEnd { following?.wrappedValue = atEnd }
    }

    override func viewWillMove(toWindow window: NSWindow?) {
      super.viewWillMove(toWindow: window)
      guard window == nil else { return }
      observers.forEach(NotificationCenter.default.removeObserver)
      observers = []
      watched = nil
    }
  }
}

private struct ScrollClamp: NSViewRepresentable {
  func makeNSView(context: Context) -> Probe { Probe() }
  func updateNSView(_ view: Probe, context: Context) { view.attach() }

  final class Probe: NSView {
    private weak var watched: NSScrollView?
    private var observers: [NSObjectProtocol] = []

    override func viewDidMoveToWindow() {
      super.viewDidMoveToWindow()
      attach()
    }

    func attach() {
      guard let scroll = enclosingScrollView, scroll !== watched else { return }
      observers.forEach(NotificationCenter.default.removeObserver)
      observers = []
      watched = scroll
      let clip = scroll.contentView
      clip.postsBoundsChangedNotifications = true
      scroll.documentView?.postsFrameChangedNotifications = true
      let center = NotificationCenter.default
      observers.append(
        center.addObserver(forName: NSView.boundsDidChangeNotification, object: clip, queue: .main) { [weak self] _ in
          MainActor.assumeIsolated { self?.schedule() }
        })
      if let document = scroll.documentView {
        observers.append(
          center.addObserver(forName: NSView.frameDidChangeNotification, object: document, queue: .main) {
            [weak self] _ in
            MainActor.assumeIsolated { self?.schedule() }
          })
      }
    }

    private var pending = false

    /// After the current layout pass, so the content has its final height.
    private func schedule() {
      guard !pending else { return }
      pending = true
      DispatchQueue.main.async { [weak self] in
        self?.pending = false
        self?.clamp()
      }
    }

    private func clamp() {
      guard let scroll = watched, let document = scroll.documentView else { return }
      let clip = scroll.contentView
      let visible = clip.bounds
      let height = document.frame.height
      guard height > 0 else { return }
      var origin = visible.origin
      if document.isFlipped {
        let end = max(0, height - visible.height)
        guard origin.y > end + 1 else { return }
        origin.y = end
      } else {
        guard origin.y < -1 else { return }
        origin.y = 0
      }
      clip.scroll(to: origin)
      scroll.reflectScrolledClipView(clip)
    }

    override func viewWillMove(toWindow window: NSWindow?) {
      super.viewWillMove(toWindow: window)
      guard window == nil else { return }
      observers.forEach(NotificationCenter.default.removeObserver)
      observers = []
      watched = nil
    }
  }
}

/// Content that scrolls sideways only when it is wider than its place. When it fits there is no scroller; when it
/// scrolls, a strip under the content holds the overlay scroll bar, which otherwise draws over the last line.
struct SidewaysScroll<Content: View>: View {
  @ViewBuilder let content: Content
  var body: some View {
    ViewThatFits(in: .horizontal) {
      content
      Scroller(.horizontal) { content }
    }
  }
}

/// Every scroll view in the app. macOS draws its scroll bar over the content while you scroll, which covered the
/// text at the right edge (and the last line of sideways content). This keeps a strip free along the edge the bar
/// draws on, so it never sits on text.
struct Scroller<Content: View>: View {
  static var gutter: CGFloat { 14 }
  let axes: Axis.Set
  let showsIndicators: Bool
  let content: Content

  init(_ axes: Axis.Set = .vertical, showsIndicators: Bool = true, @ViewBuilder content: () -> Content) {
    self.axes = axes
    self.showsIndicators = showsIndicators
    self.content = content()
  }

  var body: some View {
    ScrollView(axes, showsIndicators: showsIndicators) { content }
      .contentMargins(.trailing, showsIndicators && axes.contains(.vertical) ? Self.gutter : 0, for: .scrollContent)
      .contentMargins(.bottom, showsIndicators && axes.contains(.horizontal) ? Self.gutter : 0, for: .scrollContent)
  }
}

extension View {
  /// Sizes a preview sheet (a page, a file, an image) to most of the window it opens over: a sheet takes its
  /// minimum size otherwise, which left previews small in a big window. A margin shows the window behind, which a
  /// click closes the sheet on.
  func previewSheet() -> some View { modifier(PreviewSheet()) }
}

private struct PreviewSheet: ViewModifier {
  @State private var size = PreviewSheet.fit(NSApp.keyWindow ?? NSApp.mainWindow)

  static func fit(_ window: NSWindow?) -> CGSize {
    let area = window?.contentLayoutRect.size ?? CGSize(width: 1100, height: 760)
    return CGSize(
      width: min(1280, max(560, area.width - 120)),
      height: min(1000, max(420, area.height - 64)))
  }

  func body(content: Content) -> some View {
    content
      .frame(width: size.width, height: size.height)
      .background(SheetParentSize { parent in
        let next = Self.fit(parent)
        if next != size { size = next }
      })
  }
}

/// Reports the window a sheet is attached to, once it is attached.
private struct SheetParentSize: NSViewRepresentable {
  let found: (NSWindow) -> Void
  func makeNSView(context: Context) -> Probe {
    let view = Probe()
    view.found = found
    return view
  }
  func updateNSView(_ view: Probe, context: Context) { view.found = found }

  final class Probe: NSView {
    var found: ((NSWindow) -> Void)?
    override func viewDidMoveToWindow() {
      super.viewDidMoveToWindow()
      DispatchQueue.main.async { [weak self] in
        guard let parent = self?.window?.sheetParent else { return }
        self?.found?(parent)
      }
    }
  }
}
