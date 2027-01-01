import SwiftUI

// MARK: - Page

/// One Knowledge page: read it, edit it against the revision it opened, and manage its place, flags and history.
struct KnowledgePageView: View {
  let id: String
  let model: Workspace
  let tree: KnowledgeTree
  let wide: Bool
  let anchor: String?
  let startEditing: Bool
  let open: (String, String?) -> Void
  let filterTag: (String) -> Void
  let newChild: (KnowledgeNode) -> Void
  let treeChanged: () -> Void
  /// The page left this place (moved to Trash): open the id given, or the overview.
  let left: (String?) -> Void

  @State private var detail: KnowledgeDetail?
  @State private var loadError: String?
  @State private var error: String?
  @State private var editing = false
  @State private var busy = false
  @State private var moving = false
  @State private var trashing = false
  @State private var history = false
  @State private var reload = 0
  @State private var ticks = KnowledgeTicks()
  @State private var ticking: Task<Void, Never>?

  private var route: KnowledgeRoute { KnowledgeRoute.shared }

  var body: some View {
    Group {
      if let detail {
        if editing {
          KnowledgePageEditor(
            detail: detail, model: model, wide: wide,
            draft: Binding(
              get: { route.drafts[id] ?? KnowledgeDraft(detail) },
              set: { route.drafts[id] = $0 }),
            saved: { next in
              self.detail = next
              route.drafts[id] = nil
              editing = false
              treeChanged()
            },
            savedPart: { next in
              self.detail = next
              treeChanged()
            },
            cancel: {
              route.drafts[id] = nil
              editing = false
            })
        } else {
          reader(detail)
        }
      } else if let loadError {
        FailureState(message: loadError) { reload += 1 }
      } else {
        ProgressView("Opening page…").frame(maxWidth: .infinity, maxHeight: .infinity)
      }
    }
    .task(id: "\(reload)|\(model.knowledgeChanges.version(of: id))") { await load() }
    .onAppear { if startEditing || route.drafts[id] != nil { editing = true } }
    .sheet(isPresented: $moving) {
      if let detail {
        KnowledgeMoveSheet(
          pageID: detail.page.id, title: detail.page.title, parentID: detail.page.parentId, tree: tree, model: model
        ) { _ in
          reload += 1
          treeChanged()
        }
      }
    }
    .sheet(isPresented: $history) {
      if let detail {
        KnowledgeHistorySheet(detail: detail, model: model) { next in
          self.detail = next
          treeChanged()
        }
      }
    }
    .alert(
      "Move “\(detail?.page.title ?? "")” to Trash?", isPresented: $trashing
    ) {
      Button("Cancel", role: .cancel) {}
      Button("Move to Trash", role: .destructive) { Task { await trash() } }
    } message: {
      let below = tree.descendants(of: id).count
      Text(
        (below > 0 ? "Its \(below) subpage\(below == 1 ? "" : "s") go\(below == 1 ? "es" : "") with it. " : "")
          + "You can restore it from Trash for 30 days.")
    }
  }

  // MARK: Reader

