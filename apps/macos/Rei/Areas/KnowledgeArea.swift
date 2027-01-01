import SwiftUI

enum KnowledgePlace: Hashable {
  case overview, trash
  case page(String)
}

/// Knowledge: the page tree beside the overview, a page, search results or Trash.
struct KnowledgeArea: View {
  let model: Workspace

  @State private var nodes: [KnowledgeNode]?
  @State private var treeError: String?
  @State private var place: KnowledgePlace = .overview
  @State private var query = ""
  @State private var filterTags: [String] = []
  @State private var allTags: [String] = []
  @State private var hits: [KnowledgeHit]?
  @State private var searchError: String?
  @State private var creating: KnowledgeNewRequest?
  @State private var editNext: String?
  @State private var anchor: String?
  @State private var revision = 0
  @State private var expanded = Set<String>()
  @State private var moving: KnowledgeNode?
  @State private var trashing: KnowledgeNode?
  @State private var quick: KnowledgeQuickTarget?
  @State private var error: String?
  @Environment(\.openWindow) private var openWindow

  private var tree: KnowledgeTree { KnowledgeTree(nodes ?? []) }
  private var searching: Bool { !query.trimmingCharacters(in: .whitespaces).isEmpty || !filterTags.isEmpty }
  private var currentPage: String? {
    if case .page(let id) = place { return id }
    return nil
  }
  private var placeSubtitle: String {
    switch place {
    case .overview: ""
    case .trash: "Trash"
    case .page(let id): tree.byID[id]?.title ?? ""
    }
  }

  var body: some View {
    GeometryReader { geometry in
      let roomForTree = geometry.size.width >= 700
      let wide = geometry.size.width >= 1000
      VStack(spacing: 0) {
        if !filterTags.isEmpty {
          tagChips
          Divider()
        }
        HStack(spacing: 0) {
          if roomForTree {
            treePane.frame(width: 250)
            Divider()
          }
          main(wide: wide, treeShown: roomForTree).frame(maxWidth: .infinity, maxHeight: .infinity)
        }
      }
      .navigationTitle("Knowledge")
      .navigationSubtitle(placeSubtitle)
      .searchable(text: $query, placement: .toolbar, prompt: "Search pages")
      .onSubmit(of: .search) {
        if let first = hits?.first { open(first.pageId, anchor: nil) }
      }
      .toolbar {
        if !roomForTree && place != .overview {
          ToolbarItem(placement: .navigation) {
            Button {
              query = ""
              filterTags = []
              place = .overview
            } label: {
              Label("Overview", systemImage: "chevron.left")
            }
            .help("Knowledge overview")
          }
        }
        ToolbarItem(placement: .automatic) {
          Menu {
            if allTags.isEmpty { Text("No tags yet") }
            ForEach(allTags, id: \.self) { tag in
              Toggle(tag, isOn: Binding(
                get: { filterTags.contains { KnowledgeTags.key($0) == KnowledgeTags.key(tag) } },
                set: { on in
                  filterTags.removeAll { KnowledgeTags.key($0) == KnowledgeTags.key(tag) }
                  if on { filterTags.append(tag) }
                }))
            }
            if !filterTags.isEmpty {
              Divider()
              Button("Clear Tags") { filterTags = [] }
            }
          } label: {
            Label("Tags", systemImage: filterTags.isEmpty ? "tag" : "tag.fill")
          }
          .help("Filter pages by tag")
        }
        ToolbarItem(placement: .automatic) {
          Button("MCP access", systemImage: "point.3.connected.trianglepath.dotted") {
            AppModel.shared.showSettings(.mcp, open: openWindow)
          }
          .help("MCP access")
        }
        ToolbarItem(placement: .primaryAction) {
          Button("New Page", systemImage: "plus") {
            creating = KnowledgeNewRequest(parent: currentPage.flatMap { tree.byID[$0] })
          }
          .keyboardShortcut("n", modifiers: [.command, .shift])
          .help("New page (⇧⌘N)")
        }
      }
    }
    .background(Ink.canvas)
    .task(id: revision) { await loadTree() }
    .onChange(of: model.knowledgeChanges.total) { revision += 1 }
    .task { await openRoute() }
    .onChange(of: KnowledgeRoute.shared.pageID) { Task { await openRoute() } }
    .task(id: SearchKey(query: query, tags: filterTags)) { await search() }
    .task {
      if let result = try? await model.api.call("knowledge/tags") { allTags = result["tags"].list.map(\.text) }
    }
    .onChange(of: place) { expandAncestors() }
    .onChange(of: nodes) { expandAncestors() }
    .sheet(item: $creating) { request in
      KnowledgeNewPageSheet(request: request, model: model) { id in
        editNext = id
        revision += 1
        place = .page(id)
      }
    }
    .sheet(item: $moving) { node in
      KnowledgeMoveSheet(pageID: node.id, title: node.title, parentID: node.parentId, tree: tree, model: model) { _ in
        revision += 1
      }
    }
    .sheet(item: $quick) { target in
      KnowledgeQuickView(id: target.id, model: model, anchor: target.anchor)
    }
    .confirmDestructive(
      $trashing, title: { "Move “\($0.title)” to Trash?" },
      message: { node in
        let below = tree.descendants(of: node.id).count
        return (below > 0 ? "Its \(below) subpage\(below == 1 ? "" : "s") go\(below == 1 ? "es" : "") with it. " : "")
          + "You can restore it from Trash for 30 days."
      }, action: "Move to Trash"
    ) { node in
      Task {
        do {
          try await model.api.call("knowledge/pages/\(node.id.segment)/trash", method: "POST")
          if currentPage == node.id || tree.descendants(of: node.id).contains(currentPage ?? "") {
            place = node.parentId.map { .page($0) } ?? .overview
          }
          revision += 1
        } catch { self.error = error.localizedDescription }
      }
    }
  }

