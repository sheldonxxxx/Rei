# Design

The rules for how Rei's web app looks and behaves, and the chat layout its Mac and Android apps share. Follow them when adding or changing UI. Where a rule has a longer home, it links there: motion is in [docs/motion.md](docs/motion.md) and the words used in the app are in [GLOSSARY.md](GLOSSARY.md).

## Engawa · 縁側

Engawa is Rei's visual language. Give conversation and long-form reading a warm, quiet canvas. Use tonal steps to set the navigation, content and Inspector apart. Give cards space and reserve elevation for floating elements. Use Rei’s monochrome cut-paper portrait with the wordmark in navigation and sign-in.

### Sumi & Warm Taupe

| Role | Light | Dark |
| --- | --- | --- |
| Canvas | `#f7f5f1` | `#1c1a19` |
| Sidebar and inset surfaces | `#eeeae5` | `#242120` |
| Cards and panels | `#fffefc` | `#302c29` |
| Primary text | `#292725` | `#eee9e2` |
| Supporting text | `#716b65` | `#b3aaa1` |
| Selected background | `#ded7cf` | `#544b45` |
| Primary accent and focus | `#736052` | `#ae9680` |
| Waiting and approval | `#927147` | `#c3a57b` |
| Borders and dividers | `#dcd6ce` | `#49423d` |
| Error and destructive actions | `#a93636` | `#ed998f` |

Keep the main surfaces neutral and use taupe sparingly for actions and focus. Give selected rows the selected background and a visible outline. Mark completed work with a neutral checkmark. Use ochre for work that needs attention. Use the stronger supporting color on inset and selected surfaces, and use `attention-text` for readable ochre labels. Reserve low-contrast borders for separators and use `control-border` for fields, checkboxes, radio buttons and switches.

Keep 16 px for conversation and reading, 12–14 px for metadata, compact bar-sized headings in `WorkspaceHeader`, and 24–32 px titles for document views (such as a Knowledge page). Use the system sans stack with CJK fallbacks. Apply tabular figures to counts, durations and numeric data. Use subtle separators for grouping and the stronger control border where an editable field needs a visible edge.

## Principles

- **Simple by default, inspectable on demand.** Simple mode is clean and quiet. Detail mode shows everything needed to trace what an agent did and why. Never make the simple view carry detail-mode clutter.
- **Less friction, not fewer features.** Cut steps, clicks, prompts and setup. Do not remove a capability to make the screen look simpler; move it, default it, or put it one level down.
- **Show state, don't hide it.** Loading, waiting for you, failed and empty each get a visible, plain-language state.

## Buttons

- **Prefer an icon to text.** A button is an icon button (`IconButton`, always `ghost` + `icon-sm` with a 44 px phone tap target) unless an icon cannot say it clearly. Use a text label only for a primary call to action, a dialog confirm (for example "Fork into a new chat"), or an action whose icon would be ambiguous.
- **Every icon button uses `IconButton` and a tooltip.** Pass a required `label` (`aria-label`) so `IconButton` wraps `<Button>` inside `<Tip>` without clobbering trigger `data-state`. A single `TooltipProvider` is mounted in `main.tsx`. Never use HTML `title=` on controls (`<iframe>` is the only exception); status info needs visible text or `InfoTip`.
- **Consistent navigation & create actions.** Use `BackButton` everywhere, including Settings (`PageShell`). Put the primary create action last at the right of the header as a pill button (`+ New X`, hiding its text label on phones; use a `New` menu only where several kinds exist, as in Library).
- **Icons come from `components/Icon.tsx`.** Add new glyphs there instead of importing an icon library directly. Use the fixed `size` scale (`"xs" | "sm" | "md" | "lg"` for `12 / 14 / 16 / 20` px, default `"md"`). Inside `components/primitives/`, omit `size` so primitive CSS sizes the icon.
- **Toggles show their state.** A toggle icon button sets `aria-expanded` or `aria-pressed` and changes variant when on.
- **One placement per action.** Do not repeat the same action on every card or row. Put per-item actions in the item's detail view or menu, and keep list items quiet. The Library file modal is the example: info, history, download and delete are icons in its header; the cards carry none of them.
- **Destructive means recoverable first.** The default delete moves the item to Trash. Permanent deletion needs a confirmation that says what will be lost and that it cannot be undone.