  private func reader(_ detail: KnowledgeDetail) -> some View {
    let page = detail.page
    return ScrollViewReader { proxy in
      Scroller {
        VStack(alignment: .leading, spacing: 16) {
          toolbar(detail)
          if !detail.ancestors.isEmpty {
            HStack(spacing: 4) {
              ForEach(detail.ancestors) { link in
                Button(link.title) { open(link.id, nil) }.buttonStyle(.link)
                Image(systemName: "chevron.right").font(.caption2).foregroundStyle(Ink.support)
              }
            }.font(.callout).lineLimit(1)
          }
          VStack(alignment: .leading, spacing: 6) {
            Text(page.title).font(.system(size: 28, weight: .bold)).textSelection(.enabled)
            if !page.description.isEmpty {
              Text(page.description).font(.title3).foregroundStyle(Ink.support).textSelection(.enabled)
            }
            HStack(spacing: 8) {
              Text("\(page.updatedBy.name) · \(Format.relative(page.updatedAt))")
              if page.pinned { Badge(text: "Pinned", systemImage: "pin.fill") }
              if page.locked { Badge(text: "Locked for agents", tone: .attention, systemImage: "lock.fill") }
              if page.external { Badge(text: "Written outside Rei", systemImage: "arrow.down.doc") }
            }.font(.caption).foregroundStyle(Ink.support)
            if !page.metadata.tags.isEmpty {
              HStack(spacing: 6) {
                ForEach(page.metadata.tags, id: \.self) { tag in
                  Button(tag) { filterTag(tag) }
                    .buttonStyle(.plain).font(.caption.weight(.medium))
                    .padding(.horizontal, 8).padding(.vertical, 3).background(Ink.selected, in: Capsule())
                    .help("Show pages tagged \(tag)")
                }
              }
            }
          }
          InlineError(message: error)
          Divider()
          if detail.body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            Text("This page is empty.").foregroundStyle(Ink.support)
            Button("Write It", systemImage: "pencil") { editing = true }
          } else {
            Reading(text: detail.body, model: model, tick: { index, done in
              toggleTask(index, done, shown: detail.page.revision)
            }, anchor: anchor)
            .font(.system(size: 16)).textSelection(.enabled)
          }
          related(detail)
        }
        .padding(28).frame(maxWidth: 820, alignment: .leading).frame(maxWidth: .infinity)
      }
      .task(id: anchor) {
        guard let anchor, !anchor.isEmpty else { return }
        try? await Task.sleep(for: .milliseconds(150))
        proxy.scrollTo(
          anchor.lowercased().replacingOccurrences(of: #"[^\p{L}\p{M}\d_ -]"#, with: "", options: .regularExpression)
            .replacingOccurrences(of: " ", with: "-"), anchor: .top)
      }
    }
  }

  private func toolbar(_ detail: KnowledgeDetail) -> some View {
    let page = detail.page
    return HStack(spacing: 10) {
      Spacer()
      IconButton(page.pinned ? "Unpin" : "Pin to overview and agent prompts",
                 systemImage: page.pinned ? "pin.slash" : "pin") {
        Task { await flag(["pinned": .bool(!page.pinned)]) }
      }.disabled(busy)
      IconButton(page.locked ? "Unlock for agents" : "Lock for agents (they can only add to the end)",
                 systemImage: page.locked ? "lock.open" : "lock") {
        Task { await flag(["locked": .bool(!page.locked)]) }
      }.disabled(busy)
      IconButton("History", systemImage: "clock.arrow.circlepath") { history = true }
      Menu {
        if let node = tree.byID[page.id] { Button("Add Subpage…", systemImage: "plus") { newChild(node) } }
        if !page.inbox { Button("Move To…", systemImage: "arrow.turn.up.right") { moving = true } }
        Button("Export Markdown…", systemImage: "square.and.arrow.down") {
          saveFile(model, path: "knowledge/pages/\(page.id.segment)/markdown", name: page.title + ".md")
        }
        Button("Copy Link", systemImage: "link") {
          NSPasteboard.general.clearContents()
          NSPasteboard.general.setString("page:\(page.id)", forType: .string)
        }
        if !page.inbox {
          Divider()
          Button("Move to Trash…", systemImage: "trash", role: .destructive) { trashing = true }
        }
      } label: {
        Label("More", systemImage: "ellipsis.circle")
      }.menuIndicator(.hidden).labelStyle(.iconOnly).fixedSize().help("More actions")
      Button("Edit", systemImage: "pencil") { editing = true }
        .buttonStyle(.borderedProminent).keyboardShortcut("e").help("Edit page (⌘E)")
    }
  }

