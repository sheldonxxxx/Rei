# Spaces

A **Space** is a persistent, cross-session interactive workspace maintained jointly by the owner and Rei agents. Unlike ephemeral chat surfaces (one-shot cards or forms bound to a single turn in a conversation) or narrative Markdown documents in Knowledge, a Space owns a top-level identity (`/spaces/:id`), an A2UI v1.0 component tree + JSON data model (`rei/catalog/1`), numbered revision history with one-click Restore, 30-day Trash retention, optional Live Connector Feeds, and a lazy paired chat session.

## Architecture and Data Model

- **SQLite state (`spaces`, `space_revisions`, `space_calls`, `space_requests`, `space_fts`, `space_feeds`)**: Each Space stores its `title`, `description`, `tags`, `status` (`active` | `archived`), `pinned`, `viewKind` (`"a2ui"` — designed as a renderer-agnostic seam for future custom views), serialized A2UI `components` and `dataModel`, `revision`, `lastViewedRevision`, `taint`, `pairedAgentId`, `pairedSessionId`, and `trashedAt`.
- **Dual-speed edits**:
  1. **Zero-LLM direct mutations (`POST /api/spaces/:id/mutate`)**: User interactions that bind directly to the Space's `dataModel` — ticking a bound `CheckBox`, moving a bound `Board` card, or pressing a `Button` whose action event is `rei:mutate` — apply atomically via JSON Pointer (`set`, `toggle`, `append`, `remove`) against `baseRevision` with idempotency (`requestId`) and zero LLM latency/cost.
  2. **Agentic actions (`POST /api/spaces/:id/actions`)**: Other A2UI action events dispatch cleanly to the Space's persistent paired chat session (`pairedSessionId`, lazily created via `POST /api/spaces/:id/paired-session`), allowing the agent to reason, fetch outside information, and update the Space via `space_update`.
- **Immediate writes with revision safety**: Agent updates via `space_update` apply immediately (`write_internal`), bump `revision`, and record a full snapshot for up to 50 revisions alongside `actor` (`user` | `agent` | `trigger` | `feed`), `changedPaths`, `hadOutsideContent`, and trace/session links (`sessionId`, `runId`, `toolCallId`). Any snapshot can be restored forward via `POST /api/spaces/:id/restore-revision`.
- **Catch-up tracking & Trash**: Opening a Space with `revision > lastViewedRevision` highlights recent changes since the last view until the user clicks **Mark caught up** (`POST /api/spaces/:id/viewed`). Soft-deleted Spaces stay in Trash for 30 days before scheduled purging.

## Catalog Components

In addition to all standard `rei/catalog/1` components (`Column`, `Row`, `List`, `Card`, `Tabs`, `Text`, `TextField`, `CheckBox`, `ChoicePicker`, `Slider`, `DateTimeInput`, `Button`, `Table`, `Chart`, `Map`, `Timeline`, `Gallery`, `Links`, `Progress`, `Steps`), `rei/catalog/1` includes four Space-oriented additive components (with plain-text `fallback` support for thin clients):

- `Markdown`: Rich Rei-dialect Markdown block supporting tables, task lists, callouts, and `page:` / `space:` / `file:` links.
- `Metric`: Compact KPI/status readout (`label`, `value`, `delta`, `tone`).
- `Board`: Multi-column card board (`columns`, `items`) supporting zero-LLM column moves when `items` is a `DataBinding`.
- `PageEmbed`: Read-only live preview of a Knowledge page (optionally sliced to a heading `section` and `maxLines`).

## Per-Agent Visibility & Anti-Leakage

Each agent has `capabilities.spaces` (`"off"` | `"read"` | `"read_write"`, default `"read_write"`) and `allowedSpaceIds` (`null` for all Spaces, or an explicit allow-list):

- Agents with `spaces: "off"` receive no Space tools, no Space index in system prompts, and no `@Space` mentions.
- Agents with `spaces: "read"` receive `space_list`, `space_read`, and `space_search` only.
- Scoped agents (`allowedSpaceIds !== null`) can read/update only allow-listed active Spaces and cannot create or trash Spaces. Missing, trashed, and out-of-scope IDs return the same uniform not-found error so restricted IDs cannot be enumerated.
- Visibility can be configured in both directions: under **Agent Settings → Context & data** and directly from any Space's **Space options (⋯) → Agent access** modal (`GET/PATCH /api/spaces/:id/access`). Similarly, **Feeds** and **Revision history** open as modals from the **Space options** menu, while the Space's paired agent chat uses Rei's floating assistant widget.

## Chat Mentions, Triggers & Feeds

- **`@Space` mentions & `space:` links**: Chat composer `@` / `+` menus offer accessible active Spaces (filtered by `capabilities.spaces` and `allowedSpaceIds`). Messages store `{ kind: "space", id, label, start, end }` mentions, rendered as clickable links to `/spaces/:id`. Markdown `[title](space:<id>)` links also navigate directly to `/spaces/:id`.
- **Triggers**: Scheduled and event triggers accept an optional `spaceId`. `TriggerRunner` verifies live agent Space access at fire time and passes the target Space context to the triggered session.
- **Live Connector Feeds (`SpaceFeedRunner`)**: A Space can subscribe a `targetPath` to a read-only connector tool (`sourceKind: "connector_tool"`), polling on an interval (`intervalSec`), hash-deduplicating unchanged payloads, bumping revisions without invoking an LLM, and auto-pausing when the Space is archived or trashed.
