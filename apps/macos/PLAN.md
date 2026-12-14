# Rei for Mac · Design and delivery plan

**Goal** — Make Rei feel like one calm, capable Mac app from the first conversation through the most complex settings. A person should be able to connect an account, inspect a run, or edit a Space without knowing how Rei’s API works.

This is a proposed delivery plan. The [README](README.md) describes the current build and its limitations.

## 1. Choose the experience first

Keep the existing Mac window, account handling, streaming client and file integration. Use SwiftUI, AppKit or shared web components where each produces the best experience. Start with three working examples before committing to a wider migration.

| Example | What a person should experience | First implementation to try |
| --- | --- | --- |
| Chat with an approval | Read the response, understand the request, decide once and return to the same reading position | Refine the existing conversation, composer and inspector |
| Connect a provider | Choose an account, authenticate, verify a model and send a first message without copying identifiers | A purpose-built Mac editor using the existing API client |
| Open a custom Canvas | Interact with the original document, change data and see it persist after reopening | An isolated WebKit document inside the Space viewer |

Capture each example at laptop and compact widths in both appearances. Compare with Rei web using the same fixture data. If a shared web editor already handles a complex task better, try it inside the same Mac frame. Evaluate keyboard access, text selection, resizing, responsiveness, accessibility, offline recovery and maintenance cost. Choose the simplest implementation that passes. Avoid duplicate sidebars, toolbars, back buttons and sign-ins. Keep one implementation of each workflow after the comparison.

## 2. Establish the visual direction