  // MARK: Filters

  private var tagChips: some View {
    HStack(spacing: 6) {
      Text("Tagged").font(.caption).foregroundStyle(Ink.support)
      ForEach(filterTags, id: \.self) { tag in
        Button {
          filterTags.removeAll { $0 == tag }
        } label: {
          HStack(spacing: 4) {
            Text(tag)
            Image(systemName: "xmark")
          }
          .font(.caption.weight(.medium)).padding(.horizontal, 8).padding(.vertical, 3)
          .background(Ink.selected, in: Capsule())
        }.buttonStyle(.plain).accessibilityLabel("Remove tag filter \(tag)")
      }
      Spacer()
    }
    .padding(.horizontal, 20).padding(.vertical, 8)
  }

  // MARK: Tree

  private var treePane: some View {
    List(selection: Binding(get: { searching ? nil : Optional(place) }, set: { next in
      if let next {
        query = ""
        filterTags = []
        place = next
      }
    })) {
      Label("Overview", systemImage: "square.grid.2x2").tag(KnowledgePlace.overview)
      let recent = (nodes ?? []).sorted { $0.updatedAt > $1.updatedAt }.prefix(5)
      if !recent.isEmpty {
        Section("Recent") {
          ForEach(Array(recent)) { node in
            HStack {
              Text(node.title).lineLimit(1)
              Spacer(minLength: 4)
              Text(Format.relative(node.updatedAt)).font(.caption).foregroundStyle(Ink.support).lineLimit(1)
            }
            .tag(KnowledgePlace.page(node.id))
          }
        }
      }
      Section {
        if nodes == nil && treeError == nil {
          Text("Loading pages…").foregroundStyle(Ink.support)
        } else if let treeError {
          Text(treeError).foregroundStyle(Ink.error)
          Button("Try Again") { revision += 1 }
        } else {
          KnowledgeTreeRows(
            parent: "", tree: tree, expanded: $expanded,
            menu: { node in AnyView(nodeMenu(node)) })
        }
      } header: {
        HStack {
          Text("Pages")
          Spacer()
          Button("New Top-Level Page", systemImage: "plus") { creating = KnowledgeNewRequest(parent: nil) }
            .labelStyle(.iconOnly).buttonStyle(.borderless).help("New top-level page")
        }
      }
      Label("Trash", systemImage: "trash").tag(KnowledgePlace.trash)
    }
    .listStyle(.sidebar)
    .accessibilityLabel("Pages")
  }