## Controls and layout

- **Reuse the primitives and shared wrappers.** Build forms and controls from `apps/web/src/components/primitives/` (use `NativeSelect`, `Input`, `Textarea`, `Button`), `RowButton` for selectable list rows, `InlineEditTitle` for editable bar titles, and `InlineAlert` (`tone="error" | "attention"`, optional `"Try again"` action) for inline feedback. Never hand-style raw `<select>`, `<textarea>`, or text `<input>`.
- **Workspace headers use `WorkspaceHeader`.** One compact `min-h-14 border-b` bar holding `back` (`BackButton`), bar `title`, `meta`, `toolbar` (`SearchField` at `h-8` + `FilterButton` with removable `FilterChips`), and `actions` (`+ New X` last). Rows wrap on narrow screens without horizontal overflow.
- **Modals use `Modal` or `CompactModal`.**
  - `Modal` is a fixed `min(60rem,92vw) × min(46rem,88dvh)` window from `768px` up and a full-height sheet on phones, with optional `nav` rail, `variant="viewer"` full-bleed mode, top-right Close (`Close · Esc`), divider footer, and `busy` blocking dismissal.
  - `CompactModal` (`md:max-w-md` wide, bottom sheet on phones) handles `ConfirmDialog` confirmations and one-field prompts.
  - Never mount `DialogContent` / `AlertDialogContent` directly outside `Modal.tsx` and `primitives/`, and never pass `max-w-*` width classes onto modals.
- **Corners.** Cards, panels, rows, inputs, and alerts use `rounded-2xl`; pills, chips, avatars, and icon buttons use `rounded-3xl` or `rounded-full`. Do not introduce other corner radius tokens outside intentional inline text highlights.
- **Spacing is consistent inside a group.** Items in a stack or toolbar use the same gap (`gap-2` for blocks of content, `gap-1.5` for tight control rows). A heading sits close to what it labels and further from the section above.

## Conversation

- **Messages sit in containers.** Your messages are right-aligned in a `bg-user-bubble` bubble (`secondary` on the canvas: `#eeeae5` light / `#302c29` dark; stepped up to `#eeeae5` light / `#49423d` dark on cards and floating panels so dark-mode bubbles stay distinct from `card`). The assistant's replies are left-aligned in a `bg-muted` bubble with the same uniform 18px (`rounded-2xl`) corners on all four sides. This holds in the full chat and in the expanded floating assistant; the compact peek card is the only place a reply appears without one.
- **The last paragraph in a bubble has no bottom margin.**
- **Tool activity is a quiet row, not a wall of text.** Detail shows the call. The simple view shows one line that says what was done.
- Blocks of code and tool calls stack with a visible gap and keep their own scroll.
- **Place each surface inline with its reply.** It sits inline where the agent placed it, changes in place, and shows a state label only when it is not idle. Its revisions and actions belong in Full mode's Inspector. See [docs/surfaces.md](docs/surfaces.md).

### One chat on every client

The web chat is the reference. The Mac and Android apps draw the same conversation with native controls, so a chat looks and reads the same wherever it is opened. Change the layout here first, then in all three clients.

