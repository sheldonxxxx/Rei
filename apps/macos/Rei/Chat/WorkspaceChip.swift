import SwiftUI

/// The composer's folder chip (ADR 0033, ticket 09): picks whether this chat works in Rei's sandbox or in an added
/// folder on a linked device (this Mac listed first). Only the owner sets it via `PATCH /api/sessions/:id`.
struct ComposerWorkspaceChip: View {
  let model: Workspace
  let id: String
  let session: Chat
  @State private var devices: [Value]?
  @State private var showing = false
  @State private var query = ""
  @State private var saving = false
  @State private var error: String?

  private var current: Value? {
    guard let ws = session.workspace, ws != .null, !ws["deviceId"].text.isEmpty else { return nil }
    return ws
  }

  private struct DeviceGroup: Identifiable {
    let id: String
    let label: String
    let isCurrent: Bool
    let folders: [Value]
  }

  /// Online devices lending folders right now, with this Mac first.
  private var lentGroups: [DeviceGroup] {
    guard let devices else { return [] }
    let mapped: [DeviceGroup] = devices.compactMap { device in
      guard device["link"]["online"].flag else { return nil }
      let folders = device["link"]["offers"]["workspace"]["folders"].list
      guard !folders.isEmpty else { return nil }
      return DeviceGroup(
        id: device["id"].text,
        label: device["label"].text.isEmpty ? "Device" : device["label"].text,
        isCurrent: device["current"].flag,
        folders: folders
      )
    }
    return mapped.sorted { a, b in
      if a.isCurrent != b.isCurrent { return a.isCurrent }
      return false
    }
  }

  private var label: String {
    guard let current else { return "Sandbox" }
    let folder = current["folderName"].text.isEmpty ? current["folderKey"].text : current["folderName"].text
    let device = devices?.first { $0["id"].text == current["deviceId"].text }?["label"].text
    let deviceLabel = (device?.isEmpty == false ? device! : nil)
      ?? (current["deviceLabel"].text.isEmpty ? "Device" : current["deviceLabel"].text)
    return "\(folder) · \(deviceLabel)"
  }

  /// What this Mac lends right now, from Rei Link's latest settings; changes reload the chip so a folder added in
  /// Settings shows up in an already open chat.
  private var linkSignal: String {
    guard let status = LinkHelper.shared.status else { return "nostatus" }
    let settings = status.settings
    let folders = settings.lend && settings.foldersEnabled
      ? settings.folders.filter(\.valid).map { "\($0.key):\($0.readOnly)" }.joined(separator: ",")
      : ""
    return "\(status.state.rawValue)|\(settings.lend)|\(folders)"
  }

  /// Keys this Mac should be offering while it is linked, so a fetch racing Rei Link's offers frame can retry.
  private var expectedLocalFolderKeys: Set<String> {
    guard let status = LinkHelper.shared.status, status.state == .lending else { return [] }
    let settings = status.settings
    guard settings.lend, settings.foldersEnabled else { return [] }
    return Set(settings.folders.filter(\.valid).map(\.key))
  }

  private func containsExpectedLocalFolders(_ list: [Value]) -> Bool {
    let expected = expectedLocalFolderKeys
    guard !expected.isEmpty else { return true }
    guard let current = list.first(where: { $0["current"].flag }) else { return false }
    let offered = Set(current["link"]["offers"]["workspace"]["folders"].list.map { $0["key"].text })
    return expected.isSubset(of: offered)
  }

  var body: some View {
    let signal = linkSignal
    // A non-empty container keeps the task alive while the chip is hidden; an empty Group would skip it.
    ZStack {
      if current != nil || !lentGroups.isEmpty {
        Button {
          query = ""
          error = nil
          showing.toggle()
        } label: {
          HStack(spacing: 4) {
            Image(systemName: "folder")
            Text(label).lineLimit(1).truncationMode(.tail)
          }
          .frame(maxWidth: 200, alignment: .leading)
        }
        .fixedSize().padding(.leading, 14)
        .help("Where this chat works")
        .accessibilityLabel("Works in: \(label). Change")
        .popover(isPresented: $showing, arrowEdge: .top) {
          popoverBody
            .frame(width: 340)
            .padding(10)
            .task { await loadDevices() }
        }
      }
    }
    .task(id: "\(id)\n\(signal)") {
      await loadDevices()
      // A chat can load before Rei Link finishes connecting at launch; keep checking while the chip is hidden.
      while !Task.isCancelled {
        guard current == nil, lentGroups.isEmpty, LinkHelper.shared.available else { return }
        try? await Task.sleep(for: .seconds(2))
        guard !Task.isCancelled else { return }
        let before = linkSignal
        await LinkHelper.shared.refresh()
        if linkSignal != before { await loadDevices() }
      }
    }
  }

