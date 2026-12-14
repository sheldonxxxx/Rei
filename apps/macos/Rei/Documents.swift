import QuickLookUI
import SwiftUI

struct PreviewItem: Identifiable {
  let path, name: String
  var id: String { path }
}

private struct PreviewPane: NSViewRepresentable {
  let url: URL
  func makeNSView(context: Context) -> QLPreviewView {
    let pane = QLPreviewView(frame: .zero, style: .normal)!
    pane.autostarts = false
    pane.previewItem = url as NSURL
    return pane
  }
  func updateNSView(_ pane: QLPreviewView, context: Context) {
    if (pane.previewItem as? NSURL) as URL? != url { pane.previewItem = url as NSURL }
  }
  static func dismantleNSView(_ pane: QLPreviewView, coordinator: ()) { pane.close() }
}

/// Asks where to save a file and downloads it there.
@MainActor
func documentSaveAs(_ model: Workspace, path: String, name: String) {
  let panel = NSSavePanel()
  panel.nameFieldStringValue = (name as NSString).lastPathComponent
  guard panel.runModal() == .OK, let url = panel.url else { return }
  Task {
    do { try await model.api.download(path, to: url) } catch { model.report(error) }
  }
}

/// A Quick Look style viewer for a file Rei serves: Markdown and tables render natively, text shows its source, and
/// everything else (images, PDF, Office, audio, video) goes through Quick Look.
struct DocumentPreview: View {
  let item: PreviewItem
  let model: Workspace
  /// Library versions to switch between, newest first. Empty for chat attachments.
  var versions: [LibraryVersion] = []

  init(item: PreviewItem, model: Workspace, versions: [LibraryVersion] = []) {
    self.item = item
    self.model = model
    self.versions = versions
  }

  @State private var version: String?
  @State private var name: String?
  @State private var local: URL?
  @State private var text: String?
  @State private var error: String?
  @State private var source = false
  @State private var attempt = 0
  @Environment(\.dismiss) private var dismiss

  private static let textLimit = 2 * 1024 * 1024

  private var path: String {
    if let version, let chosen = versions.first(where: { $0.versionId == version }) { return chosen.contentPath }
    return item.path
  }
  private var shownName: String { name ?? item.name }
  private var kind: LibraryPreviewKind { LibraryPreviewKind(name: shownName, mediaType: "") }
  private var textual: Bool { [.text, .markdown, .csv, .tsv].contains(kind) }
  private var current: LibraryVersion? {
    versions.first { $0.versionId == version } ?? versions.first { item.path == $0.contentPath }
  }

  var body: some View {
    VStack(spacing: 0) {
      HStack(spacing: 10) {
        Image(systemName: kind.symbol(for: shownName)).foregroundStyle(Ink.accent).accessibilityHidden(true)
        VStack(alignment: .leading, spacing: 1) {
          Text(shownName).font(.headline).lineLimit(1).truncationMode(.middle)
          if let current {
            Text("\(Format.bytes(current.size)) · Version \(Int(current.number)) · \(current.creator)")
              .font(.caption).foregroundStyle(Ink.support)
          }
        }
        Spacer(minLength: 8)
        if versions.count > 1 {
          Picker("Version", selection: Binding(get: { version ?? current?.versionId ?? "" }, set: { version = $0 })) {
            ForEach(versions) { v in Text("v\(Int(v.number)) · \(v.creator)").tag(v.versionId) }
          }.labelsHidden().fixedSize().help("Show another version")
        }
        if [.markdown, .csv, .tsv].contains(kind) {
          Picker("View", selection: $source) {
            Text("Preview").tag(false)
            Text("Source").tag(true)
          }.pickerStyle(.segmented).labelsHidden().fixedSize()
        }
        IconButton("Save As…", systemImage: "square.and.arrow.down") {
          documentSaveAs(model, path: path, name: shownName)
        }
        Button("Done") { dismiss() }.keyboardShortcut(.cancelAction)
      }
      .padding(.horizontal, 16).padding(.vertical, 10)
      Divider()
      content.frame(maxWidth: .infinity, maxHeight: .infinity)
    }
    .previewSheet()
    .background(Ink.canvas)
    .task(id: "\(path)#\(attempt)") { await load() }
  }