  @ViewBuilder private func nodeMenu(_ node: KnowledgeNode) -> some View {
    Button("Open") { open(node.id, anchor: nil) }
    Button("Quick Look") { quick = KnowledgeQuickTarget(id: node.id, anchor: nil) }
    Button("Add Subpage…") { creating = KnowledgeNewRequest(parent: node) }
    if !node.inbox {
      Button("Move To…") { moving = node }
      Divider()
      Button("Move to Trash…") { trashing = node }
    }
  }

  // MARK: Main

  @ViewBuilder private func main(wide: Bool, treeShown: Bool) -> some View {
    VStack(spacing: 0) {
      InlineError(message: error).padding(.horizontal, 20).padding(.top, error == nil ? 0 : 10)
      if searching {
        searchResults
      } else {
        switch place {
        case .overview:
          KnowledgeOverviewView(model: model, tree: tree, treeShown: treeShown, revision: revision) { id in
            open(id, anchor: nil)
          } newPage: {
            creating = KnowledgeNewRequest(parent: nil)
          } openTrash: {
            place = .trash
          }
        case .trash:
          KnowledgeTrashView(model: model, revision: revision) { id in
            revision += 1
            if let id { place = .page(id) }
          }
        case .page(let id):
          KnowledgePageView(
            id: id, model: model, tree: tree, wide: wide, anchor: anchor,
            startEditing: editNext == id,
            open: { open($0, anchor: $1) },
            filterTag: { tag in filterTags = [tag] },
            newChild: { parent in creating = KnowledgeNewRequest(parent: parent) },
            treeChanged: { revision += 1 },
            left: { next in
              revision += 1
              place = next.map { .page($0) } ?? .overview
            }
          )
          .id(id)
          .onAppear { if editNext == id { editNext = nil } }
        }
      }
    }
  }

