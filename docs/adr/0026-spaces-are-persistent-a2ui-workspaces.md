# Spaces are persistent A2UI workspaces

Status: accepted (2026-12-07). User guide: [`docs/spaces.md`](../spaces.md).

Ephemeral chat surfaces (`SurfaceView`) excel at one-shot forms, charts, and comparisons inside a single chat turn, while Knowledge pages excel at long-form Markdown prose. Neither gives the owner and agents a persistent, interactive structured workspace (project boards, trip planners, multi-tracker dashboards) that survives across chats and supports both instant manual edits and agentic updates.

## Decisions

- **Separate top-level section (`/spaces`) with a `viewKind` seam**: Spaces live alongside Library and Knowledge rather than overloading Knowledge pages with embedded JSON blocks. The schema carries `viewKind` (starting with `"a2ui"` using `rei/catalog/1`) so alternative canvas renderers can be introduced later without migrating identities, permissions, or history.
- **Immediate writes + 50-revision snapshots instead of approval queues**: `space_update` executes under `write_internal` policy, records `hadOutsideContent` / taint provenance (`Outside content` badge), and writes numbered forward revisions rather than blocking updates on per-edit approval dialogs. Mistakes are one click away from restoration via `restore-revision` and 30-day Trash.
- **Dual-speed mutation path (`rei:mutate` + paired chat session)**: Bound controls (`CheckBox`, bound `Board` card moves, and `rei:mutate` `Button` events) post directly to `POST /api/spaces/:id/mutate` using optimistic `baseRevision` and idempotent `requestId` checks with zero LLM invocation. Complex agentic actions (`POST /api/spaces/:id/actions`) wake up the Space's lazily created persistent paired chat session.
- **Mirror Knowledge's per-agent visibility & anti-leakage model**: Each agent configures `capabilities.spaces` (`"off" | "read" | "read_write"`) and `allowedSpaceIds` (`null` or explicit list). Scoped agents cannot create or trash Spaces, and out-of-scope/trashed/missing IDs return uniform not-found responses across tools, search, `@Space` composer mentions, and Triggers.
- **No dedicated "Distill to Knowledge" pipeline**: Agents already hold `space_read` and `knowledge_write`, so summarizing or archiving conclusions into Knowledge reuses existing tools without a specialized subsystem.

## Considered and not done

- **Embedding stateful JSON workspaces inside Knowledge Markdown**: Mixing A2UI component trees, live feeds, and JSON-Pointer patch concurrency into `.md` pages complicates diffing, full-text search, and thin-client fallbacks.
- **Per-edit user proposal/approval queue**: Interrupted multi-step agent updates create UX friction when numbered revision restore and provenance badges already provide safe undo.

## Consequences

- Existing A2UI catalog validation, plain-text fallback generation, and `SurfaceView` rendering are reused for `SpaceView`, extended additively with `Markdown`, `Metric`, `Board`, and `PageEmbed`.
- `apps/server` manages `spaces`, `space_revisions`, `space_feeds`, and `TriggerRunner` Space targeting in the same SQLite database without changing client-facing wire compatibility for chats or Knowledge.
