# Code mode

Code mode lets the agent do multi-step work in one model turn. Instead of calling a tool, reading the result, and calling the next, the model writes a short JavaScript **script**. The script calls tools as `await tools.<name>(args)`, loops and filters in a sandbox, and prints only what the model needs. Only that output goes back into the conversation.

Code mode is **always on**. Every conversation is offered `codemode` as one more core tool next to its direct tools; it adds an option and removes none. There is no per-agent or installation switch to turn it off.

**Connector tools and prompt cache.** Connector tools stay deferred and are normally called from a `codemode` script as `tools.<name>(args)` without being loaded into the model's top-level tool list. `search_capabilities` finds and describes connector tools and returns them as code-mode suggestions instead of adding them to the offered tools; the advertised tool list and system-prompt prefix therefore stay stable as a task discovers more of a connector. This avoids invalidating the provider prompt cache when a multi-tool connector task loads one tool and then its siblings. An exact `load` of a connector tool still offers it directly for a caller that needs a direct top-level call, which changes the offered tools and can invalidate a provider prompt cache.

Not part of code mode: a mode where the model is offered *only* `codemode`, `models.*` inside scripts, letting users write or run scripts by hand, and remote sandboxes.

## What a script is

- The model passes the source as `code`. The sandbox is QuickJS (WebAssembly) in a worker thread, provided by Pi (`pi-durable/codemode`). A script can only call the tools it is given: no network, files, timers or modules of its own.
- Each `tools.x(args)` is a **nested call**: an ordinary tool call with its own policy decision, approval, taint, binding, Trace step and output limits. A script is never a way around policy.
- A script's own call is `read_internal` and never asks. Its calls are what ask.
- `console.log` is the script's output. The model may end with a value too; Pi formats it.
- A script survives a restart. Pi journals its calls; after the restart the script replays, finished calls are not run again, and a call that was parked is picked up again.
- The model may start the script with `// @options: {"timeout_ms": 5000}` to **lower** its deadline. It cannot raise it.

## Who may call what

Every built-in tool names its callers explicitly (`apps/server/src/pi/callers.ts`); a test fails for a tool with none, so a new tool is always a decision.

**Model only.** A script that names one gets a "does not exist" error, and the tool is not listed by `searchTools()` or `describeTool()`.

| Tools | Why |
| --- | --- |
| `codemode` | A script does not start scripts. |
| `search_capabilities`, `use_skill` | They change what the model is offered or loaded; a script has no context to load into. |
| `show_surface`, `update_surface`, `browser_takeover` | They open UI or wait on the user. |
| `start_session`, `message_session`, `cancel_session`, `dismiss_event`, `report`, `ring` | They start or steer sessions, report back to a parent, dismiss events, or ring the user's devices. |
| `create_trigger`, `update_trigger`, `delete_trigger` | They change scheduled and event-driven runs. |
| `save_skill`, `create_plugin`, `update_plugin` | They change skills and plugins. |
| `video_read` | Returns extracted video frames and hidden audio slice markers directly for the model's multimodal perception. |

**Model and scripts.** Everything else, grouped in the script's `tools` object by namespace:

| Namespace | Tools |
| --- | --- |
| `clock` | `current_datetime` |
| `location` | `get_location` |
| `memory` | memory and history search and edit tools (`search_history`, `history_context`, `memory_add`, `memory_confirm`, …) |
| `knowledge` | `knowledge_search`, `knowledge_read` and the page-writing tools |
| `library` | `search_library`, `read_library_file`, `publish_files` and the other library tools |
| `web` | `web_search`, `web_fetch` |
| `browser` | the browser tools, except `browser_takeover` (`browser_upload` stays callable) |
| `sandbox` | `bash` and the file tools |
| `sessions` | `read_chat` and the read-only session tools |
| `skills`, `plugins`, `triggers` | the list and read tools |
| `<connector slug>` | each connector's tools, in its own namespace (`notes`, `calendar`, …); a connector still connecting is listed as pending and calls into it wait up to a minute for its tools |
| `demo` | the demo connector's tools (only where it is turned on) |

A script cannot see a connector tool—or its connector namespace, including a pending one—that its conversation's agent may not use. Such tools and namespaces are filtered out of what the script sees, not only blocked when called (call-time blocking stays as the second line).