  @ViewBuilder private var searchResults: some View {
    if let searchError {
      FailureState(message: searchError)
    } else if let hits {
      if hits.isEmpty {
        EmptyState(title: "No pages match", systemImage: "magnifyingglass",
                   message: filterTags.isEmpty ? "Try other words." : "Try other words or fewer tags.")
      } else {
        List {
          ForEach(hits) { hit in
            Button { open(hit.pageId, anchor: hit.section.isEmpty ? nil : hit.section) } label: {
              VStack(alignment: .leading, spacing: 3) {
                HStack(alignment: .firstTextBaseline) {
                  Text(hit.title).font(.body.weight(.medium)).lineLimit(1)
                  if hit.matched.contains("meaning") && !hit.matched.contains("keyword") {
                    Text("similar meaning").font(.caption).foregroundStyle(Ink.support)
                  }
                  Spacer()
                  Text(Format.relative(hit.updatedAt)).font(.caption).foregroundStyle(Ink.support)
                }
                Text(hit.path + (hit.section.isEmpty ? "" : " › " + hit.section))
                  .font(.caption).foregroundStyle(Ink.support).lineLimit(1)
                if !hit.snippet.isEmpty {
                  Text(hit.snippet).font(.callout).foregroundStyle(Ink.support).lineLimit(2)
                }
              }
              .padding(.vertical, 4).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .contextMenu {
              Button("Open") { open(hit.pageId, anchor: nil) }
              Button("Quick Look") { quick = KnowledgeQuickTarget(id: hit.pageId, anchor: nil) }
            }
          }
        }
        .listStyle(.inset).scrollContentBackground(.hidden)
      }
    } else {
      ProgressView("Searching…").frame(maxWidth: .infinity, maxHeight: .infinity)
    }
  }

  // MARK: Loading

  private func open(_ id: String, anchor: String?) {
    query = ""
    filterTags = []
    self.anchor = anchor
    place = .page(id)
  }

  private func expandAncestors() {
    guard let id = currentPage else { return }
    let chain = tree.ancestors(of: id)
    if !chain.allSatisfy(expanded.contains) { expanded.formUnion(chain) }
  }

  private func loadTree() async {
    do {
      let result = try await model.api.call("knowledge/tree")
      nodes = try result["pages"].decoded([KnowledgeNode].self)
      treeError = nil
    } catch {
      if !Task.isCancelled { treeError = error.localizedDescription }
    }
  }

  private func search() async {
    guard searching else {
      hits = nil
      return
    }
    hits = nil
    searchError = nil
    do {
      try await Task.sleep(for: .milliseconds(220))
      var items = ["q": query.trimmingCharacters(in: .whitespaces)]
      if !filterTags.isEmpty {
        let data = try JSONEncoder().encode(filterTags)
        items["tags"] = String(decoding: data, as: UTF8.self)
      }
      let result = try await model.api.call("knowledge/search", query: items)
      try Task.checkCancellation()
      hits = try result["hits"].decoded([KnowledgeHit].self)
    } catch {
      if !Task.isCancelled { searchError = error.localizedDescription }
    }
  }

  private func openRoute() async {
    let route = KnowledgeRoute.shared
    guard let id = route.pageID else { return }
    route.pageID = nil
    open(id, anchor: route.anchor)
    route.anchor = nil
  }

  private struct SearchKey: Equatable {
    let query: String
    let tags: [String]
  }
}

// MARK: - Tree

/// Every live page, indexed by id and by parent. The Inbox stays first at the top level.
struct KnowledgeTree {
  let nodes: [KnowledgeNode]
  let byID: [String: KnowledgeNode]
  let children: [String: [KnowledgeNode]]

  init(_ nodes: [KnowledgeNode]) {
    self.nodes = nodes
    let byID = Dictionary(nodes.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
    var children: [String: [KnowledgeNode]] = [:]
    for node in nodes {
      let parent = node.parentId.flatMap { byID[$0] == nil ? nil : $0 } ?? ""
      children[parent, default: []].append(node)
    }
    let top = children[""] ?? []
    children[""] = top.filter(\.inbox) + top.filter { !$0.inbox }
    self.byID = byID
    self.children = children
  }

  func ancestors(of id: String) -> [String] {
    var out: [String] = []
    var seen: Set<String> = [id]
    var at = byID[id]?.parentId
    while let current = at, !seen.contains(current), let node = byID[current] {
      seen.insert(current)
      out.insert(current, at: 0)
      at = node.parentId
    }
    return out
  }

  func descendants(of id: String) -> Set<String> {
    var out = Set<String>()
    var stack = children[id] ?? []
    while let next = stack.popLast() {
      guard out.insert(next.id).inserted else { continue }
      stack += children[next.id] ?? []
    }
    return out
  }

  /// Pages in tree order with their depth, for pickers.
  func flattened(excluding blocked: Set<String> = []) -> [(node: KnowledgeNode, depth: Int)] {
    var out: [(KnowledgeNode, Int)] = []
    var seen = Set<String>()
    func walk(_ parent: String, _ depth: Int) {
      for node in children[parent] ?? [] where !blocked.contains(node.id) && seen.insert(node.id).inserted {
        out.append((node, depth))
        walk(node.id, depth + 1)
      }
    }
    walk("", 0)
    return out
  }
}

private struct KnowledgeTreeRows: View {
  let parent: String
  let tree: KnowledgeTree
  @Binding var expanded: Set<String>
  let menu: (KnowledgeNode) -> AnyView

