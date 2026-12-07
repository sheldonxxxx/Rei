---
name: rei-spaces
description: "Create and maintain persistent A2UI Spaces: layout patterns, clean data models, direct zero-LLM user mutations (rei:mutate), agent actions, and surgical updates. Load before creating or restructuring a Space."
---

# Spaces

A Space is a persistent, interactive A2UI v1.0 workspace that stays alive across chats. Users edit quick items directly in the UI with zero LLM calls, and steer deeper research or layout changes through the Space's paired chat or from any session via `@Space` mentions.

## Layout Patterns

- Prefer calm, spacious layouts built for ~960px desktop content width and phone screens.
- Group multi-section Spaces (e.g. a trip itinerary, packing list, and bookings) with top-level `Tabs` or `Steps` rather than cramming everything into a tall card wall.
- Use `Column` and `Row` for structure, `Card` to group a logical unit, and `Table`, `Timeline`, `Map`, `Gallery`, `Links`, `Chart`, `Markdown`, `Metric`, `Board`, and `PageEmbed` for rich content.
- Keep component ids readable and stable (`root`, `overview-tab`, `checklist-card`).

## Data Model & Direct Mutations (`rei:mutate`)

- Put all mutable state in `dataModel` and bind components with `{"@path": "/..."}` or template lists (`{"componentId": "...", "path": "/items"}`).
- Wire checkboxes (`CheckBox` bound to `{"@path": "/..."}` automatically mutates in Space mode) and quick-toggle/quick-add `Button`s to the reserved `rei:mutate` action so the UI updates instantly with zero model tokens:
  - Toggle a boolean: `{"event": {"name": "rei:mutate", "context": {"op": "toggle", "path": "/booked"}}}`
  - Append an item and clear a draft input: `{"event": {"name": "rei:mutate", "context": {"op": "append", "path": "/tasks", "value": {"title": {"@path": "/newTask"}, "done": false}, "clearPath": "/newTask"}}}`
  - Remove an item: `{"event": {"name": "rei:mutate", "context": {"op": "remove", "path": "/tasks/0"}}}`
- Wire reasoning buttons (e.g. "Suggest rainy-day alternatives", "Compare hotels") to descriptive named actions (e.g. `"replan_rain"`, `"compare_options"`) so clicking them sends a structured turn to the Space's paired chat.

## Editing & Linking

- Always read the Space first (`space_read`) to inspect its current `dataModel` and obtain `baseRevision`.
- Prefer `dataOps` (`set`, `toggle`, `append`, `remove`) over replacing `components` or the whole `dataModel`.
- Link to Spaces in replies and Knowledge pages with `[Space title](space:<spaceId>)`.
- Link related Knowledge pages inside a Space with `PageEmbed` or `[text](page:<pageId>)`.