**What the model sees about tools.** The `codemode` prompt section lists each namespace on one line (`- <namespace>: <description>`), then the names of other tools scripts can call; it spends no prompt tokens on TypeScript declarations by default (`REI_CODEMODE_INLINE_BUDGET=0`). Tools are looked up with `api(...)`: a namespace (`api("sandbox")` shows signatures, or its tool names when it is large), a tool by name in any spelling (`api("bash")`, `api("sandbox.bash")`), or a search (`api({ query: "read a web page" })`). `searchTools()` and `describeTool()` also work, as does `describeNamespace()`. Deferred tools (browser, plugins, triggers, connectors) can be called without loading; policy applies to the call either way. The optional `_activity` label is left out of the declarations. The tools still accept it.

Tool access in scripts matches names in any case or punctuation as well: `tools.Bash` calls `bash`, and `tools.notes.search_notes()` and `tools.notes__search_notes()` call the same connector tool. A pending connector's `tools.<slug>.<tool>()` call waits for its registration (up to 60 seconds) instead of failing at once; if the connector never connects, the call fails as `tool_unavailable`.

## Results scripts can use

Tools with a structured output schema give a script an object, not prose. Everything else resolves to its bounded text.

| Tool | A script gets |
| --- | --- |
| `current_datetime` | `{ iso, utc, date, time, weekday, timeZone, utcOffset, timeZoneSource, epochMs }` |
| `get_location` | `{ latitude, longitude, accuracyMeters, precision, capturedAt }` |
| `search_history` | `{ hits: [...], note }` |
| `history_context` | `{ sessionId, title, messages: [...] }` |
| `knowledge_search` | `{ hits: [...], note? }` |
| `knowledge_read` | the page: `text`, `outline`, `tags`, `children`, … |
| `search_library`, `read_library_file` | objects with the file fields |
| `read_chat` | the same JSON the text holds |
| `web_search` | `{ query, provider, results: [{ title, url, snippet }], answer? }` |
| `web_fetch` | `{ url, title, text, truncated, pageContentId, … }` |
| a connector tool whose server declares an `outputSchema` | the server's `structuredContent` |

An error rejects with its text; there is no value on error. A connector's `outputSchema` is used only when it is an object schema of at most 16,000 bytes that compiles; a result that does not match it is an `invalid_structured_output` error. The gateway redacts secrets inside structured content as it does in the text.

## Approvals inside a script

A nested call that needs approval takes the same path as a direct call: it gets a card, and the call **parks**. The script waits on that call's promise; it does not run again.

- **Approve:** the call runs once and the script goes on.
- **Deny:** the call rejects in the script with the denial text ("Approval #N was denied…"). The script can catch it or fail.
- **No repeats:** calls the script already made, such as an earlier write, are never run again. This holds across a restart: the replaying script reattaches to the parked call, with one approval row.
- **Restart while parked:** the approval is still pending after the restart, and approving it runs the call once.
- **The wait does not use up the deadline.** The script's clock stands still while every call it waits for is parked on a person: an approval, or a browser the user controls. It runs while the script computes or also waits for another call. The card itself expires after a day, like any approval, and the call then rejects in the script.
- **Script ends first:** when the deadline passes on other work, or the user presses Stop, the script ends, its parked calls are aborted, and their approvals are withdrawn with "the script that asked for this ended" (`cancelReason: "script_ended"`). The model is told, and can run the script again after the user decides.
- **Trigger sessions.** A nested call that needs approval is blocked at once with the approval number. The script fails immediately.

Not built: one card for several nested approvals of the same script. Each call has its own card and the usual grant lengths.

## Limits

| What | Limit |
| --- | --- |
| Deadline (tool waits included, waits for a person not) | 10 minutes; a script can lower it |
| VM heap | 128 MiB |
| Scripts at once, per server (those waiting for a person not counted) | 4 |
| Output | Pi's `max_output_tokens` handling; longer output is cut and saved to a temporary file |

A script over a limit fails with a clear error and leaves no worker running: `Execution timed out` for the deadline, `out of memory` for the heap, `Too many scripts are running; try again shortly.` for the concurrency limit.

Known limits:

