# Tier 2 Sandboxed Canvas Spaces

Status: accepted (2026-12-08). User guide: [`docs/spaces.md`](../spaces.md). Builds on [ADR 0026](0026-spaces-are-persistent-a2ui-workspaces.md).

A2UI Spaces (`viewKind: "a2ui"`) handle checklists, structured cards, tables, charts, maps, and boards cleanly while preserving deterministic JSON validation and thin-client fallbacks. However, richer mini-apps—interactive calculators, domain simulators, custom SVG/Canvas visualizations, and multi-control tools—need free-form HTML, CSS, and client-side JavaScript beyond a fixed component catalog.

## Decisions

- **Single self-contained HTML authoring format (`canvasHtml`) with typed `window.rei` bridge**: Agents author `viewKind: "canvas"` Spaces as a standalone HTML fragment or document (inline `<style>` and `<script>`) synced to `SpaceService.dataModel` over a nonce-verified `postMessage` bridge (`getData`, `getRevision`, `onData`, `mutate`, `action`, `openLink`, `getTheme`, `onTheme`). Data persists in SQLite (`dataModel`) separately from presentation HTML so agents can still apply surgical `dataOps` updates.
- **Opaque-origin iframe isolation (`sandbox="allow-scripts"`) served from `GET /api/spaces/:id/canvas`**: Rather than rendering `about:srcdoc` (which inherits and intersects the host app's strict `WEB_CSP`), Rei serves Canvas HTML from an authenticated dedicated endpoint (`GET /api/spaces/:id/canvas`) with its own HTTP `Content-Security-Policy` response header (`frame-ancestors 'self'`), inside `<iframe sandbox="allow-scripts" referrerPolicy="no-referrer">` without `allow-same-origin`. This keeps `WEB_CSP` untouched while running Canvas scripts cleanly in an opaque `null` origin with no access to host storage, cookies, or APIs. The host validates both `event.source === iframe.contentWindow` and a per-mount random bridge `nonce`.
- **Offline-first CSP with per-Space opt-in curated CDN support (`canvasAllowCdn`)**: Default Canvas CSP locks external origins completely (`default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'`). When the owner opts into `canvasAllowCdn` for a specific Space (defaulting to `false` on agent creation), `script-src`, `style-src`, `img-src`, and `font-src` selectively admit a fixed curated library allowlist (`cdn.jsdelivr.net`, `unpkg.com`, `esm.sh`, `cdnjs.cloudflare.com`), while `connect-src 'none'` continues blocking arbitrary network exfiltration.
- **Same revision history, source inspection, and static export**: Canvas HTML snapshots participate in the 50-revision history (`space_revisions.canvas_html`), expose read-only source inspection in **Space options → Inspect source**, and export via `GET /api/spaces/:id/export?format=md|html` with a read-only `window.rei` shim and strict CSP header/meta tags.

## Considered and not done

- **Server-side bundler pipeline (Vite/esbuild per Space)**: Adds worker cold-start overhead, build failure states, and third-party dependency sprawl for small self-contained tools.
- **Unrestricted CDN `script-src *` / open `connect-src *`**: Lets agent-authored or outside-tainted markup phone home or load arbitrary remote payloads without explicit per-Space owner consent.

## Consequences

- Agents default to `viewKind: "a2ui"` when built-in components suffice and upgrade to `viewKind: "canvas"` for bespoke mini-apps, providing a plain-text `fallback` summary for thin clients and FTS search.
- Existing `dataModel`, `space_update` (`dataOps`), `POST /api/spaces/:id/mutate`, `POST /api/spaces/:id/actions`, Feeds, Triggers, and Engawa light/dark theme tokens work uniformly across both `a2ui` and `canvas` Spaces.