  @ViewBuilder
  private var popoverBody: some View {
    let q = query.trimmingCharacters(in: .whitespaces).lowercased()
    let showSandbox = q.isEmpty || "sandbox".contains(q) || "rei".contains(q)
    let groups = lentGroups.compactMap { group -> DeviceGroup? in
      let matched = group.folders.filter { folder in
        q.isEmpty
          || folder["name"].text.lowercased().contains(q)
          || folder["path"].text.lowercased().contains(q)
          || group.label.lowercased().contains(q)
      }
      return matched.isEmpty ? nil : DeviceGroup(id: group.id, label: group.label, isCurrent: group.isCurrent, folders: matched)
    }
    let currentDevice = current.flatMap { ws in devices?.first { $0["id"].text == ws["deviceId"].text } }
    let currentListed = current.map { ws in
      lentGroups.contains { $0.id == ws["deviceId"].text && $0.folders.contains { $0["key"].text == ws["folderKey"].text } }
    } ?? false

    VStack(alignment: .leading, spacing: 8) {
      SearchField(prompt: "Search folders", text: $query)
      Scroller {
        VStack(alignment: .leading, spacing: 2) {
          if showSandbox {
            row(
              selected: current == nil,
              disabled: saving,
              title: "Sandbox",
              detail: "Rei's own sandbox",
              note: nil
            ) {
              if current == nil { showing = false } else { choose(nil) }
            }
          }
          if let current, !currentListed {
            let note = currentDevice?["link"]["online"].flag == true ? "Not shared now" : "Offline"
            row(
              selected: true,
              disabled: true,
              title: current["folderName"].text.isEmpty ? current["folderKey"].text : current["folderName"].text,
              detail: currentDevice?["label"].text.isEmpty == false ? currentDevice?["label"].text : current["deviceLabel"].text,
              note: note
            ) {}
          }
          ForEach(groups) { group in
            Text(group.isCurrent ? "\(group.label) (this Mac)" : group.label)
              .font(.caption.weight(.medium))
              .foregroundStyle(Ink.support)
              .padding(.horizontal, 8)
              .padding(.top, 6)
              .padding(.bottom, 2)
            ForEach(Array(group.folders.enumerated()), id: \.offset) { _, folder in
              let key = folder["key"].text
              let selected = current?["deviceId"].text == group.id && current?["folderKey"].text == key
              row(
                selected: selected,
                disabled: saving,
                title: folder["name"].text,
                detail: folder["path"].text,
                note: folder["readOnly"].flag ? "Read only" : nil
              ) {
                if selected { showing = false } else { choose(["deviceId": .string(group.id), "folderKey": .string(key)]) }
              }
            }
          }
          if !showSandbox && groups.isEmpty {
            Text("No folders match.")
              .font(.callout)
              .foregroundStyle(Ink.support)
              .padding(8)
          }
        }
      }
      .frame(maxHeight: 280)
      .opacity(saving ? 0.7 : 1)
      InlineError(message: error)
    }
  }

  private func row(
    selected: Bool,
    disabled: Bool,
    title: String,
    detail: String?,
    note: String?,
    action: @escaping () -> Void
  ) -> some View {
    Button(action: action) {
      HStack(spacing: 8) {
        Image(systemName: "checkmark")
          .font(.caption.weight(.semibold))
          .opacity(selected ? 1 : 0)
          .frame(width: 14)
        VStack(alignment: .leading, spacing: 1) {
          Text(title).lineLimit(1)
          if let detail, !detail.isEmpty {
            Text(detail).font(.caption).foregroundStyle(Ink.support).lineLimit(1).truncationMode(.middle)
          }
        }
        Spacer(minLength: 8)
        if let note {
          Text(note).font(.caption).foregroundStyle(Ink.support)
        }
      }
      .padding(.horizontal, 8)
      .padding(.vertical, 6)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(selected ? Ink.selected : .clear, in: RoundedRectangle(cornerRadius: 8))
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .disabled(disabled)
  }

  private func loadDevices() async {
    for attempt in 0..<5 {
      if let res = try? await model.api.call("devices") {
        let list = res["devices"].list
        devices = list
        if containsExpectedLocalFolders(list) || attempt == 4 { return }
      } else if attempt == 4 {
        return
      }
      try? await Task.sleep(for: .milliseconds(200))
    }
  }

  private func choose(_ workspace: Value?) {
    saving = true
    error = nil
    Task {
      defer { saving = false }
      do {
        _ = try await model.api.call(
          "sessions/" + id.segment,
          method: "PATCH",
          body: ["workspace": workspace ?? .null]
        )
        showing = false
        await model.refresh()
      } catch {
        self.error = error.localizedDescription
      }
    }
  }
}