- A script waiting on a card keeps its VM until the card is decided (about 9 MiB per waiting script), but not its place among the four. It goes on as soon as the card is decided, so for a while more than four scripts can run. Parking the `codemode` call itself would free the VM too; it is an upstream change.
- Pi's durable path takes a deadline only from the script's own `@options` line, and its timer cannot pause, so Rei keeps the script's time itself (`ScriptClock` in `apps/server/src/pi/codemode.ts`). A restart gives the replaying attempt a fresh deadline. The exception is a script that set its own `timeout_ms`: Pi stores that as a point in time, so after a restart the time spent waiting on a card counts.
- Connector calls ask for approval even under YOLO, so a script that calls a connector parks on a card.

## Configuration

These are server environment variables. `REI_CODEMODE_TIMEOUT_MS`, `REI_CODEMODE_MEMORY_BYTES` and `REI_CODEMODE_MAX_WORKERS` are read by `apps/server/src/node/config.ts`; the compose files pass `REI_CODEMODE_INLINE_BUDGET` through and leave the others to the image defaults.

| Variable | Default | Meaning |
| --- | --- | --- |
| `REI_CODEMODE_TIMEOUT_MS` | `600000` | Deadline for a whole script, tool waits included and waits for a person not. |
| `REI_CODEMODE_MEMORY_BYTES` | `134217728` | Heap of the script's VM. |
| `REI_CODEMODE_MAX_WORKERS` | `4` | Scripts running at once, those waiting for a person not counted. |
| `REI_CODEMODE_INLINE_BUDGET` | `0` | Tokens the `codemode` section may spend on tool declarations. `0` lists none, and scripts find tools with `api()` or `searchTools()`. |

Code mode is always on; its limits are server configuration. The control image must keep `quickjs-wasi` and the engine's worker file; its build checks both.

## Untrusted output

When any nested call in a script was a `read_external` tool (the web, a connector read), the script's output is wrapped before the model sees it: a line naming the source tools, then `<<<page-content id=X>>>` … `<<<end page-content id=X>>>`. The id appears nowhere in the output. The session is tainted from the nested reads, as for direct calls. A failed read counts too, since its error can quote what it read. The `untrusted_content` note lists "the output of scripts that read outside content". A script that read only internal tools is not wrapped.

The temporary file Pi writes for long output holds the raw text, unwrapped. No model tool reads it today; one that does must treat it as outside content.

## What the Trace and the chat show

- **Trace.** The `codemode` step's input is the code; its output is what the model got. Nested steps carry `parentStepId`, are listed after their script, and share its run, so paging never splits them. The script's own step lists its calls (`tool.script.calls`). `RunTrace.totals.toolCalls` counts nested calls plus the script. The context breakdown shows one tool call and one result for a script, since nested outputs never enter the model's context.
- **Chat.** One row per script, with the model's `_activity` or "Ran a script", and "· N calls". Full mode shows the calls under it; Simple mode shows only the row. A nested approval card waits at the end of the chat, sits under its script's row once decided, and says "Asked by a script". Inspect shows the code with line numbers, the output and the call list. See [tool-activity.md](tool-activity.md#scripts-code-mode).

## Evidence

- Eval: `apps/server/eval/codemode/RESULTS.md`. Ten scenarios, real model through the local stack. Success was 10/10 with Code mode off and 10/10 on. On the multi-step scenarios turns went from 25 to 26 and prompt tokens rose 17%, because the model already issues parallel tool calls and a script saves no round trip; each model call carries about 2,150 more tokens with the section. Wall time fell 29% and output tokens about half. The budget sweep (0, 1500, 3000) passed 10/10 at each. Under Pi 1.10 the section is compact at every budget (435 estimated tokens in the faux harness) because offered tools get one summary line and namespaces are listed one line each; `REI_CODEMODE_INLINE_BUDGET` now defaults to Pi's `0`, with `api()` for lookups. This evaluation ran while code mode was an opt-in setting; code mode is now always on.
- Scenario tests: `apps/server/test/codemode*.test.ts`, `apps/web/src/components/ToolActivity.script.test.tsx`, and `tests/e2e/code-mode.test.ts` (a real server process: a script, a nested approval, a restart while parked).
