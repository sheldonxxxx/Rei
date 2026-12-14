# Rei for Mac follow-up tasks

Use the [design plan](PLAN.md) for visual standards and release checks. Check an item when its completion criteria pass. Link evidence in the table below. All entries start untested for this milestone.

## First milestone

- [ ] **01 · Capture the baseline.** Use disposable data for a long chat awaiting approval, a disconnected provider and an interactive Canvas. Record the steps and capture current Mac and web behavior at 1280 × 800 and 740 × 510 in light and dark mode. Label unavailable states and redact account details. Deliver a comparison sheet with the three most consequential usability issues.
- [ ] **02 · Polish chat and approvals.** Start with ChatWindow, Composer, Inspector and Engawa. Show who is asking, the operation, destination and one-time scope. Verify keyboard approval and denial in separate runs. Keep the reading position, draft and focus through streaming, resizing and opening the inspector.
- [ ] **03 · Replace the provider setup form.** Build a guided account picker, authentication, connection test and model selection. Cover cancellation and retry with fixtures. Verify a first message and restored selection after relaunch against a test gateway. Record the live check separately if the gateway is unavailable.
- [ ] **04 · Run an interactive Canvas.** Prototype an isolated WebKit document in the existing Space viewer. Verify a chart and a board move that survives reopening. Test theme changes, read-only mode, rejected file access, stale messages, script failure and recovery. Keep the text and data fallback available.
- [ ] **05 · Review the three results.** Repeat the baseline captures, then check the two intermediate window sizes in the plan. Include keyboard and VoiceOver walkthroughs. Record which components to reuse, which to revise and why. Resolve any lost edits, inaccessible actions or unsafe document access before expanding the pattern.

## Subsequent work

- [ ] **06 · Inventory remaining workflows.** Map each catalog operation to a user task, internal responsibility or explicit exclusion. Track missing Mac paths and keep existing actions available until replacements pass.
- [ ] **07 · Finish settings.** Apply the reviewed patterns to connectors and model fallback ordering, agents and extensions, schedules and activity, permissions and devices, usage, runtime, imports and backups. Use the acceptance examples in [section 3](PLAN.md#3-replace-generic-forms-by-workflow).
- [ ] **08 · Finish reading and workspace tools.** Check Markdown, diagrams, Knowledge conflicts, memory undo, Library versions, structured surfaces and Canvas against shared fixtures. Verify recovery from interrupted writes and reconnects.
- [ ] **09 · Validate connected services.** Exercise live OAuth, embeddings, real browser takeover and signed passkeys. Record local alerts and closed-app push separately. Closed-app push depends on server delivery support and signing.
- [ ] **10 · Verify the release candidate.** Complete [release checks](PLAN.md#6-release-checks), attach results and document outstanding limitations before distribution.

## First milestone evidence

| Task | Reference behavior | Mac implementation to evaluate | Fixture | Result | Evidence |
| --- | --- | --- | --- | --- | --- |
| 02 | Decide once and resume reading | Conversation and inspector | Long chat with pending approval | Untested | — |
| 03 | Connect without entering internal IDs | Guided provider editor | Cancel, retry and select a model | Untested | — |
| 03 live | Send and restore selection | Connected account | Test gateway | Untested | — |
| 04 | Interact and persist changes | Isolated Canvas viewer | Chart and board | Untested | — |
| 04 isolation | Reject unauthorized access and recover | Document bridge and fallback | Archived Space, stale request and failed script | Untested | — |