  @ViewBuilder private func related(_ detail: KnowledgeDetail) -> some View {
    if !detail.children.isEmpty {
      section("Subpages") {
        ForEach(detail.children) { child in
          Button { open(child.id, nil) } label: {
            Label(child.title, systemImage: "doc.text")
          }.buttonStyle(.link)
        }
      }
    }
    if !detail.backlinks.isEmpty {
      section("Linked from") {
        ForEach(detail.backlinks) { link in
          Button { open(link.id, nil) } label: {
            VStack(alignment: .leading, spacing: 1) {
              Text(link.title)
              if let path = link.path, !path.isEmpty { Text(path).font(.caption).foregroundStyle(Ink.support) }
            }
          }.buttonStyle(.link)
        }
      }
    }
    if !detail.files.isEmpty {
      section("Files") {
        ForEach(detail.files) { file in
          HStack {
            DocumentLink(
              model: model,
              item: PreviewItem(
                path: "files/\(file.fileId.segment)/content", name: file.name ?? "File"))
            .disabled(!file.available)
            if file.versionId != nil { Text("pinned version").font(.caption).foregroundStyle(Ink.support) }
            if !file.available { Text("unavailable").font(.caption).foregroundStyle(Ink.error) }
          }
        }
      }
    }
  }

  private func section<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      Text(title).font(.headline)
      content()
    }.padding(.top, 8)
  }

  // MARK: Actions

  private func load() async {
    do {
      let result = try await model.api.call("knowledge/pages/\(id.segment)")
      try Task.checkCancellation()
      show(try result.decoded(KnowledgeDetail.self))
      loadError = nil
    } catch {
      if !Task.isCancelled { loadError = error.localizedDescription }
    }
  }

  /// A change of ours may have been answered while a load was on its way: never go back to an older revision.
  private func show(_ next: KnowledgeDetail) {
    if next.page.revision >= (detail?.page.revision ?? 0) { detail = next }
  }

  private func patch(_ body: Value) async -> Bool {
    busy = true
    defer { busy = false }
    do {
      let result = try await model.api.call("knowledge/pages/\(id.segment)", method: "PATCH", body: body)
      show(try result.decoded(KnowledgeDetail.self))
      error = nil
      return true
    } catch {
      self.error = error.localizedDescription
      return false
    }
  }

  private func flag(_ body: Value) async {
    if await patch(body) { treeChanged() }
  }

  private func toggleTask(_ index: Int, _ done: Bool, shown: Double) {
    let earlier = ticking
    ticking = Task {
      await earlier?.value
      let base = ticks.base(shown: shown)
      do {
        let result = try await model.api.call(
          "knowledge/pages/\(id.segment)", method: "PATCH",
          body: ["task": ["index": .number(Double(index)), "done": .bool(done)], "baseRevision": .number(base)])
        let next = try result.decoded(KnowledgeDetail.self)
        ticks.saved(next.page.revision)
        show(next)
        error = nil
      } catch {
        ticks.refused()
        self.error = error.localizedDescription
        reload += 1
      }
    }
  }

  private func trash() async {
    busy = true
    defer { busy = false }
    do {
      try await model.api.call("knowledge/pages/\(id.segment)/trash", method: "POST")
      left(detail?.page.parentId)
    } catch { self.error = error.localizedDescription }
  }
}

// MARK: - Editor

private struct KnowledgePageEditor: View {
  let detail: KnowledgeDetail
  let model: Workspace
  let wide: Bool
  @Binding var draft: KnowledgeDraft
  let saved: (KnowledgeDetail) -> Void
  /// Saved, but more was typed meanwhile: the editor stays open with the rest.
  let savedPart: (KnowledgeDetail) -> Void
  let cancel: () -> Void

  enum Mode: String { case write, split, preview }
  @State private var mode: Mode = .write
  @State private var tagEntry = ""
  @State private var error: String?
  @State private var busy = false
  @State private var newer: KnowledgeDetail?
  @State private var discarding = false
  @State private var showingTheirs = false

  private var dirty: Bool { draft.differs(from: detail) }

