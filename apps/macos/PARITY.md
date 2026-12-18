# Rei for Mac · Web parity plan

Goal: every workflow in Rei web (`apps/web`) has a purpose-built native path in Rei for Mac. This replaces the
generic record lists and OpenAPI forms that the first build used for most areas. [PLAN.md](PLAN.md) keeps the visual
standards and release checks; this file tracks the parity work.

## Review of the first build (2026-12-12)

What works and stays: sign-in (password, TOTP, setup code, passkey), Keychain tokens, the global event stream and
per-chat stream with resync, drafts, attachments, queue and steer, approvals, browser takeover, A2UI surfaces,
local alerts, and the OpenAPI catalog as a contract check.

What makes it rough:

1. **Generic screens.** Library, Knowledge, Memory, Triggers, Activity, Usage and every Settings area are one
   `Library(area:)` view: a list of JSON records, a `RecordDetails` dump and an "Actions" menu of generated forms
   that ask for protocol identifiers. Web has a dedicated page for each.
2. **Settings live in the chat window's sidebar menu**, not in a Mac Settings window (⌘,), and do not follow web's
   sections (General, Notifications, Providers, Models, Runtime, Memory, Capabilities, Triggers, Permissions, MCP,
   Backups, Usage).
3. **Chat reading is thin.** No tool activity rows, thinking, citations, context usage, approval groups, fork preview,
   slash commands, inline mentions, history search (⌘K), date-grouped chat list or agent list in the sidebar.
4. **Inspector** shows raw JSON for context, summary, related and skills.
5. **Canvas** never runs; it shows source and a data editor.

## Structure

- `Rei/Kit/` shared views and helpers (`Kit.swift`): page and settings scaffolds, loaders, empty and error states,
  status badges, confirmations, formatters. Every area uses them.
- `Rei/App/` app model shared by the chat window and the Settings scene; Settings window with web's sections.
- One file or folder per area; areas never edit each other's files. Shared types go in Kit.
- `All tools` (generated forms) moves to Settings → Developer, kept until each replacement passes.

## Workstreams

