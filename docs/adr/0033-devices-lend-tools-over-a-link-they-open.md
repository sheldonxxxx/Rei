# Devices lend tools over a link they open

Status: accepted (2026-12-15); amended the same day: the device browser now runs on a direct-CDP driver over the linked tabs without Playwright or `Runtime.enable` (spec §4.5, ticket 05).

The owner wants a Rei agent to work on their own computer the way a coding agent does: in folders they choose, reading and editing files and running commands, and using the browser they are signed in to and MCP servers that only run locally (stdio). Today the agent works in Rei's Linux sandbox, its browser is a Chromium of Rei's own (ADR 0022), and connectors are MCP servers the gateway reaches over streamable HTTP by URL. None of them reaches the owner's machine, and a laptop away from home has no address Rei can call.

A Rei server is usually reachable from the internet, so whatever it can reach on a device, someone who takes over the server can reach too. The owner's files, shell, logged-in browser and credentials are their identity. Consent therefore has to hold on the device, and what an agent's command can touch has to be bounded on the device, not only by Rei's approvals.

## Decisions

- **A device opens a link and lends tools over it.** A signed-in native client (a device, ADR 0011) opens one WebSocket to the server with its device credential and says what it offers when it connects: folders to work in, a browser, MCP servers. The server then sends calls and opens byte streams over that link. Calls still go from Rei to the device; only the connection starts on the device, so no inbound route, port or tunnel is needed.
- **The device decides what it lends.** Each capability is off until the owner turns it on in the client, and the client can refuse any call. It shows when Rei is acting (a menu-bar indicator on the Mac) and has a global shortcut that closes the link at once. Revoking the device on the server or in the client ends the link.
- **Presence is availability.** While a device is offline, its tools are unavailable with that reason. A call in flight when the link drops fails with a reason. Nothing falls back to another device or to the sandbox.
- **A chat can work in a folder on the device, with the same tools.** The owner adds folders on the device, and picks per chat where it works: Rei's sandbox or one added folder. In a device workspace the agent's `read`, `write`, `edit` and `bash` run on the device, with that folder as the working directory and the other added folders reachable. They run through pi-env, the execution daemon and `ExecutionEnv` client Rei already uses for its Linux sandbox over ssh; pi-env accepts any byte stream as its transport, so here its stream is a channel of the link and the daemon runs on the device. Library, attachments, skills and uploads that already go through the workspace's environment work on the device unchanged; skill files go to the device's temp folder, never into the owner's folder.
- **Device work is bounded by a sandbox on the device.** The daemon runs inside the operating system's sandbox (Seatbelt on macOS, as Codex CLI and Claude Code use there), with a profile the device builds from the owner's settings: writes only in added folders that are not read-only, the temp folder and build caches; reads only in system and toolchain locations, those folders and paths the owner adds; network off unless the owner turns it on for the device. Credentials and app data are never readable. A command that needs more (`git push`, a global install) can ask to run outside the sandbox: that runs as the owner, and asks in Strict and Standard.
- **Permissions follow what the sandbox bounds.** Reading in added folders is automatic and sets the private-data flag. Writing, editing and sandboxed commands ask in Strict and are automatic in Standard and YOLO. Commands outside the sandbox ask in Strict and Standard. Only the owner chooses a chat's workspace; the agent cannot move itself onto the device.
- **The owner's browser runs under Rei's own driver, directly over per-tab CDP.** A browser extension uses `chrome.debugger`, which speaks CDP inside the owner's own profile, and relays it through the client's link. For linked devices, the server drives those tabs directly through its `TabSource` without Playwright or `Runtime.enable`: snapshots come from the accessibility tree with scoped DOM lookups and cross-frame traversal, short-lived randomly named isolated worlds run page helpers, and page hooks are installed as init scripts. A routing driver sends each chat's window to the browser it was opened on. Refs, takeover, typing approvals, the private-data flag and the navigation guard apply unchanged. `browser_open` gains a target. Using a device browser asks once per chat in Strict and Standard. The agent works only in its own tab group and in tabs the owner hands over.
- **Uploads and downloads work in the owner's browser.** Uploads come from Library or the chat's workspace, as today. A file a page downloads is saved on the device as usual and copied into the chat's Library files. Rei's own browser still refuses downloads.
- **Local MCP servers become device connectors.** The client runs the stdio servers the owner chooses, outside the sandbox, and lends each one as a byte stream. The server holds these connectors itself, not the gateway: they carry no secret, and their transport ends at the server, which runs the MCP client. Connector profiles, chat grants, capability discovery and tool-definition binding apply as for any connector.
- **Device work runs outside the App Sandbox.** On the Mac, starting pi-env under Seatbelt, launching stdio servers and reading folders by path are not possible inside the App Sandbox. A helper app embedded in the client holds the link and does the device work; the sandboxed app stays the UI and settings. macOS lets a sandboxed app register only sandboxed login items, so the app opens the helper and the helper registers itself to open at login while lending is on. The two talk over a Unix socket in their shared app group folder, each checking the other's code signature, and the helper reads the device credential through the team keychain group, so these features need a team-signed build.
- **Screen control is out of scope.**