  var body: some View {
    VStack(spacing: 0) {
      HStack(spacing: 10) {
        Text("Editing").font(.headline)
        Picker("View", selection: $mode) {
          Text("Write").tag(Mode.write)
          if wide { Text("Split").tag(Mode.split) }
          Text("Preview").tag(Mode.preview)
        }.pickerStyle(.segmented).labelsHidden().fixedSize()
        Spacer()
        Button(draft.source == nil ? "Edit Markdown Source" : "Edit Properties and Body") { toggleSource() }
          .buttonStyle(.link)
        Button("Cancel") { if dirty { discarding = true } else { cancel() } }
          .keyboardShortcut(.cancelAction).disabled(busy)
        Button(busy ? "Saving…" : "Save") { Task { await save() } }
          .buttonStyle(.borderedProminent).keyboardShortcut("s")
          .disabled(busy || newer != nil || !dirty
            || (draft.source == nil && draft.title.trimmingCharacters(in: .whitespaces).isEmpty))
      }
      .padding(.horizontal, 20).padding(.vertical, 10)
      if let newer { conflict(newer) }
      InlineError(message: error).padding(.horizontal, 20)
      Divider()
      HStack(spacing: 0) {
        if mode != .preview { editor.frame(maxWidth: .infinity) }
        if mode == .split { Divider() }
        if mode != .write {
          Scroller {
            VStack(alignment: .leading, spacing: 12) {
              Text(draft.title).font(.system(size: 28, weight: .bold))
              Reading(text: draft.source == nil ? draft.body : draft.source!, model: model).font(.system(size: 16))
            }.padding(24).frame(maxWidth: 820, alignment: .leading).frame(maxWidth: .infinity)
          }.frame(maxWidth: .infinity)
        }
      }
    }
    .alert("Discard your changes to “\(detail.page.title)”?", isPresented: $discarding) {
      Button("Keep Editing", role: .cancel) {}
      Button("Discard", role: .destructive, action: cancel)
    } message: {
      Text("Your unsaved edits will be lost.")
    }
    .sheet(isPresented: $showingTheirs) {
      if let newer {
        VStack(alignment: .leading, spacing: 12) {
          Text("Current version by \(newer.page.updatedBy.name)").font(.headline)
          Scroller { Reading(text: newer.body, model: model).padding(.trailing, 8) }
          HStack {
            Spacer()
            Button("Done") { showingTheirs = false }.keyboardShortcut(.defaultAction)
          }
        }.padding(20).frame(minWidth: 560, minHeight: 420)
      }
    }
  }

  @ViewBuilder private var editor: some View {
    if draft.source != nil {
      TextEditor(text: Binding(get: { draft.source ?? "" }, set: { draft.source = $0 }))
        .font(.system(size: 14, design: .monospaced)).scrollContentBackground(.hidden).padding(12)
        .background(Ink.card).accessibilityLabel("Markdown source")
    } else {
      VStack(alignment: .leading, spacing: 10) {
        TextField("Title", text: $draft.title).textFieldStyle(.plain).font(.system(size: 24, weight: .bold))
        TextField("Description (optional)", text: $draft.description, axis: .vertical)
          .textFieldStyle(.plain).foregroundStyle(Ink.support).lineLimit(1...3)
        HStack(spacing: 6) {
          ForEach(draft.tags, id: \.self) { tag in
            Button {
              draft.tags.removeAll { $0 == tag }
            } label: {
              HStack(spacing: 4) { Text(tag); Image(systemName: "xmark") }
                .font(.caption.weight(.medium)).padding(.horizontal, 8).padding(.vertical, 3)
                .background(Ink.selected, in: Capsule())
            }.buttonStyle(.plain).accessibilityLabel("Remove tag \(tag)")
          }
          TextField("Add tag", text: $tagEntry).textFieldStyle(.plain).frame(minWidth: 80, maxWidth: 160)
            .onSubmit(addTag)
        }
        Divider()
        TextEditor(text: $draft.body)
          .font(.system(size: 15, design: .monospaced)).scrollContentBackground(.hidden)
          .accessibilityLabel("Page body in Markdown")
      }
      .padding(16).background(Ink.card)
    }
  }