  var body: some View {
    ForEach(tree.children[parent] ?? []) { node in
      if (tree.children[node.id] ?? []).isEmpty {
        row(node)
      } else {
        DisclosureGroup(isExpanded: Binding(
          get: { expanded.contains(node.id) },
          set: { if $0 { expanded.insert(node.id) } else { expanded.remove(node.id) } })
        ) {
          AnyView(KnowledgeTreeRows(parent: node.id, tree: tree, expanded: $expanded, menu: menu))
        } label: {
          row(node)
        }
      }
    }
  }

  private func row(_ node: KnowledgeNode) -> some View {
    HStack(spacing: 4) {
      Image(systemName: node.inbox ? "tray" : "doc.text").foregroundStyle(Ink.support).accessibilityHidden(true)
      Text(node.title).lineLimit(1)
      Spacer(minLength: 2)
      if node.pinned { Image(systemName: "pin.fill").font(.caption2).foregroundStyle(Ink.support).accessibilityLabel("Pinned") }
      if node.locked { Image(systemName: "lock.fill").font(.caption2).foregroundStyle(Ink.support).accessibilityLabel("Locked") }
    }
    .tag(KnowledgePlace.page(node.id))
    .contextMenu { menu(node) }
  }
}

// MARK: - Overview

private struct KnowledgeOverviewView: View {
  let model: Workspace
  let tree: KnowledgeTree
  let treeShown: Bool
  let revision: Int
  let open: (String) -> Void
  let newPage: () -> Void
  let openTrash: () -> Void

  var body: some View {
    Loaded(id: 0, refresh: revision) {
      try await model.api.call("knowledge/overview")
    } content: { value, reload in
      if let data = try? value.decoded(KnowledgeOverview.self) {
        content(data)
      } else {
        FailureState(message: "Rei sent an overview this version of Rei for Mac can’t read.", retry: reload)
      }
    }
  }

  private func content(_ data: KnowledgeOverview) -> some View {
    let weekTotal = data.week.reduce(0) { $0 + Int($1.created + $1.edited) }
    return Scroller {
      VStack(alignment: .leading, spacing: 18) {
        ViewThatFits(in: .horizontal) {
          HStack(alignment: .firstTextBaseline, spacing: 22) { stats(data, weekTotal); Spacer(); meaning(data) }
          VStack(alignment: .leading, spacing: 6) { HStack(spacing: 22) { stats(data, weekTotal) }; meaning(data) }
        }
        if data.pageCount <= 1 {
          VStack(spacing: 10) {
            EmptyState(title: "Nothing here yet", systemImage: "book",
                       message: "Agents write pages here when they learn something worth keeping: plans, how-tos, decisions. You can write pages too.")
            Button("New Page", systemImage: "plus", action: newPage).buttonStyle(.borderedProminent)
          }
          .padding(.vertical, 8).frame(maxWidth: .infinity).card()
        }
        LazyVGrid(columns: [GridItem(.adaptive(minimum: 300), spacing: 14, alignment: .top)], spacing: 14) {
          if !data.pinned.isEmpty { card("Pinned") { pageList(data.pinned, showPath: true) } }
          card("Recently updated") {
            if data.recent.isEmpty { Text("No pages yet.").foregroundStyle(Ink.support) }
            pageList(data.recent, showPath: true)
          }
          card("This week") {
            if data.week.isEmpty {
              Text("No pages were written this week.").foregroundStyle(Ink.support)
            } else {
              Grid(alignment: .leading, horizontalSpacing: 14, verticalSpacing: 6) {
                GridRow {
                  Text("Who")
                  Text("Created").gridColumnAlignment(.trailing)
                  Text("Edited").gridColumnAlignment(.trailing)
                }.font(.caption).foregroundStyle(Ink.support)
                ForEach(data.week, id: \.self) { row in
                  Divider()
                  GridRow {
                    Text(row.actor.name).lineLimit(1)
                    Text("\(Int(row.created))").monospacedDigit()
                    Text("\(Int(row.edited))").monospacedDigit()
                  }
                }
              }
            }
          }
          if !treeShown {
            card("All pages") {
              pageList(tree.children[""] ?? [], showPath: false)
              Button("Trash", systemImage: "trash", action: openTrash).buttonStyle(.link)
            }
          }
        }
      }
      .padding(24).frame(maxWidth: 1000, alignment: .leading).frame(maxWidth: .infinity)
    }
  }