| Part | Rule |
| --- | --- |
| Column | 760 wide at most, centered. 24 between rows (22 on phones), with 12 more above each of your messages after the first. |
| Your message | Right, `secondary` fill on canvas (`#eeeae5` light / `#302c29` dark; stepped up to `#eeeae5` light / `#49423d` dark on a card or floating surface via `bg-user-bubble` on web, `Ink.mineOnCard` on macOS, `ReiTheme.colors.userBubbleOnCard` on Android), 18 corners on every side, 80% of the column and 576 at most (88% on phones). Plain text with links and mentions marked, and Show more for a long one. A quoted reply reference sits at the top of the bubble (subtle inset bar with leading accent stripe, author label, 2-line preview; tapping jumps to the original message). Skills and attachments sit inside it. |
| Reply | Left, `muted` fill, the same corners, as wide as its text needs. No avatar or name: the header already says who is talking. Each text part has its own bubble and Surfaces sit between them, outside. |
| Approval card | Waiting for an answer: always the last thing in the chat, below newer updates and messages. Once decided: where it was asked for, between the updates written before and after it. |
| Waiting | Three dots in a small reply bubble, read aloud as “Thinking”. |
| Under a message | Yours: version arrows, Reply, Edit, Copy. A reply: Finished time, then Copy, Reply and Branch (on their own row in the Android and Mac apps); Detail mode adds Fork and Inspect. Always visible on touch; on hover devices, shown on hover and on the latest reply. |
| Waiting messages | “Queued”, “Steering” or “Cancelled before running” under the bubble. A queued one offers Steer (in your own chats); a cancelled one offers Use as draft. |
| Activity | One quiet line per step and no card. “Worked for …” opens and closes a finished run. |
| Notices | Compaction and reset are centered between hairlines. A report is one slim line that opens. |
| Empty chat | The agent's portrait and one question, high in the column. |
| Composer | One bordered box on the card color: add, text, send on one line, a reply reference bar (with a clear button) and attachments above the text. Send becomes Stop while a reply runs, and a draft brings Send back beside or in place of Stop. |
| Under the composer | Right-aligned and quiet: model with effort, permissions, workspace, context ring. Android also rings the Chat options button with the context in use; Context usage is in its menu. |
| Jump to latest | One round button centered above the composer. |

Keep what belongs to the platform: menus, sheets, text selection, gestures and keyboard shortcuts stay native.

## Approvals and Inspect

- Give real permission requests an ochre edge and the heading “Approval needed.” Show the requesting agent, operation, destination when known and available scopes. Start with a one-time scope and explain when a broader grant can permit future actions. Make irreversible consequences explicit.
- **Show details** is available in Chat options and Settings. **Inspect** sits beside the chat on wide screens and opens as a sheet on phones. Keep the same run, surface and session labels at both widths.
- Keep ordinary Surfaces neutral. Put units and source context near the data, and preserve a text representation of charts. Wide tables scroll within their own region.

## Color, type and theme

- **Use theme tokens only** (`background`, `foreground`, `muted`, `secondary`, `primary`, `border`, `destructive`, `attention`, and the rest defined in `apps/web/src/index.css`). No hard-coded colors.
- **Dark mode follows `data-scheme` on `<html>`.** Never use a `.dark` class. Check any new UI in both schemes.
- `attention` marks something waiting for the user. `destructive` is for destructive actions and errors only.
- One sans family and one mono family. Mono is for code, tool calls, IDs and file contents.

## Motion

Follow [docs/motion.md](docs/motion.md). In short: motion says what happened, never delays information, never changes layout, and respects `prefers-reduced-motion`. Add an arrival with `data-enter`, never with ad-hoc durations.

## Accessibility

- Every control is reachable and operable by keyboard, with a visible focus ring.
- Icon-only controls have accessible names (see Buttons). Regions and dialogs have labels.
- Status changes that need attention use `role="status"` or `role="alert"`.
- Pair status colors with readable labels or accessible names. Check text at 4.5:1 and meaningful control edges and focus indicators at 3:1. Aim for 44 px targets for primary touch controls.

## Copy

- Plain words. Say what will happen ("The original stays as it is."), not what the system does.
- One phrase per action: use `"Try again"` for retries, `"Delete permanently"` for irreversible Trash purge, and `"Reset filters"` for clearing active filters.
- Use the terms in the glossary and keep each one identical everywhere (for example Knowledge, Memory review). The navigation names are Library, Knowledge and Background Activity; the recoverable bin is Trash.
- Empty states say what goes here and how it gets filled.

## Before calling UI work done

- Reuse an existing primitive or pattern before writing a new one.
- Add or update a focused test that finds the control by its accessible name.
- Look at it in a live browser, light and dark, wide and phone width, and record anything you could not check.
- Run `npm run check:ui` (included in `npm run check:static` and `npm run verify`) to ensure no disallowed controls, colors, radii, or direct modals were introduced.
- Run `npm run verify` (see [AGENTS.md](AGENTS.md)).