Use [Engawa](../../DESIGN.md) for identity and content. Follow Apple’s [Mac interaction guidance](https://developer.apple.com/design/human-interface-guidelines/designing-for-macos), [materials guidance](https://developer.apple.com/design/human-interface-guidelines/materials) and [accessibility guidance](https://developer.apple.com/design/human-interface-guidelines/accessibility) for the window, controls and input.

- **Reading** — Use the warm canvas, primary ink and restrained taupe accent. Start with 16 pt conversation text, 12–14 pt metadata and 24–32 pt document titles. Respect text scaling and CJK line breaks. Aim for about 65–80 Latin characters per line on wide screens. Let tables, code and visualizations use more width.
- **Glass** — Use system materials for the sidebar, toolbar and floating composer. Keep text, tables, forms and messages on quiet solid surfaces. Avoid stacked glass, heavy shadows and decorative blur. Preserve contrast with Reduce Transparency, Increase Contrast and older macOS versions.
- **Hierarchy** — Keep one compact header and one primary action per task. Group related fields with spacing and separators. Reserve cards for distinct objects. Use the Rei portrait and wordmark at sign-in and in navigation.
- **Meaning** — Use ochre for waiting, a neutral checkmark for completion and red for errors or destructive actions. Pair color with text or symbols. Give icon controls accessible names, help text and visible focus.
- **Motion** — Preserve scroll position during streaming. Animate changes of context only when useful. Respect Reduce Motion. Never delay a result for a transition.

Keep semantic colors, spacing, typography, focus and status styles in one documented set of tokens. Match shared web content to the same roles and appearance. Check visual examples side by side whenever tokens change.

### Window behavior

| Window | Expected layout |
| --- | --- |
| 1440 × 900 | Sidebar, centered conversation and optional trailing inspector. Preserve reading width as the window grows. |
| 1280 × 800 | Default laptop check. Collapse the inspector into a sheet when opening it would squeeze the conversation. |
| 1080 × 740 | Current launch size. Keep the composer, main action and active selection visible. Move secondary actions into a menu. |
| 740 × 510 | Current minimum. Use a single working pane with a sidebar toggle. Scroll form content while keeping Save and Cancel reachable. |

Use available space to choose transitions. Resizing must preserve selections, unsaved edits, keyboard focus and scroll anchors. Verify intermediate sizes by dragging the window continuously.

## 3. Replace generic forms by workflow

Keep the OpenAPI catalog for contract checks, validation and internal diagnostics. Track every existing operation against a user task, an internal transport responsibility or an explicit exclusion. Keep an existing action reachable until its replacement passes. Move **All tools** into developer settings after coverage is verified.

| Delivery order | Experience to build | Acceptance example |
| --- | --- | --- |
| Providers, models and connectors | Searchable accounts, guided sign-in, connection test, capability labels, model selection and fallback ordering | Recover from a cancelled sign-in, connect successfully, select a model and verify the choice after relaunch |
| Agents, skills and plugins | List and detail editors, identity preview, tool access, install review, updates and removal | Inspect what an extension can access, install it and enable it for one agent |
| Triggers and activity | Plain-language schedule summary, time zone, next runs, pause, run history and failure details | Edit a weekly trigger across a daylight-saving transition and verify the server’s next run |
| Permissions and devices | Group by agent, tool and scope. Show expiry, affected access and revocation | Approve once, verify the next request asks again, then revoke a longer grant |
| Memory, Knowledge and Library | Search, revision comparisons, conflict recovery, previews, version history and Trash | Recover a previous revision without overwriting a newer edit silently |
| Usage, runtime, imports and backups | Filterable charts with accessible values, grouped settings, import preview and restore review | Explain what will change before restoring a disposable backup and verify the resulting data |

Use named pickers with search, inline errors and safe defaults. Distinguish an omitted setting from an explicit reset. Keep edits through tab changes and failed saves. Confirm irreversible actions with the item name and consequence. Use full-width tabs for complex editors and a short step sequence for setup. Keep advanced details one level deeper.

## 4. Make Canvas interactive

Keep structured A2UI surfaces in the existing renderer where they work well. Use an isolated WKWebView for user-authored HTML, CSS and JavaScript. The Mac app owns the document title, navigation, loading, recovery and permissions.

1. Compare the server’s Canvas response and the [web Canvas bridge](../web/src/components/SpaceCanvasView.tsx). Prototype a trusted local host containing an isolated document. Verify authentication, origin and content policy compatibility before enabling scripts. Keep server credentials outside document JavaScript.
2. Use a separate ephemeral data store and a narrow message interface. Bind requests to the active Space, document instance and revision. Validate the sender, operation, payload and file reference. Deny arbitrary network, filesystem and native API access. Respect the Space’s approved external resource policy.
3. Support readiness, appearance, sizing, errors, links, scoped Library files, mutations and actions. Preserve the running document when data changes. Reload on source or permission changes. Keep archived Spaces read-only.
4. Preserve the current text and structured-data view for unsupported content, failed loads and recovery. Offer Retry and source inspection. Keep unsaved work visible when another client changes the revision.
5. Test an offline interactive chart, a board edit, an approved external dependency, a file-backed document and a failed script. Verify stale messages, unauthorized file requests and disallowed navigation are rejected. Verify a document crash leaves chat usable.

If the prototype cannot preserve the server’s isolation rules, keep the fallback active and document the smallest server change needed. Any Rei server or web changes belong in a separate Rei worktree off current origin/main.

## 5. Finish the Mac experience

- **Chat and documents** — Compare Markdown, diagrams, math, tables, images, citations, copy and selection against shared fixtures. Keep completed traces collapsed. Verify that reading a chat preserves history order. Test long multilingual conversations and interrupted streams.
- **Mac conventions** — Support keyboard traversal, standard shortcuts, contextual menus, drag and drop, Quick Look, undo where meaningful and window restoration. Test input methods and VoiceOver across embedded content. Add optional command search or extra windows only after core workflows pass.
- **Connected services** — Exercise provider and connector sign-in, embedding configuration and real browser takeover with a test gateway. Verify cancellation, expired credentials and reconnect. Keep gateway errors actionable.
- **Distribution** — Test signed passkeys with a matching associated domain. Verify local alerts separately from remote delivery. Track server APNs delivery as a separate dependency. Sign and notarize a release candidate before distribution.

## 6. Release checks

Use a workflow checklist with columns for task, reference behavior, Mac implementation, test fixture, result and evidence. Record **passed**, **failed**, **blocked** or **untested**. A successful API request alone does not establish that a workflow is usable.

- [ ] Record baseline screenshots and task steps for the three examples. Review them again after implementation.
- [ ] At all four window sizes, check light and dark mode, long names, CJK content, empty results, loading, waiting, failure, offline recovery and permission denial. No clipped primary controls or page-wide horizontal scrolling.
- [ ] Complete each core task using only the keyboard. Check VoiceOver reading order, focus restoration, increased contrast, reduced motion and reduced transparency.
- [ ] Test opening a long chat, streaming while scrolling, switching conversations and resizing a live Canvas. Record timings and memory use on the same Mac before and after. Investigate regressions and retained documents.
- [ ] Run contract checks, disposable server tests, browser fixtures and automated UI journeys. Repeat connected workflows against a test gateway and a signed build. Record any unavailable service explicitly.
- [ ] Verify the packaged app on Apple Silicon and Intel where supported. Confirm sign-out clears local access and reopening restores only the intended account and window state.
- [ ] Publish the workflow results and remaining limitations with the build. Claim feature parity only when all in-scope workflows have passed.

**[First milestone and follow-up tasks](TASKS.md)** — Deliver the three working examples, a small visual reference sheet in both appearances, a workflow checklist and a recorded decision on component reuse. Use those results to sequence the remaining editors and release work.