  @ViewBuilder private func stats(_ data: KnowledgeOverview, _ weekTotal: Int) -> some View {
    HStack(alignment: .firstTextBaseline, spacing: 4) {
      Text("\(Int(data.pageCount))").font(.title.bold()).monospacedDigit()
      Text(data.pageCount == 1 ? "page" : "pages").foregroundStyle(Ink.support)
    }
    HStack(alignment: .firstTextBaseline, spacing: 4) {
      Text("\(weekTotal)").font(.title.bold()).monospacedDigit()
      Text(weekTotal == 1 ? "change this week" : "changes this week").foregroundStyle(Ink.support)
    }
  }

  private func meaning(_ data: KnowledgeOverview) -> some View {
    HStack(spacing: 4) {
      Text(data.meaning.text)
      if let error = data.meaning.lastError {
        Image(systemName: "exclamationmark.circle").foregroundStyle(Ink.attention).help(error)
          .accessibilityLabel("Indexing error: \(error)")
      }
    }.font(.caption).foregroundStyle(Ink.support)
  }

  private func card<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      Text(title).font(.headline)
      content()
    }.frame(maxWidth: .infinity, alignment: .leading).card(padding: 14)
  }

  private func pageLine(_ page: KnowledgeNode, showPath: Bool) -> String {
    var parts: [String] = []
    if showPath, let path = page.path, !path.isEmpty { parts.append(path) }
    parts.append(page.updatedBy.name)
    parts.append(Format.relative(page.updatedAt))
    if page.children > 0 { parts.append("\(page.children) subpage\(page.children == 1 ? "" : "s")") }
    return parts.joined(separator: " · ")
  }

  private func pageList(_ pages: [KnowledgeNode], showPath: Bool) -> some View {
    VStack(alignment: .leading, spacing: 2) {
      ForEach(pages) { page in
        Button { open(page.id) } label: {
          HStack(spacing: 8) {
            Image(systemName: page.inbox ? "tray" : "doc.text").foregroundStyle(Ink.support)
            VStack(alignment: .leading, spacing: 1) {
              Text(page.title).font(.body.weight(.medium)).lineLimit(1)
              Text(pageLine(page, showPath: showPath)).font(.caption).foregroundStyle(Ink.support).lineLimit(1)
            }
            Spacer(minLength: 4)
            if page.pinned { Image(systemName: "pin.fill").font(.caption).foregroundStyle(Ink.support) }
            if page.locked { Image(systemName: "lock.fill").font(.caption).foregroundStyle(Ink.support) }
          }
          .padding(.vertical, 4).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
      }
    }
  }
}

// MARK: - Trash

private struct KnowledgeTrashView: View {
  let model: Workspace
  let revision: Int
  /// A change happened; the id is a restored page to open.
  let changed: (String?) -> Void
  @State private var pages: [KnowledgeNode]?
  @State private var error: String?
  @State private var busy = false
  @State private var purging: KnowledgeNode?
  @State private var local = 0