  private func conflict(_ newer: KnowledgeDetail) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      Label(
        "\(newer.page.updatedBy.name) changed this page \(Format.relative(newer.page.updatedAt)) while you were editing.",
        systemImage: "exclamationmark.triangle"
      ).foregroundStyle(Ink.attention)
      Text("Your edit is kept. Compare, then save yours over theirs or discard yours.").foregroundStyle(Ink.support)
      HStack {
        Button("View Their Version") { showingTheirs = true }
        Button("Save Mine Over Theirs") {
          draft.base = newer.page.revision
          self.newer = nil
          Task { await save() }
        }
        Button("Discard Mine", role: .destructive) { saved(newer) }
      }
    }
    .padding(12).frame(maxWidth: .infinity, alignment: .leading)
    .background(Ink.attention.opacity(0.1)).padding(.horizontal, 20).padding(.bottom, 8)
  }

  private func addTag() {
    do {
      draft.tags = try KnowledgeTags.adding(tagEntry, to: draft.tags)
      tagEntry = ""
      error = nil
    } catch { self.error = error.localizedDescription }
  }

  private func toggleSource() {
    error = nil
    if let source = draft.source {
      do {
        try draft.applySource(source)
      } catch {
        self.error = error.localizedDescription
      }
    } else {
      draft.source = draft.serialized
    }
  }

  private func save() async {
    busy = true
    error = nil
    defer { busy = false }
    let sent = draft
    var body: Value = ["baseRevision": .number(draft.base)]
    if let source = draft.source {
      body["sourceMarkdown"] = .string(source)
    } else {
      body["title"] = .string(draft.title.trimmingCharacters(in: .whitespacesAndNewlines))
      body["description"] = .string(draft.description)
      body["body"] = .string(draft.body)
      body["metadata"] = ["tags": .array(draft.tags.map { .string($0) })]
    }
    do {
      let result = try await model.api.call("knowledge/pages/\(detail.page.id.segment)", method: "PUT", body: body)
      let next = try result.decoded(KnowledgeDetail.self)
      if let rest = draft.remaining(after: sent, saved: next) {
        draft = rest
        savedPart(next)
      } else {
        saved(next)
      }
    } catch {
      // A save against an older revision is a conflict: show who changed it and keep the edit.
      if let current = try? await model.api.call("knowledge/pages/\(detail.page.id.segment)"),
        let fresh = try? current.decoded(KnowledgeDetail.self), fresh.page.revision > draft.base
      {
        newer = fresh
      } else {
        self.error = error.localizedDescription
      }
    }
  }
}

// MARK: - History

private struct KnowledgeHistorySheet: View {
  let detail: KnowledgeDetail
  let model: Workspace
  let restored: (KnowledgeDetail) -> Void
  @State private var selected: Double?
  @State private var body_: String?
  @State private var error: String?
  @State private var busy = false
  @State private var confirming = false
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    VStack(spacing: 0) {
      HStack {
        Text("History of “\(detail.page.title)”").font(.headline).lineLimit(1)
        Spacer()
        Button("Done") { dismiss() }.keyboardShortcut(.cancelAction)
      }.padding(16)
      Divider()
      HStack(spacing: 0) {
        List(selection: $selected) {
          ForEach(detail.revisions.sorted { $0.revision > $1.revision }) { revision in
            VStack(alignment: .leading, spacing: 2) {
              HStack {
                Text(revision.actor.name).font(.body.weight(.medium))
                if revision.revision == detail.page.revision { Badge(text: "Current") }
              }
              Text(Format.dateTime(revision.updatedAt)).font(.caption).foregroundStyle(Ink.support)
              if let note = revision.note, !note.isEmpty {
                Text(note).font(.caption).foregroundStyle(Ink.support).lineLimit(2)
              }
              if let title = revision.sessionTitle, !title.isEmpty {
                Text("From “\(title)”").font(.caption).foregroundStyle(Ink.support).lineLimit(1)
              }
            }.tag(revision.revision)
          }
        }
        .frame(width: 250)
        Divider()
        VStack(alignment: .leading, spacing: 10) {
          if let selected, let text = body_ {
            HStack {
              Text("Revision \(Int(selected))").font(.headline)
              Spacer()
              if selected != detail.page.revision {
                Button("Restore This Version…") { confirming = true }.disabled(busy)
              }
            }
            InlineError(message: error)
            Scroller { Reading(text: text, model: model).textSelection(.enabled).padding(.trailing, 8) }
          } else if selected != nil {
            if let error { FailureState(message: error) } else { ProgressView().frame(maxWidth: .infinity) }
          } else {
            EmptyState(title: "Choose a version", systemImage: "clock.arrow.circlepath",
                       message: "Pick a version on the left to read it or restore it.")
          }
        }.padding(16).frame(minWidth: 360, maxWidth: .infinity, maxHeight: .infinity)
      }
    }
    .frame(minWidth: 720, minHeight: 480)
    .task(id: selected) {
      guard let selected else { return }
      body_ = nil
      error = nil
      do {
        let result = try await model.api.call(
          "knowledge/pages/\(detail.page.id.segment)/revisions/\(Int(selected))")
        body_ = result["body"].text
      } catch { if !Task.isCancelled { self.error = error.localizedDescription } }
    }
    .alert("Restore revision \(Int(selected ?? 0))?", isPresented: $confirming) {
      Button("Cancel", role: .cancel) {}
      Button("Restore") { Task { await restore() } }
    } message: {
      Text("The page will show this version again. The current text stays in History.")
    }
  }

  private func restore() async {
    guard let selected else { return }
    busy = true
    defer { busy = false }
    do {
      let result = try await model.api.call(
        "knowledge/pages/\(detail.page.id.segment)/restore-revision", method: "POST",
        body: ["revision": .number(selected), "baseRevision": .number(detail.page.revision)])
      restored(try result.decoded(KnowledgeDetail.self))
      dismiss()
    } catch { self.error = error.localizedDescription }
  }
}

