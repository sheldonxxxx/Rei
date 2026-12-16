# Rei for macOS

A native SwiftUI client for Rei protocol 1. The server owns execution, history, permissions and workspace data. The app uses the Engawa palette in light and dark mode, standard Mac navigation and [Liquid Glass](https://developer.apple.com/documentation/SwiftUI/Applying-Liquid-Glass-to-custom-views) for floating controls on macOS 26 and later. On macOS 14 and 15 those controls use system material.

See the [design and delivery plan](PLAN.md) for proposed improvements and release checks.

## Run

Open Rei.xcodeproj with Xcode 26 or later and run the Rei scheme on My Mac. The app uses Swift 6, targets macOS 14 and has no third-party runtime dependencies. For a local release build, run these commands in `apps/macos`.

```sh
xcodebuild -project Rei.xcodeproj -scheme Rei -configuration Release -derivedDataPath .build/DerivedData build
open .build/DerivedData/Build/Products/Release/Rei.app
```

Enter the server's HTTPS origin and sign in using a password and optional authenticator code. First-time setup accepts a Rei setup code. HTTP is restricted to loopback. The API client rejects redirects. Device tokens are keyed by origin in Keychain. Sign-out removes the saved credential and attempts to revoke it on the server. Drafts live in memory. The sandbox allows outgoing connections and access to user-selected files.

## Workflows

| Area | Controls |
| --- | --- |
| Chat | Agent picker, Home, pinned conversations, filters, full history search, unread markers, rename, clear Home, delete and fork |
| Composer | Per-chat drafts, attachments, drag and drop, library picker, mentions, skills, profiles, queued messages, steering and cancellation |
| Transcript | Streaming replies, older messages, Markdown, copies, version switching, edit and resend, file previews and downloads |
| Inspector | Runs, expandable steps, context, skills, compaction and related sessions |
| Approvals and browser | Pending decisions, scopes and duration, session browser frames, takeover, navigation, pointer and keyboard input, dialogs and handback |
| Knowledge and memory | Read and edit pages, task lists, revision checks, memory changes and undo |
| Spaces | Native interactive surfaces, charts, maps, tables, forms, boards, paired chats, pins, feeds, access, revision tools, trash and restore |
| Activity and triggers | Background jobs, scheduled and event-driven triggers, manual runs and pause controls |
| Settings | Agents, providers, models, connectors, skills, plugins, runtime, embeddings, usage, devices, account, notifications, permissions and imports |

Use ⌘N for a new chat, ⌘O for files, ⌘Return to send, ⌘R to reconnect and ⌥⌘I for the inspector.

For provider and connector OAuth, open the sign-in link in the system browser. If the browser leaves a callback address, paste it into the same Mac sheet. Rei verifies the return state before forwarding the response to the server.

## Implementation and coverage

1. API.swift, Protocol.swift and Workspace.swift separate the global event stream from the active conversation. Stream gaps cause a fresh snapshot. A generation check discards updates from a previous conversation.
2. ChatWindow.swift, Composer.swift and Inspector.swift implement the conversation. Library.swift and Tools.swift host workspace sections and record actions. Surfaces.swift and Bindings.swift render declarative A2UI components and submit revision-aware interactions.
3. Settings includes **All tools**. Advanced operations use native forms built from Rei's published OpenAPI schemas. Some require protocol identifiers or structured inputs. The catalog is a contract check, not a count of individually tested workflows. Sign-in, streams, callbacks and other transport operations are handled separately or excluded from the tool list.
4. The native Canvas view shows the text fallback, HTML source and editable structured data. It does not run arbitrary HTML or JavaScript. Diagram fences display source. No Rei web UI is embedded.

The local build is ad hoc signed unless `Local.xcconfig` names a team (copy `Local.example.xcconfig`; a free personal team works, and the first build needs `-allowProvisioningUpdates` so Xcode can create the certificate). A team-signed build gets a Keychain access group (`Rei.team.entitlements`, with a provisioning profile Xcode makes) and keeps its sign-in in the data protection keychain, so macOS never asks for it; a sign-in an older build left in the login keychain moves over the first time it is read, which may ask once. An ad hoc build keeps the sign-in in the login keychain, which identifies the app by a hash of its binary, so macOS asks again after every rebuild. [Passkey setup](https://developer.apple.com/documentation/authenticationservices/supporting-passkeys) needs a signed app with Associated Domains and a matching server association. The default entitlements are domain-independent. Local alerts are opt-in while the app runs. Remote registration requires push signing entitlements. The inspected Rei server accepts APNs channel registration but lacks an APNs delivery adapter, so closed-app delivery is unavailable with that server.

## Rei Link

Settings → This Mac lends this Mac to Rei's agents ([ADR 0033](../../docs/adr/0033-devices-lend-tools-over-a-link-they-open.md), [Device link](../../docs/device-link.md)). The lending runs in **Rei Link**, a helper app embedded at `Rei.app/Contents/Library/LoginItems/Rei Link.app`: it runs outside the App Sandbox, keeps lending after Rei quits, holds the device link to the server, and shows a menu bar item while lending is on. Turning on **Quit Rei Link with Rei** in that pane closes the helper when Rei quits (and keeps it out of the login items); opening Rei again with lending on starts it again. ⌃⌥⌘. (changeable in the pane) or Stop Lending in its menu closes the link and turns every switch off. Rei opens Rei Link when lending is turned on; Rei Link then registers itself to open at login (`SMAppService.mainApp`), and when lending stops or this Mac signs out it unregisters and quits. macOS lets a sandboxed app register only sandboxed login items, which is why Rei Link does this itself. Its settings are in `~/Library/Application Support/Rei/link.json` (0600), and Rei reads and changes them over a Unix socket, `link.sock` in the shared app group folder, where each side checks the other's code signature before reading a byte.

Lending needs a **team-signed build**. The socket lives in the app group `<team>.org.rei`, both signature checks require the same team, and Rei Link reads the device credential from Rei's keychain access group. `Local.example.xcconfig` sets Rei Link's team entitlements (`REI_LINK_ENTITLEMENTS`); copy that line into an existing `Local.xcconfig`. An ad hoc build embeds Rei Link but never starts it, and the pane says lending needs a team-signed build.

To work on the link without Rei, the socket, the keychain or a login item, run a Debug build of Rei Link against a disposable loopback server: set `REI_LINK_DEV_SERVER` (for example `http://127.0.0.1:8799`) and `REI_LINK_DEV_TOKEN` (a native device credential from that server) and start `Rei Link.app/Contents/MacOS/Rei Link`. It lends at once and keeps its settings in a temporary file. Add `REI_LINK_DEV_BROWSER=1` to lend the browser too: Rei Link then logs a pairing code for the Rei extension (`apps/browser-extension`) and keeps the pairing in a temporary file, never in the Keychain. Add `REI_LINK_DEV_FOLDERS=1` to lend folders listed under `folders` in `$TMPDIR/rei-link-dev.json` (`sandboxNetwork`, `extraReadable`, and `buildCaches` come from the same file). Release builds ignore these variables. Local MCP servers come from the same temporary settings file (`$TMPDIR/rei-link-dev.json`, key `mcpServers`), and their environment values from `$TMPDIR/rei-link-dev-mcp.json` (`{ "<key>": { "NAME": "value" } }`) instead of the Keychain.

Folders and the device sandbox (This Mac → Folders, `ReiLink/EnvStreams.swift`, `ReiLink/SandboxProfile.swift`): the Xcode build phase `Scripts/bundle-pi-env.sh` verifies the pinned SHA-256 hashes in `Scripts/pi-env.sha256` against `node_modules/@earendil-works/pi-env/bin/`, builds a universal `arm64`/`x64` binary with `lipo` at `Rei Link.app/Contents/Helpers/pi-env`, and signs it with the app (`npm ci` at the repository root must be run first). For `env`, Rei Link generates a Seatbelt profile from the owner's settings and spawns `sandbox-exec -f <profile> pi-env serve --token <t>` in its own process group; for `env-outside`, it spawns `pi-env serve` without Seatbelt. Both streams close and terminate their process groups when lending stops or settings change.

Local MCP servers (This Mac → MCP servers, `ReiLink/McpServers.swift`): Rei Link starts the owner's stdio program when the server opens its `mcp:<key>` stream, in its own process group, with the login shell's `PATH` (read once at start) and only the environment the owner gave it, and relays its stdin and stdout as the stream. stderr goes to `~/Library/Logs/Rei/mcp-<key>.log`. It stops the program when the stream closes, after 10 minutes idle, when the server is turned off or changed, and when lending stops or Rei Link quits. The settings keep environment variable names only; Rei passes the values to Rei Link once over the socket, and Rei Link keeps them in the Keychain (service `org.rei.link.mcp`, one item per server key).

## Verification

The offline checks use the protocol fixtures and the published OpenAPI document in `packages/protocol`. From the repository root, `npm run check:macos` runs what CI runs: the catalog check, the offline checks and an ad hoc signed Debug build. Regenerate the bundled catalog with `python3 Tests/catalog.py` when the OpenAPI document changes, in the same pull request. To run the parts on their own, from this directory:

```sh
python3 Tests/catalog.py --check
sh Tests/check.sh
```

For integration tests use **only a disposable loopback server** with a fresh data directory, REI_MODEL_MODE=faux and execution disabled. Set REI_FAUX_PORT and REI_FAUX_SETUP from that instance and run `sh Tests/check.sh`. Omit REI_FAUX_SETUP on later runs. The script sets a predictable test password and changes server data. It exercises account setup, workspace reads, Knowledge, memory undo, Spaces, triggers, chat streaming, attachments, form delivery, cancellation, approval denial and token revocation. Gateway-dependent reads are reported as skipped if unavailable.

Run the browser fixture after `npm ci` at the repository root, which provides the ws package: `node apps/macos/Tests/browser-fixture.mjs`. In another terminal run these commands in `apps/macos`.

```sh
mkdir -p .build
swiftc -swift-version 6 Rei/API.swift Rei/Protocol.swift Shared/Value.swift Rei/Chat/BrowserView.swift Rei/Engawa.swift Tests/BrowserChecks.swift -o .build/browser-checks
.build/browser-checks
```

Stop both test servers afterwards. The fixture checks the socket handshake, control, input and dialog protocol. Real browser control, gateway provider flows, signed passkeys, push delivery and a full visual comparison of every advanced form require separate acceptance testing.