| # | Area | Web reference (`apps/web/src/components`) | Mac files |
| --- | --- | --- | --- |
| A | Chat: transcript, message rendering, tool activity, thinking, citations, approvals and groups, takeover, fork, edit, versions, composer (slash, mentions, library picker, attachments, profile, queue/steer), context usage, Inspector, browser panel | ChatView, MessageItem, Markdown, ToolActivity, Thinking, CitationChip, ApprovalCard, ApprovalGroupCard, Composer, DraftAttachments, ContextUsage, full/Inspector, full/StepDetail, full/ForkDialog, BrowserPanel | `Chat/` |
| B | Sidebar and navigation: agents list, waiting, pinned Spaces, date groups, filters, unread, history search ⌘K, new agent and agent settings | Sidebar, HistorySearch, full/NewAgentDialog, full/AgentSettingsDialog, AvatarPicker | `Chat/Sidebar*.swift`, `Areas/Agents*.swift`, `Areas/HistorySearch.swift` |
| C | Library and Knowledge | LibraryPage, FilePreview, LibraryPicker, KnowledgePage, KnowledgePageView, KnowledgeFolderTree, KnowledgeTags, KnowledgeQuickView | `Areas/Library*.swift`, `Areas/Knowledge*.swift` |
| D | Spaces and Canvas | SpacesPage, SpaceView, SpaceCanvasView, SpaceFloatingChat, surface/* | `Areas/Spaces*.swift`, `Surfaces.swift`, `Bindings.swift` |
| E | Providers, Models, Runtime | ProviderSettingsPage, ProvidersPage, Decision/Transcription/Embedding/Search/Fetch/Images/CodexImages settings, ModelSettingsPage, ProviderOrderList, AudioInputSettings, RuntimeSettingsPage, SandboxNetworkSettings, ComposerSettings | `Settings/Providers*.swift`, `Settings/Models*.swift`, `Settings/Runtime*.swift` |
| F | General, account, notifications, memory, permissions, MCP, backups, usage | SettingsWindow (General), CompanionSetting, TimeZoneSetting, TitleSettings, AccountSecurity, PasskeySettings, DevicesSettings, NotificationSettings, MemoryPage, MemoryCards, MemoryExtractionSettings, PermissionsPage, KnowledgeMcpPage, BackupSettingsPage, UsagePage, CallerUsageSection | `Settings/General*.swift` … |
| G | Capabilities, triggers, activity | CapabilitiesPage, PluginsPage, SkillsPage, SkillDetail, ConnectorsPage, ConnectorMarketplace, TriggersPage, TriggerForm, TriggerDetail, ScheduleEditor, BackgroundActivity, ActivityRow | `Settings/Capabilities*.swift`, `Settings/Triggers*.swift`, `Areas/Activity.swift` |

Each workstream: read the web component and `packages/protocol/src` for response shapes, build the native
screen with Kit, keep every web action reachable, show loading, empty, failed and waiting states in plain words,
and build green. Out of scope for now: Android/web-only features (PWA install, FloatingAssistant), and server
changes.

## Status (2026-12-13)

Every area and Settings section is native; no screen uses the first build's generic tool list except
Settings › Developer, a Mac-only extra that keeps every API operation and imports reachable. Settings › This Mac
(Rei Link lending, including its MCP servers tab) is Mac-only as well; web has no equivalent.

| # | State | Notes |
| --- | --- | --- |
| Foundation | done | Kit, app model, Settings window (⌘,), appearance |
| A Chat | done | Follows the shared chat layout in `DESIGN.md` (bubbles, composer, waiting messages, branch line). Transcript groups approval rounds, memory chips with Undo, tool activity under the message that started each run, thinking, report, trigger and takeover cards, Continue after a failure, jump to latest. Composer is an `NSTextView`: inline `@` mentions, `/` skills and `/compact`, Library picker, attachments, profile, context usage; while a reply runs Return follows the Steer or Queue setting, ⌘Return does the other, and Send becomes Stop (⌘.). Your messages edit in place. Inspector: runs, step detail (model context, response, raw, stats; tool input, output, images, script calls), surfaces, session facts, compaction. Approvals area lists pending requests across chats. |
| B Sidebar | done (agent work, merged) | Agents, waiting, pins, history search ⌘K, agent editor |
| C Library, Knowledge | done | Knowledge reader and editor with revisions, conflict check, move, history |
| D Spaces | done | List with tags, Archived and Trash; create from blueprints; full Space with history and restore, agent access, feeds, export; Canvas runs in an isolated `WKWebView` (non-persistent store, opaque origin, server CSP as a meta tag, all navigation refused, files handed over as bytes) speaking web's `rei:*` bridge |
| E Providers, Models, Runtime | done | Runtime keeps one draft across Context, Runs and Tools, like web |
| F General … Usage | done | Backups (create with shown-once password, connect, forget, schedule, retention, history); Usage (Rei and gateway callers, daily chart) |
| G Capabilities, Triggers, Activity | done | Triggers list with filters and event sources, detail with runs, create and edit form with schedule editor; Background Activity with retry and Undo. Connectors lent by a linked device (Rei Link) show read-only, as on web: a device badge and Offline state, "Lent by …", no rename, sign-in, token or remove; profile, private-data switch and tool classes stay editable |

### Floating chat, fork dialog and browser panel

- A Space shows its paired chat as a card in its corner, as on web: status, the latest reply as it streams, pending
  approvals and takeovers, a one-line composer with Stop, and a full-conversation view with earlier messages. It folds
  into an avatar with a waiting badge and a short peek at new replies; a new approval or takeover opens it again. The
  first message makes the paired chat.
- Forking from a message asks first ("Fork from here"), with an inline error and "Forking…" while it runs.
- The session browser is a panel beside the chat (the Inspector closes while it shows), and expands over the whole chat
  area with the chat floating in the corner. A takeover card's Take Over opens the panel and starts the takeover.

### Known differences from web

- Approvals, Background Activity with jobs, Backups create/connect, Usage gateway callers and Canvas files were not
  exercised live: the test server had no pending approvals, no jobs, an existing repository and no files to hand over.
- Checked live on 2026-12-13: the browser panel (open, expand, close), the floating card (expand, fold, reopen, first
  send making the paired chat, Working… with Stop, the run-failure note) and the fork dialog. Not checked: a streaming
  reply in the card and a browser takeover, because the test server's model connection was down (HTTP 503), so no
  reply ran and no agent opened a browser window.

### Live check (2026-12-13, local test server)

A separately named Debug build (`org.rei.desktop.verify`, so it never shares the production sign-in) was signed in
to the local test stack and driven through Chat, Spaces, Settings › Runtime, Backups, Usage, Triggers and Background
Activity, at 1200 pt and at the 740 pt minimum.

Worked as built: composer `/` and `@` pickers and mention chips; Inspector run, step detail tabs; Canvas render, theme,
resize and a data write (revision 1 → 2); Runtime save round-trip; Backups repository, schedule and history; Usage
(token counts "Unavailable" because the test model reports none, as web shows); Triggers create, detail, pause,
edit.

Fixed during the check:

- **Crash on opening Space history** (and any `List` diffing rows): `ForEach(list, id: \.["id"])` key paths with a
  subscript argument crash the Swift runtime when SwiftUI compares them ("UnsafeRawBufferPointer with negative
  count"). All 29 uses now go through `ForEach(list, key: "id")` (`KeyedValue` in `Value.swift`). Don't reintroduce
  `\.["…"]` key paths.
- Space history showed nothing for a Canvas revision; it now shows the revision's data and HTML, like web.
- The Canvas showed an empty box while loading; it now shows a spinner until the frame is ready.
- Tappable rows (Space tiles, trigger and activity rows, Inspector surfaces, `ObjectRow`) had no accessibility
  press, so VoiceOver couldn't open them.
- The trigger form was taller than the Settings window, hiding Save; sheets can use `.fittingSheet(width:idealHeight:)`
  to stay inside their window. Its Times, Every and Between rows showed their label twice, and the prompt now sits
  under its label.
- The chat window could be narrower than sidebar + chat + Inspector, clipping the sidebar; `windowMinWidth` keeps
  room for all three (962 pt with the Inspector, 740 pt without) and widens the window when the Inspector opens.
- Usage shows cache hit with one decimal, like web.

Not a Mac issue: the built-in budget Canvas blueprint shows "Revision 1" after load because its own `getData()`
re-renders without a revision; web shows the same.