## Considered and not done

- **New file tools instead of the agent's own.** Separate list, read and search tools would teach the agent a second way to work with files and still leave out commands. pi-env gives the existing tools on the device with the semantics the sandbox has.
- **Running pi-env's own relay agent.** `pi-env agent` connects out to a third-party relay; Rei carries the same daemon over its own link instead.
- **No sandbox on the device, approvals only.** Every command would need an approval to be safe, which makes a coding loop unusable, and an approved command could still read credentials. Bounding the daemon lets Standard run without stopping.
- **Attaching to the owner's browser through its debug port.** Since Chrome 136, `--remote-debugging-port` is ignored for the default profile directory ([Chrome's announcement](https://developer.chrome.com/blog/remote-debugging-port)).
- **Keeping Playwright on the device browser path.** It would duplicate snapshots, refs and actions through a loopback relay and inject `Runtime.enable`, which strict risk engines detect; Rei's own container Chromium still uses the Playwright-based driver.
- **Safari through `safaridriver`.** Its sessions run without the owner's signed-in state, and Safari has no CDP.
- **Registering device MCP servers as URL connectors.** It works only while the gateway can reach the device, and leaves the device no say over each call.
- **Native messaging between the extension and the client.** It needs a host executable the browser launches, which the helper cannot be. The extension pairs once with the helper over a loopback socket instead.

## Consequences

- The server gains a device-link endpoint with byte streams, a link registry with presence, a device exec backend behind the existing workspace manager, a per-chat workspace binding, a direct-CDP browser driver per lending device (with a legacy loopback CDP relay for Playwright tests), a routing browser driver, and device connectors next to the gateway's.
- The protocol gains the link's messages, its byte-stream frames, the capability report and the session's workspace; the Mac app regenerates its operation catalog with it.
- The Mac app gains a helper that bundles pi-env, the Seatbelt profile, an extension, a This Mac settings pane, a folder chip in the composer, the menu-bar indicator and the shortcut. macOS asks once for each protected folder location the owner adds.
- What a compromised server can do on the device is bounded by what the owner turned on, by the device's sandbox for everything but approved commands, and by the link being open; the owner can close it from the device without reaching the server.

## Order of work

1. The link: endpoint, byte streams, capability report, presence, revocation, and the client's switches, indicator and shortcut.
2. Device workspaces: the exec backend and binding on the server; pi-env under Seatbelt, folders and the composer chip on the Mac.
3. The browser: the CDP relay, routing, downloads, the extension and its relay.
4. Local MCP: device connectors on the server, stdio servers on the Mac.

Steps 2, 3 and 4 can proceed in parallel once step 1 is in.