// MARK: - Move

struct KnowledgeMoveSheet: View {
  let pageID: String
  let title: String
  let parentID: String?
  let tree: KnowledgeTree
  let model: Workspace
  let moved: (String?) -> Void
  @State private var target = ""
  @State private var busy = false
  @State private var error: String?
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    let blocked = tree.descendants(of: pageID).union([pageID])
    VStack(alignment: .leading, spacing: 14) {
      Text("Move “\(title)”").font(.headline).lineLimit(1)
      Picker("Put it inside", selection: $target) {
        Text("Top level").tag("")
        ForEach(tree.flattened(excluding: blocked), id: \.node.id) { entry in
          Text(String(repeating: "   ", count: entry.depth) + entry.node.title).tag(entry.node.id)
        }
      }
      InlineError(message: error)
      HStack {
        Spacer()
        Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction)
        Button(busy ? "Moving…" : "Move") { Task { await move() } }
          .keyboardShortcut(.defaultAction).disabled(busy || target == (parentID ?? ""))
      }
    }
    .padding(20).frame(width: 420)
    .onAppear { target = parentID ?? "" }
  }

  private func move() async {
    busy = true
    defer { busy = false }
    do {
      try await model.api.call(
        "knowledge/pages/\(pageID.segment)", method: "PATCH",
        body: ["parentId": target.isEmpty ? .null : .string(target)])
      moved(target.isEmpty ? nil : target)
      dismiss()
    } catch { self.error = error.localizedDescription }
  }
}

// MARK: - Quick view

struct KnowledgeQuickTarget: Identifiable {
  let id: String
  let anchor: String?
}

/// A page in a sheet, for a look without leaving where you are.
struct KnowledgeQuickView: View {
  let id: String
  let model: Workspace
  var anchor: String? = nil
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    VStack(spacing: 0) {
      Loaded(id: id) {
        try await model.api.call("knowledge/pages/\(id.segment)")
      } content: { value, _ in
        Scroller {
          VStack(alignment: .leading, spacing: 12) {
            Text(value["page"]["title"].text).font(.system(size: 24, weight: .bold))
            if !value["page"]["description"].text.isEmpty {
              Text(value["page"]["description"].text).foregroundStyle(Ink.support)
            }
            Divider()
            if value["body"].text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
              Text("This page is empty.").foregroundStyle(Ink.support)
            } else {
              Reading(text: value["body"].text, model: model, anchor: anchor).textSelection(.enabled)
            }
          }.padding(24).frame(maxWidth: 780, alignment: .leading).frame(maxWidth: .infinity)
        }
      }
      Divider()
      HStack {
        Spacer()
        Button("Open in Knowledge", systemImage: "arrow.up.forward.square") {
          KnowledgeRoute.shared.open(id, anchor: anchor, in: model)
          dismiss()
        }
        .help("Show this page in Knowledge, where you can edit it")
        Button("Done") { dismiss() }.keyboardShortcut(.defaultAction)
      }.padding(12)
    }
    .previewSheet()
  }
}
