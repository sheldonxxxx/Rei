import SwiftUI

/// Creates or edits a Knowledge MCP token: its name, what it may do, and which folders it may reach.
struct MCPTokenEditor: View {
  let model: Workspace
  let initial: Value?
  /// The server's reply ({ token, secret? }) and whether the token is new.
  let done: (Value, Bool) -> Void
  let cancel: () -> Void

  @State private var name = ""
  @State private var read = true
  @State private var write = false
  @State private var delete = false
  @State private var allowed = Set<String>()
  @State private var pages: [MCPTokenPage]?
  @State private var query = ""
  @State private var error: String?
  @State private var busy = false

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      Text(initial == nil ? "New MCP Token" : "Edit “\(initial?["name"].text ?? "")”").font(.title2.bold())
      TextField("Name, such as the app that will use it", text: $name).textFieldStyle(.roundedBorder)
      VStack(alignment: .leading, spacing: 6) {
        Text("It may").font(.headline)
        Toggle("Read pages", isOn: $read)
        Toggle("Write pages (create and edit)", isOn: $write)
        Toggle("Delete pages (move to Trash)", isOn: $delete)
      }
      VStack(alignment: .leading, spacing: 6) {
        HStack {
          Text("Allowed folders").font(.headline)
          Spacer()
          Text(allowed.isEmpty ? "None: no access" : "\(allowed.count) chosen").font(.caption)
            .foregroundStyle(allowed.isEmpty ? Ink.attention : Ink.support)
        }
        Text("The token reaches each chosen page and everything below it.").font(.callout).foregroundStyle(Ink.support)
        SearchField(prompt: "Find a page", text: $query)
        Group {
          if let pages {
            let shown = pages.filter { query.isEmpty || $0.title.localizedCaseInsensitiveContains(query) }
            if shown.isEmpty {
              Text(pages.isEmpty ? "Knowledge has no pages yet." : "No page matches.").foregroundStyle(Ink.support)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
              List(shown) { page in
                Toggle(isOn: Binding(
                  get: { allowed.contains(page.id) },
                  set: { if $0 { allowed.insert(page.id) } else { allowed.remove(page.id) } })
                ) {
                  HStack(spacing: 8) {
                    Text(page.title).lineLimit(1)
                    if let gone = page.gone { Badge(text: gone, tone: .attention) }
                  }
                }
                .padding(.leading, query.isEmpty ? CGFloat(page.depth) * 16 : 0)
              }
              .listStyle(.bordered)
            }
          } else {
            ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
          }
        }
        .frame(height: 220)
      }
      InlineError(message: error)
      HStack {
        Spacer()
        Button("Cancel", action: cancel).keyboardShortcut(.cancelAction)
        Button(busy ? "Saving…" : initial == nil ? "Create Token" : "Save") { Task { await save() } }
          .buttonStyle(.borderedProminent).keyboardShortcut(.defaultAction)
          .disabled(busy || name.trimmingCharacters(in: .whitespaces).isEmpty)
      }
    }
    .padding(24).frame(width: 520)
    .task {
      if let initial {
        name = initial["name"].text
        read = initial["permissions"]["read"].flag
        write = initial["permissions"]["write"].flag
        delete = initial["permissions"]["delete"].flag
        allowed = Set(initial["allowedPages"].list.map { $0["pageId"].text })
      }
      await loadPages()
    }
  }

  private func loadPages() async {
    do {
      let nodes = try await model.api.call("knowledge/tree")["pages"].list
      let ids = Set(nodes.map { $0["id"].text })
      var children: [String: [Value]] = [:]
      for node in nodes {
        let parent = node["parentId"].text
        children[ids.contains(parent) ? parent : "", default: []].append(node)
      }
      var out: [MCPTokenPage] = []
      var seen = Set<String>()
      func walk(_ parent: String, _ depth: Int) {
        for node in children[parent] ?? [] where seen.insert(node["id"].text).inserted {
          out.append(MCPTokenPage(id: node["id"].text, title: node["title"].text, depth: depth))
          walk(node["id"].text, depth + 1)
        }
      }
      walk("", 0)
      pages = MCPTokenPage.gone(of: initial, listed: seen) + out
    } catch {
      pages = []
      self.error = model.generalMessage(error)
    }
  }

  private func save() async {
    busy = true
    error = nil
    defer { busy = false }
    let body: Value = [
      "name": .string(name.trimmingCharacters(in: .whitespacesAndNewlines)),
      "permissions": ["read": .bool(read), "write": .bool(write), "delete": .bool(delete)],
      "allowedPageIds": .array(allowed.sorted().map { .string($0) }),
    ]
    do {
      if let initial {
        let reply = try await model.api.call(
          "knowledge/mcp/tokens/" + initial["id"].text.segment, method: "PATCH", body: body)
        done(reply, false)
      } else {
        let reply = try await model.api.call("knowledge/mcp/tokens", method: "POST", body: body)
        done(reply, true)
      }
    } catch { self.error = model.generalMessage(error) }
  }
}
