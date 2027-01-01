import AppKit
import SwiftUI

// Small helpers shared by the General, Notifications, Memory, Permissions, MCP, Backups and Usage panes.

/// A Settings pane with a title and full-width tabs. Every tab stays mounted, so unsaved edits survive switching.
struct GeneralTabbedPage<Tab: Hashable, Actions: View, Content: View>: View {
  let title: String
  var lead: String? = nil
  let tabs: [(Tab, String)]
  @Binding var selection: Tab
  @ViewBuilder var actions: () -> Actions
  @ViewBuilder var content: (Tab) -> Content

  var body: some View {
    VStack(spacing: 0) {
      HStack(alignment: .firstTextBaseline, spacing: 12) {
        VStack(alignment: .leading, spacing: 4) {
          Text(title).font(.title2.bold())
          if let lead { Text(lead).foregroundStyle(Ink.support) }
        }
        Spacer(minLength: 12)
        HStack(spacing: 8) { actions() }
      }
      .padding(.horizontal, 20).padding(.top, 18)
      PaneTabs(tabs: tabs, selection: $selection, content: content)
    }
    .background(Ink.canvas)
  }
}

extension GeneralTabbedPage where Actions == EmptyView {
  init(
    title: String, lead: String? = nil, tabs: [(Tab, String)], selection: Binding<Tab>,
    @ViewBuilder content: @escaping (Tab) -> Content
  ) {
    self.init(
      title: title, lead: lead, tabs: tabs, selection: selection, actions: { EmptyView() }, content: content)
  }
}

extension View {
  /// The grouped form style every Settings tab uses.
  func generalForm() -> some View {
    formStyle(.grouped).scrollContentBackground(.hidden).background(Ink.canvas)
  }

  /// Opens the tab that `AppModel.settingsItem` names, then clears it.
  func generalOpensItem<Tab: Hashable>(_ selection: Binding<Tab>, match: @escaping (String) -> Tab?) -> some View {
    modifier(OpensSettingsItem(selection: selection, match: match))
  }
}

private struct OpensSettingsItem<Tab: Hashable>: ViewModifier {
  @Binding var selection: Tab
  let match: (String) -> Tab?
  @State private var section: SettingsSection?

  func body(content: Content) -> some View {
    content
      .onAppear {
        section = AppModel.shared.settings
        open(AppModel.shared.settings)
      }
      // Asked for while this section already shows.
      .onChange(of: AppModel.shared.settingsItem) { open(section) }
  }

  private func open(_ section: SettingsSection?) {
    guard section == AppModel.shared.settings, let item = AppModel.shared.settingsItem, let tab = match(item) else {
      return
    }
    selection = tab
    AppModel.shared.settingsItem = nil
  }
}

/// The title and help text of a setting, for the label of a Toggle, Picker or LabeledContent.
struct GeneralLabel: View {
  let title: String
  var help: String? = nil
  init(_ title: String, help: String? = nil) {
    self.title = title
    self.help = help
  }
  var body: some View {
    VStack(alignment: .leading, spacing: 2) {
      Text(title)
      if let help, !help.isEmpty {
        Text(help).font(.callout).foregroundStyle(Ink.support).fixedSize(horizontal: false, vertical: true)
      }
    }
  }
}

/// Copies text to the clipboard and says so for a moment.
struct GeneralCopyButton: View {
  let text: String
  var label = "Copy"
  var iconOnly = true
  @State private var copied = false

  var body: some View {
    let title = copied ? "Copied" : label
    Button(title, systemImage: copied ? "checkmark" : "doc.on.doc") {
      NSPasteboard.general.clearContents()
      NSPasteboard.general.setString(text, forType: .string)
      copied = true
      Task {
        try? await Task.sleep(for: .seconds(1.5))
        copied = false
      }
    }
    .labelStyle(iconOnly ? GeneralLabelStyle(.iconOnly) : GeneralLabelStyle(.titleAndIcon))
    .buttonStyle(.borderless).help(label)
  }
}

/// Type-erased label style so a button can switch between icon-only and title-and-icon.
struct GeneralLabelStyle: LabelStyle {
  private let make: (Configuration) -> AnyView
  init<S: LabelStyle>(_ style: S) { make = { AnyView(style.makeBody(configuration: $0)) } }
  func makeBody(configuration: Configuration) -> some View { make(configuration) }
}

/// Text that can be selected and copied, in the mono face, on a quiet inset.
struct GeneralCode: View {
  let text: String
  var copyLabel: String? = nil
  var body: some View {
    HStack(alignment: .top, spacing: 8) {
      Text(text).font(.system(.callout, design: .monospaced)).textSelection(.enabled)
        .frame(maxWidth: .infinity, alignment: .leading).fixedSize(horizontal: false, vertical: true)
      if let copyLabel { GeneralCopyButton(text: text, label: copyLabel) }
    }
    .padding(.horizontal, 10).padding(.vertical, 7)
    .background(Ink.inset, in: RoundedRectangle(cornerRadius: 8))
  }
}

/// A small number tile: a label, a value and optional help in its tooltip.
struct GeneralStat: View {
  let label: String
  let value: String
  var help: String? = nil
  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 4) {
        Text(label).font(.caption).foregroundStyle(Ink.support)
        if help != nil {
          Image(systemName: "info.circle").font(.caption2).foregroundStyle(Ink.support).accessibilityHidden(true)
        }
      }
      Text(value).font(.title3.weight(.semibold)).monospacedDigit().lineLimit(1).minimumScaleFactor(0.7)
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .padding(12)
    .background(Ink.card, in: RoundedRectangle(cornerRadius: 10))
    .overlay { RoundedRectangle(cornerRadius: 10).strokeBorder(Ink.divider) }
    .help(help ?? "")
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(label)
    .accessibilityValue(value)
    .accessibilityHint(help ?? "")
  }
}

/// A grid of number tiles that wraps to the available width.
struct GeneralStats: View {
  let items: [GeneralStat]
  var body: some View {
    LazyVGrid(columns: [GridItem(.adaptive(minimum: 130), spacing: 10)], alignment: .leading, spacing: 10) {
      ForEach(items.indices, id: \.self) { items[$0] }
    }
  }
}

extension Workspace {
  /// The words to show for a failed request; an expired session also signs the window out.
  func generalMessage(_ error: Error) -> String {
    if case ClientError.expired = error { expired = true }
    return error.localizedDescription
  }
}

/// Signing this Mac out from Settings: the same as Sign Out in the chat window.
@MainActor
enum GeneralSession {
  static func signOut(_ model: Workspace, revoke: Bool = true) async {
    await LinkHelper.shared.signedOut()
    if revoke { try? await model.api.post("auth/logout") }
    let key = model.api.origin.absoluteString
    try? Keychain.remove(key)
    UserDefaults.standard.set("", forKey: "server")
    if AppModel.shared.workspace === model { AppModel.shared.workspace = nil }
  }
}

extension Format {
  /// "3 days ago" for a past time, or "Never" when there is none.
  static func generalAgo(_ ms: Double?) -> String {
    guard let ms, ms > 0 else { return "Never" }
    return relative(ms)
  }
}
