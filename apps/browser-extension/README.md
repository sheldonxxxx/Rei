# Rei browser extension

Lets Rei's agents use the owner's own Chrome through Rei Link on the same Mac (ADR 0033). Owner-facing setup is in [docs/device-link.md](../../docs/device-link.md#your-browser-rei-for-mac); this page is for working on the extension.

## Shape

- Manifest V3, no remote code and no host permissions. Permissions: `debugger` (to drive a tab), `tabs` and `tabGroups` (Rei's tabs live in a "Rei" group), `downloads` (to report a file a Rei tab downloaded) and `storage` (the pairing secret).
- `src/background.ts` is the service worker. `src/connection.ts` holds the loopback socket to Rei Link: it tries `ws://127.0.0.1:47610–47619/extension` in turn, pairs once with the six-digit code Rei shows, then says hello with the stored secret, reconnecting with backoff and pinging every 20 seconds so Chrome keeps the worker alive.
- `src/relay.ts` answers the link's `browser` channel (`tab.open`, `tab.close`, `tab.resize`, `tab.send`, `tab.adopt`, `tab.takeover`) with `chrome.debugger` on the tabs it opened or was lent, and reports their events, closes and downloads. It refuses any other tab, the sites the owner blocked, destructive browser-profile methods, restricted URL schemes and `Page.bringToFront` outside an active takeover; on detach it rejects mutating inflight commands at once, and after one safe reattach restores active domain enables and retries inflight read-only commands once. It pins Chrome's download path to Rei Link's private staging folder, enables download events, and attributes downloads by CDP guid/URL, referrer tab, active takeover or recent action with `chrome.storage.session` persistence. Because Chrome's download behavior is profile-wide while a held tab is attached, a completed download in a non-Rei tab that lands in staging is reported as `download.orphan` so Rei Link can move it to `~/Downloads`, and the behavior resets when the last held tab releases.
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
