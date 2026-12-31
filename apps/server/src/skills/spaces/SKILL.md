---
name: rei-spaces
description: "Create and maintain persistent Spaces (structured A2UI or custom HTML/CSS/JS Canvas): layout patterns, clean data models, direct zero-LLM mutations, window.rei Canvas bridge, and surgical updates. Load before creating or restructuring a Space."
---

# Spaces

A Space is a persistent, interactive workspace that stays alive across chats. Choose `viewKind: "a2ui"` (default) for forms, checklists, tables, timelines, charts, maps, and boards, or `viewKind: "canvas"` for custom calculators, simulators, interactive visualizations, and mini-apps rendered in a sandboxed HTML/CSS/JS iframe.

## Mode Selection & Data-First Separation

- Default to `a2ui` whenever built-in components express the UI cleanly.
- Pick `canvas` when custom layout, SVG/Canvas graphics, bespoke calculators, or client-side interactivity is needed.
- Keep persistent state in `dataModel` rather than hardcoding values into HTML or `components` so both the user and agents can inspect and surgically update via `dataOps`.

## A2UI Layout Patterns

- Prefer calm, spacious layouts built for ~960px desktop content width and phone screens.
- Group multi-section Spaces (e.g. a trip itinerary, packing list, and bookings) with top-level `Tabs` or `Steps` rather than cramming everything into a tall card wall.
- Use `Column` and `Row` for structure, `Card` to group a logical unit, and `Table`, `Timeline`, `Map`, `Gallery`, `Links`, `Chart`, `Markdown`, `Metric`, `Board`, and `PageEmbed` for rich content.
- Keep component ids readable and stable (`root`, `overview-tab`, `checklist-card`).

## Data Model & Direct Mutations (`rei:mutate`)

- Put all mutable state in `dataModel` and bind components with `{"@path": "/..."}` or template lists (`"children": {"componentId": "...", "path": "/items"}`).
- Wire checkboxes (`CheckBox` bound to `{"@path": "/..."}` automatically mutates in Space mode) and quick-toggle/quick-add `Button`s to the reserved `rei:mutate` action so the UI updates instantly with zero model tokens:
  - Toggle a boolean: `{"event": {"name": "rei:mutate", "context": {"op": "toggle", "path": "/booked"}}}`
  - Append an item and clear a draft input: `{"event": {"name": "rei:mutate", "context": {"op": "append", "path": "/tasks", "value": {"title": {"@path": "/newTask"}, "done": false}, "clearPath": "/newTask"}}}`
  - Remove an item: `{"event": {"name": "rei:mutate", "context": {"op": "remove", "path": "/tasks/0"}}}`
- Wire reasoning buttons (e.g. "Suggest rainy-day alternatives", "Compare hotels") to descriptive named actions (e.g. `"replan_rain"`, `"compare_options"`) so clicking them sends a structured turn to the Space's paired chat.
- `Metric.tone` accepts `"neutral" | "attention" | "positive" | "negative"` as a literal string OR a dynamic data binding `{"@path": "/statusTone"}` so status indicators update automatically when `dataModel` changes.

## Template Lists (Repeating Components)

- `List`, `Column`, and `Row` accept a `ChildList` object directly on `children` (never wrap the template object inside `[...]`; `children` is either `string[]` of IDs OR `{"componentId": "...", "path": "/..."}`):
  ```json
  { "id": "task-list", "component": "List", "children": { "componentId": "task-row", "path": "/tasks" } },
  { "id": "task-row", "component": "CheckBox", "label": { "@path": "title" }, "value": { "@path": "done" } }
  ```
- Inside the template component (and its children), bind item fields with **relative** `@path` strings (no leading `/`, e.g. `{"@path": "title"}`, `{"@path": "tone"}`) so they resolve against `/tasks/0/title`, `/tasks/1/title`, etc.
- To combine static header/footer components with a repeating list, place a parent `Column` whose `children` IDs include static sections plus a `List` / `Column` wrapper dedicated to the template object.

## Canvas Authoring, Diagnostics & `window.rei` Bridge (`viewKind: "canvas"`)

- Author a self-contained HTML fragment or document with `<style>` and `<script>`. Pass `fallback` as a plain-text/Markdown summary for search and text inspection.
- Reuse Engawa CSS custom properties (`--bg`, `--bg-elevated`, `--surface`, `--fg`, `--fg-muted`, `--border`, `--accent`, `--accent-fg`, `--danger`) so light and dark themes switch seamlessly.
- Communicate with Rei through `window.rei` (never `localStorage` or direct `fetch`; `connect-src 'none'` is enforced):
  - `await window.rei.getData()` / `await window.rei.onData((data, rev) => ...)`
  - `await window.rei.mutate(op, path, value?, clearPath?)`
  - `await window.rei.action(name, context?)` starts the agent. It works only within 5 seconds of a click, tap or key press in the Canvas, once for each: call it from a button's handler, never on load, on a timer or from `onData`, and show the user its error. `mutate` works at any time.
  - `window.rei.openLink(url)`
  - `await window.rei.getFileUrl(ref)`
  - `window.rei.getTheme()` / `window.rei.onTheme((theme) => ...)`
- After saving or editing a Canvas Space, run `space_preview(spaceId)` to inspect the rendered screenshot (desktop `960px` or mobile `390px`, `light` or `dark` theme) and verify zero `consoleErrors`, `pageErrors`, `hasHorizontalOverflow`, or `emptyBody`.
- Curated CDN libraries (`cdn.jsdelivr.net`, `unpkg.com`, `esm.sh`, `cdnjs.cloudflare.com`) require explicit per-Space user opt-in ("Allow CDN libraries"). Provide sensible offline fallback styling/UI.

## Library Files & Images (`file:<fileId>[@<versionId>]`)

- Find or publish Library files first (`search_library` / `publish_files`), then reference them by ID (`file:<fileId>` for latest active version, `file:<fileId>@<versionId>` for a pinned version — never copy local workspace paths):
  - **Set image `mediaType` explicitly on `publish_files`**: Always pass the exact raster MIME type (`image/png`, `image/jpeg`, `image/webp`, `image/gif`, `image/avif`) when publishing images. Files stored as `application/octet-stream` will not decode as inline images in `<img>` (`?thumbnail=1` refuses non-image types). To fix a mistyped file or update an image without breaking links, republish a new version in place passing `fileId` + `baseVersionId` — unpinned `file:<fileId>` Space references resolve to the new version automatically.
  - **A2UI**: `Image.url`, `Gallery.images[].url` / `link`, `Links.links[].url` / `image`, and `Markdown` (`![alt](file:<fileId>)` and `[label](file:<fileId>)`).
  - **Canvas**: Prefer resolving images explicitly in JS via `await window.rei.getFileUrl("file:<fileId>")` (assign the returned `blob:` URL to `img.src` with proper loading/error handling — more reliable than relying only on static string rewriting, especially when driven by `dataModel`), `<a href="file:<fileId>">` / `window.rei.openLink("file:<fileId>")` for opening Library preview, and `<img src="file:<fileId>">` for simple static markup (auto-hydrated in live Canvas, `space_preview`, and HTML export).

## Editing & Linking

- Always read the Space first (`space_read`) to inspect its current `dataModel` and obtain `baseRevision`.
- Prefer `dataOps` (`set`, `toggle`, `append`, `remove`) over replacing `components`, `canvasHtml`, or the whole `dataModel`.
- Link to Spaces in replies and Knowledge pages with `[Space title](space:<spaceId>)`.
- Link related Knowledge pages inside a Space with `PageEmbed` or `[text](page:<pageId>)`.
