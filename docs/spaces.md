# Spaces

A **Space** is a persistent, cross-session interactive workspace maintained jointly by the owner and Rei agents. Unlike ephemeral chat surfaces (one-shot cards or forms bound to a single turn in a conversation) or narrative Markdown documents in Knowledge, a Space owns a top-level identity (`/spaces/:id`), either an A2UI v1.0 component tree (`viewKind: "a2ui"`) or a sandboxed HTML/CSS/JS Canvas (`viewKind: "canvas"`), a JSON `dataModel`, numbered revision history with one-click Restore, 30-day Trash retention, optional Feeds (`connector_tool` or `worker_session`), Scheduled Pinning, Starter Blueprints, Markdown/HTML export, and a lazy paired chat session.

## Architecture and Data Model

- **SQLite state (`spaces`, `space_revisions`, `space_calls`, `space_requests`, `space_fts`, `space_feeds`)**: Each Space stores its `title`, `description`, `tags`, `status` (`active` | `archived`), `pinned`, `pinScheduleJson`, `viewKind` (`"a2ui"` | `"canvas"`), `components` / `canvasHtml` / `canvasAllowCdn`, `dataModel`, `revision`, `lastViewedRevision`, `taint`, `pairedAgentId`, `pairedSessionId`, and `trashedAt`.
- **Two view modes**:
  - **Tier 1 (`viewKind: "a2ui"`)**: Structured A2UI v1.0 components rendered natively with `SurfaceView` (including `ChildList` template lists `children: { componentId, path }` on `List`/`Column`/`Row`). Best for checklists, forms, tables, charts, maps, and boards. Accepts Library file URIs (`file:<fileId>` / `file:<fileId>@<versionId>`) on `Image`, `Gallery`, `Links`, and `Markdown` (`![alt](file:...)`, `[label](file:...)`).
  - **Tier 2 (`viewKind: "canvas"`)**: Custom self-contained HTML/CSS/JS served from `GET /api/spaces/:id/canvas` with its own isolated HTTP `Content-Security-Policy` (`frame-ancestors 'self'`, leaving the host app's `WEB_CSP` untouched) and rendered inside `<iframe sandbox="allow-scripts" referrerpolicy="no-referrer">` (`SpaceCanvasView`) without `allow-same-origin`. Communicates over a nonce-verified `window.rei` `postMessage` bridge (`getData`, `getRevision`, `onData`, `mutate`, `action`, `openLink`, `getFileUrl`, `getTheme`, `onTheme`), auto-hydrates `<img src="file:...">` / `<a href="file:...">` Library references via same-origin host proxy fetches into `blob:` URLs, and inherits Engawa light/dark CSS tokens live. Runs offline by default (`default-src 'none'; connect-src 'none'`); owners can opt in per Space (`canvasAllowCdn`) to load curated CDN libraries (`cdn.jsdelivr.net`, `unpkg.com`, `esm.sh`, `cdnjs.cloudflare.com`). Agents can inspect Canvas layout and runtime errors via `space_preview` (headless incognito screenshot + `consoleErrors`, `pageErrors`, `hasHorizontalOverflow`, `emptyBody`, and preloaded Library images).
- **Dual-speed edits**:
  1. **Zero-LLM direct mutations (`POST /api/spaces/:id/mutate`)**: User interactions bound to `dataModel` — ticking a bound `CheckBox`, moving a bound `Board` card, pressing a `rei:mutate` `Button`, or calling `window.rei.mutate(...)` from Canvas — apply atomically via JSON Pointer (`set`, `toggle`, `append`, `remove`) against `baseRevision` with idempotency (`requestId`) and zero LLM latency/cost. Only the request id and the revision it made are stored; a repeated request changes nothing and returns the Space as it is now.
  2. **Agentic actions (`POST /api/spaces/:id/actions`)**: Other A2UI action events or `window.rei.action(name, context)` calls dispatch cleanly to the Space's persistent paired chat session (`pairedSessionId`, lazily created via `POST /api/spaces/:id/paired-session`), allowing the agent to reason, fetch outside information, and update the Space via `space_update`.
- **Immediate writes with revision safety**: Agent updates via `space_update` apply immediately (`write_internal`), bump `revision`, and record a full snapshot (`components`, `canvasHtml`, `dataModel`, `fallback`) for up to 50 revisions alongside `actor` (`user` | `agent` | `trigger` | `feed`), `changedPaths`, `hadOutsideContent`, and trace/session links (`sessionId`, `runId`, `toolCallId`). The Space itself lists its last 100 revisions without their snapshots; `GET /api/spaces/:id/revisions/:revision` returns one with its snapshot. Any snapshot can be restored forward via `POST /api/spaces/:id/restore-revision`.
- **Catch-up tracking, Source Inspection, Export & Trash**: Opening a Space with `revision > lastViewedRevision` highlights recent changes until the user clicks **Mark caught up** (`POST /api/spaces/:id/viewed`). Canvas Spaces support **Space options → Inspect source**, and every Space exports to Markdown or a self-contained read-only HTML snapshot (`GET /api/spaces/:id/export?format=md|html`). Soft-deleted Spaces stay in Trash for 30 days before scheduled purging.

## Catalog Components (`viewKind: "a2ui"`)

In addition to all standard `rei/catalog/1` components (`Column`, `Row`, `List`, `Card`, `Tabs`, `Text`, `TextField`, `CheckBox`, `ChoicePicker`, `Slider`, `DateTimeInput`, `Button`, `Table`, `Chart`, `Map`, `Timeline`, `Gallery`, `Links`, `Progress`, `Steps`), `rei/catalog/1` includes four Space-oriented additive components (with plain-text `fallback` support for thin clients):

- `Markdown`: Rich Rei-dialect Markdown block supporting tables, task lists, callouts, and `page:` / `space:` / `file:` links.
- `Metric`: Compact KPI/status readout (`label`, `value`, `delta`, `tone` supporting literal `"neutral" | "attention" | "positive" | "negative"` or a dynamic `DataBinding`).
- `Board`: Multi-column card board (`columns`, `items`) supporting zero-LLM column moves when `items` is a `DataBinding`.
- `PageEmbed`: Read-only live preview of a Knowledge page (optionally sliced to a heading `section` and `maxLines`).

## Starter Blueprints & Scheduled Pinning

- **Starter Blueprints (`GET /api/spaces/blueprints`)**: **New Space** offers blank A2UI/Canvas templates alongside built-in starters (`Trip Planner`, `Project Tracker`, `Budget Calculator`) and any Skill bundle carrying a `space-blueprint.json` (plus optional `canvas.html`).
- **Scheduled Pinning (`pinScheduleJson`)**: Any pinned Space can carry an optional schedule (`days` `0..6`, `startTime`/`endTime`, `startDate`/`endDate`, optional `timeZone`) configurable in **Space options → Details & tags**. The sidebar filters Pinned Spaces with `isPinScheduleActive` so context-specific boards (workweek sprints, morning dashboards, dated trips) surface only when active.

## Per-Agent Visibility & Anti-Leakage

Each agent has `capabilities.spaces` (`"off"` | `"read"` | `"read_write"`, default `"read_write"`) and `allowedSpaceIds` (`null` for all Spaces, or an explicit allow-list):

- Agents with `spaces: "off"` receive no Space tools, no Space index in system prompts, and no `@Space` mentions.
- Agents with `spaces: "read"` receive `space_list`, `space_read`, and `space_search` only.
- Scoped agents (`allowedSpaceIds !== null`) can read/update only allow-listed active Spaces and cannot create or trash Spaces. Missing, trashed, and out-of-scope IDs return the same uniform not-found error so restricted IDs cannot be enumerated.
- Visibility can be configured in both directions: under **Agent Settings → Context & data** and directly from any Space's **Space options (⋯) → Agent access** modal (`GET/PATCH /api/spaces/:id/access`). Similarly, **Feeds** and **Revision history** open as modals from the **Space options** menu, while the Space's paired agent chat uses Rei's floating assistant widget.

## Chat Mentions, Triggers & Feeds

- **`@Space` mentions & `space:` links**: Chat composer `@` / `+` menus offer accessible active Spaces (filtered by `capabilities.spaces` and `allowedSpaceIds`). Messages store `{ kind: "space", id, label, start, end }` mentions, rendered as clickable links to `/spaces/:id`. Markdown `[title](space:<id>)` links also navigate directly to `/spaces/:id`.
- **Triggers**: Scheduled and event triggers accept an optional `spaceId`. `TriggerRunner` verifies live agent Space access at fire time and passes the target Space context to the triggered session.
- **Feeds (`SpaceFeedRunner`)**: A Space accepts two feed modes:
  1. **Connector tool (`sourceKind: "connector_tool"`, interval ≥ 60s)**: Polls a read-only MCP connector tool, hash-deduplicates unchanged payloads, and updates `targetPath` with zero LLM calls.
  2. **Agent worker (`sourceKind: "worker_session"`, interval ≥ 300s)**: Dispatches a recurring `prompt` to an eligible write-capable agent in the Space's paired session, skipping overlapping runs if a turn is already active. Both feed types pause automatically when the Space is archived or trashed.
  - **Failures**: A feed that fails tries again after 1, 4, 16 and 64 minutes, then 4 hours, 17 hours and a day, whatever its interval. After 8 failed tries in a row, about two days, it pauses and sends a notification. **Refresh** tries it at once, and one that works puts it back on its interval. Open apps are told when a feed's value, status or error changes, not when a sync brings the same value again.