  @ViewBuilder private var content: some View {
    if let error {
      VStack(spacing: 10) {
        Label(error, systemImage: "exclamationmark.triangle").foregroundStyle(Ink.error)
          .multilineTextAlignment(.center)
        HStack {
          Button("Try Again") { attempt += 1 }
          Button("Save As…") { documentSaveAs(model, path: path, name: shownName) }
        }
      }.padding(24)
    } else if let text {
      if source || kind == .text {
        DocumentSource(text: text)
      } else if kind == .markdown {
        Scroller {
          Group {
            if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
              Text("This file is empty.").foregroundStyle(Ink.support)
            } else {
              Reading(text: text, model: model)
            }
          }
          .padding(28).frame(maxWidth: 760, alignment: .leading).frame(maxWidth: .infinity)
        }
      } else {
        DocumentTable(text: text, separator: kind == .tsv ? "\t" : ",")
      }
    } else if let local {
      PreviewPane(url: local)
    } else {
      VStack(spacing: 8) {
        ProgressView()
        Text("Loading preview…").foregroundStyle(Ink.support)
      }
    }
  }

  private func load() async {
    local = nil
    text = nil
    error = nil
    // Chat links often carry only a file id; the real name decides how to show the file.
    if name == nil, (item.name as NSString).pathExtension.isEmpty,
      let match = item.path.firstMatch(of: /^files\/([^\/]+)\//)
    {
      if let detail = try? await model.api.call("files/" + String(match.1)) {
        let real = detail["file"]["name"].text
        if !real.isEmpty { name = real }
      }
    }
    let directory = FileManager.default.temporaryDirectory.appending(path: "rei-preview-" + UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    do {
      try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
      let file = (shownName as NSString).lastPathComponent
      let url = directory.appending(component: ["", ".", "..", "/"].contains(file) ? "Document" : file)
      try await model.api.download(path, to: url)
      try Task.checkCancellation()
      if textual {
        let size = (try? FileManager.default.attributesOfItem(atPath: url.path)[.size] as? Int) ?? 0
        guard size <= Self.textLimit else {
          error = "Text previews are limited to 2 MB. Save the file to read all of it."
          return
        }
        let data = try Data(contentsOf: url)
        let decoded: String
        if data.starts(with: [0xFF, 0xFE]) {
          decoded = String(data: data.dropFirst(2), encoding: .utf16LittleEndian) ?? ""
        } else {
          decoded = String(decoding: data.starts(with: [0xEF, 0xBB, 0xBF]) ? data.dropFirst(3) : data, as: UTF8.self)
        }
        guard !decoded.contains("\0") else {
          error = "This file contains binary data. Save it to open it in another app."
          return
        }
        text = decoded
        return
      }
      local = url
      // Quick Look reads the file while the preview is open; the folder goes when the sheet closes.
      while !Task.isCancelled { try await Task.sleep(for: .seconds(3600)) }
    } catch {
      if !Task.isCancelled { self.error = error.localizedDescription }
    }
  }
}

private struct DocumentSource: View {
  let text: String
  @State private var copied = false
  var body: some View {
    Scroller([.vertical, .horizontal]) {
      Text(verbatim: text.isEmpty ? "(Empty file)" : text)
        .font(.system(.body, design: .monospaced)).textSelection(.enabled)
        .fixedSize().padding(16).frame(maxWidth: .infinity, alignment: .leading)
    }
    .overlay(alignment: .topTrailing) {
      Button(copied ? "Copied" : "Copy", systemImage: copied ? "checkmark" : "doc.on.doc") {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        copied = true
      }.padding(10)
    }
  }
}

/// CSV and TSV as a table: up to 200 rows and 50 columns, quoted cells included.
private struct DocumentTable: View {
  let text: String
  let separator: Character

  init(text: String, separator: Character) {
    self.text = text
    self.separator = separator
    let parsed = Self.rows(text, separator: separator)
    rows = parsed.rows
    truncated = parsed.truncated
  }
  private let rows: [[String]]
  private let truncated: Bool

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      if truncated {
        Text("Showing up to 200 rows and 50 columns. Save the file for all data.")
          .font(.callout).foregroundStyle(Ink.support).padding(12)
      }
      if rows.isEmpty {
        Text("(Empty file)").foregroundStyle(Ink.support).padding(16)
      } else {
        Scroller([.vertical, .horizontal]) {
          Grid(alignment: .leading, horizontalSpacing: 16, verticalSpacing: 6) {
            ForEach(rows.indices, id: \.self) { r in
              GridRow {
                ForEach(rows[r].indices, id: \.self) { c in
                  Text(verbatim: rows[r][c]).fontWeight(r == 0 ? .semibold : .regular).lineLimit(3)
                    .frame(maxWidth: 320, alignment: .leading)
                }
              }
              if r == 0 { Divider() }
            }
          }.textSelection(.enabled).padding(16)
        }
      }
    }
  }

  static func rows(_ text: String, separator: Character, maxRows: Int = 200, maxColumns: Int = 50) -> (
    rows: [[String]], truncated: Bool
  ) {
    var rows: [[String]] = []
    var row: [String] = []
    var cell = ""
    var quoted = false
    var truncated = false
    let chars = Array(text)
    var i = 0
    func push() {
      if row.count < maxColumns { row.append(cell) } else { truncated = true }
      cell = ""
    }
    while i < chars.count {
      let c = chars[i]
      if c == "\"" {
        if quoted && i + 1 < chars.count && chars[i + 1] == "\"" {
          cell.append("\"")
          i += 1
        } else if quoted || cell.isEmpty {
          quoted.toggle()
        } else {
          cell.append(c)
        }
      } else if !quoted && c == separator {
        push()
      } else if !quoted && (c == "\n" || c == "\r" || c == "\r\n") {
        push()
        rows.append(row)
        row = []
        if c == "\r", i + 1 < chars.count, chars[i + 1] == "\n" { i += 1 }
        if rows.count >= maxRows {
          return (rows, truncated || i < chars.count - 1)
        }
      } else {
        cell.append(c)
      }
      i += 1
    }
    if !cell.isEmpty || !row.isEmpty {
      push()
      rows.append(row)
    }
    return (rows, truncated)
  }
}

struct DocumentLink: View {
  let model: Workspace
  let item: PreviewItem
  @State private var preview = false
  var body: some View {
    Button(item.name, systemImage: LibraryPreviewKind(name: item.name, mediaType: "").symbol(for: item.name)) {
      preview = true
    }
    .buttonStyle(.borderless).help("Preview " + item.name)
    .contextMenu {
      Button("Preview") { preview = true }
      Button("Save As…") { documentSaveAs(model, path: item.path, name: item.name) }
    }
    .sheet(isPresented: $preview) { DocumentPreview(item: item, model: model) }
  }
}
