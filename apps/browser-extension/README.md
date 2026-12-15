# Rei browser extension

Lets Rei's agents use the owner's own Chrome through Rei Link on the same Mac (ADR 0033). Owner-facing setup is in [docs/device-link.md](../../docs/device-link.md#your-browser-rei-for-mac); this page is for working on the extension.

## Shape

- Manifest V3, no remote code. Permissions: `debugger` (to drive a tab), `tabs` and `tabGroups` (Rei's tabs live in a muted, collapsed "Rei" group after pinned tabs), `downloads` (to report a file a Rei tab downloaded), `storage` (the pairing secret and persistent tab records), `webRequest` (observe-only network quiet timing), `notifications` (takeover and detach notices), `scripting` (the isolated Shadow DOM takeover card) and `alarms` (idle tab cleanup). Host permissions allow the observer listener and card injection on http/https pages, with no blocking.
- `src/background.ts` is the service worker. It renders the toolbar badge (`ON` connected/idle, `RUN` agent executing, `WAIT` active takeover), runs the idle-tab alarm, and forwards the card's **Continue** click. `src/connection.ts` holds the loopback socket to Rei Link: it tries `ws://127.0.0.1:47610–47619/extension` in turn, pairs once with the six-digit code Rei shows, then says hello with the stored secret, reconnecting with backoff, applying `tabPlacement` settings from `ready`/`settings` frames and pinging every 20 seconds so Chrome keeps the worker alive.
- `src/relay.ts` answers the link's `browser` channel (`tab.open`, `tab.close`, `tab.resize`, `tab.send`, `tab.adopt`, `tab.takeover`) with `chrome.debugger` on the tabs it opened or was lent, and reports their events, closes and downloads. It refuses any other tab, the sites the owner blocked, destructive browser-profile methods, restricted URL schemes and `Page.bringToFront` outside an active takeover; on detach it rejects mutating inflight commands at once, and after one safe reattach restores active domain enables and retries inflight read-only commands once. `src/groups.ts` places agent tabs in the muted/collapsed "Rei" group in the active window (or a separate window), positions it after pinned tabs, auto-collapses when the owner switches away, and expands/unmutes for takeover. `chrome.storage.local` records opened/lent tabs across worker restarts and `chrome.alarms` reaps idle opened tabs while sparing lent, pinned, ungrouped and takeover tabs. `src/handoff-notice.ts` shows the takeover notification and isolated Shadow DOM card; `src/debugging-bar-notice.ts` coalesces `canceled_by_user` detaches into one re-lending notice. It attributes `chrome.downloads` items by CDP guid/URL, referrer tab, active takeover or recent action with `chrome.storage.session` persistence; `chrome.downloads` and Rei Link's streaming path are the takeover/fallback path, while the server intercepts agent downloads before Chrome's download manager (real Chrome rejects `Browser/Page.setDownloadBehavior` under `chrome.debugger` with `"Not allowed"`). A defensive path pin still constrains any `setDownloadBehavior` command sent by the server.
- `src/net-quiet.ts` observes network activity only on agent-held tabs for 5s after a main-frame commit, ignoring images, fonts, stylesheets, websockets and requests open >1s, and emits `net.quiet` tab events for the server's document settle.
- `src/wire.ts` has the loopback frames. Rei Link checks the WebSocket handshake's `Origin` (only the paired extension's `chrome-extension://` id, or any extension while a code is open), then forwards calls and events unchanged (`apps/macos/ReiLink/BrowserRelay.swift`).
- `src/popup.ts` and `static/popup.html` are the toolbar popup: pairing, the state, **Lend this tab to Rei**, **Take back** and **Unpair**.

## Build and test

```sh
npm run build -w @rei/browser-extension      # dist/ (load unpacked) and dist/rei-extension.zip
npm run typecheck -w @rei/browser-extension
npx vitest run --project browser-extension
```

The tests run the relay, the connection and the service worker against a fake `chrome` API (`test/fake-chrome.ts`). `npm run verify` builds and tests the extension with the rest of the repository.

To try it end to end without a team-signed Rei, run a Debug Rei Link in development mode with `REI_LINK_DEV_BROWSER=1` (apps/macos/README.md) and load `dist/` unpacked: Rei Link logs the pairing code.