  var body: some View {
    Scroller {
      VStack(alignment: .leading, spacing: 12) {
        Text("Trash").font(.title2.bold())
        Text("Pages stay here for 30 days, then are deleted. A page moved to Trash takes its subpages with it.")
          .foregroundStyle(Ink.support)
        InlineError(message: error)
        if let pages {
          if pages.isEmpty {
            EmptyState(title: "Trash is empty", systemImage: "trash")
          }
          ForEach(pages) { page in
            ObjectRow(
              systemImage: "doc.text", title: page.title,
              subtitle: "Moved to Trash \(Format.relative(page.trashedAt ?? 0))"
                + (page.children > 0 ? " · with \(page.children) subpage\(page.children == 1 ? "" : "s")" : "")
            ) {
              Button("Restore") { Task { await restore(page) } }.disabled(busy)
              Button("Delete Permanently…", role: .destructive) { purging = page }.disabled(busy)
            }
          }
        } else {
          ProgressView().frame(maxWidth: .infinity)
        }
      }
      .padding(24).frame(maxWidth: 760, alignment: .leading).frame(maxWidth: .infinity)
    }
    .task(id: "\(revision)#\(local)") {
      do {
        pages = try await model.api.call("knowledge/trash")["pages"].decoded([KnowledgeNode].self)
        error = nil
      } catch { if !Task.isCancelled { self.error = error.localizedDescription } }
    }
    .confirmDestructive(
      $purging, title: { "Delete “\($0.title)” permanently?" },
      message: { page in
        "The page\(page.children > 0 ? ", its subpages," : "") and all its history will be deleted. This can’t be undone."
      }, action: "Delete Permanently"
    ) { page in
      Task {
        busy = true
        defer { busy = false }
        do {
          try await model.api.call("knowledge/pages/\(page.id.segment)", method: "DELETE", body: ["confirm": .bool(true)])
          local += 1
          changed(nil)
        } catch { self.error = error.localizedDescription }
      }
    }
  }

  private func restore(_ page: KnowledgeNode) async {
    busy = true
    defer { busy = false }
    do {
      let result = try await model.api.call("knowledge/pages/\(page.id.segment)/restore", method: "POST")
      local += 1
      changed(result["page"]["id"].text.isEmpty ? page.id : result["page"]["id"].text)
    } catch { self.error = error.localizedDescription }
  }
}

// MARK: - New page

struct KnowledgeNewRequest: Identifiable {
  let parent: KnowledgeNode?
  let id = UUID()
}

struct KnowledgeNewPageSheet: View {
  let request: KnowledgeNewRequest
  let model: Workspace
  let created: (String) -> Void
  @State private var title = ""
  @State private var inside = true
  @State private var busy = false
  @State private var error: String?
  @FocusState private var focused: Bool
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      Text("New Page").font(.headline)
      TextField("Title", text: $title).textFieldStyle(.roundedBorder).focused($focused).onSubmit(create)
        .onChange(of: title) { if title.count > 200 { title = String(title.prefix(200)) } }
      if let parent = request.parent {
        Toggle(isOn: $inside) {
          Text("Inside “\(parent.title)”").lineLimit(1)
        }
      }
      InlineError(message: error)
      HStack {
        Spacer()
        Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction)
        Button(busy ? "Creating…" : "Create", action: create).keyboardShortcut(.defaultAction)
          .disabled(busy || title.trimmingCharacters(in: .whitespaces).isEmpty)
      }
    }
    .padding(20).frame(width: 400)
    .onAppear { focused = true }
  }

  private func create() {
    let value = title.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !value.isEmpty, !busy else { return }
    busy = true
    error = nil
    Task {
      do {
        let parent: Value = inside ? request.parent.map { .string($0.id) } ?? .null : .null
        let result = try await model.api.call(
          "knowledge/pages", method: "POST", body: ["parentId": parent, "title": .string(value)])
        let id = result["page"]["id"].text
        dismiss()
        if !id.isEmpty { created(id) }
      } catch {
        self.error = error.localizedDescription
        busy = false
      }
    }
  }
}
