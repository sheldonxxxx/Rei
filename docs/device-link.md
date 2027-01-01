# Device link

A signed-in native client can lend tools from its own machine to Rei's agents over one WebSocket it opens: folders a chat can work in, the owner's browser and local MCP servers. The decision and its reasons are in [ADR 0033](adr/0033-devices-lend-tools-over-a-link-they-open.md).

This page starts with the link protocol for client authors, then documents how the owner turns on and configures each lent capability in Rei for Mac ([Your browser](#your-browser-rei-for-mac), [Your folders](#your-folders-rei-for-mac) and [Your MCP servers](#your-mcp-servers-rei-for-mac)) and on a Linux machine with `rei-link` ([Rei Link for Linux](#rei-link-for-linux), [ADR 0035](adr/0035-a-linux-machine-lends-through-a-headless-link.md)).

## Connecting

`GET /api/devices/current/link` upgrades to a WebSocket.

- Send the device credential as `Authorization: Bearer <token>`. Only devices of a native kind (`macos`, `ios`, `android`, `windows`, `linux`, `cli`) can link. Cookies are not accepted, and a handshake that carries an `Origin` header is denied, so a web page cannot link.
- A rejected credential completes the handshake and closes with `4401`, so a client can tell "denied" from a network error.
- The server pings every 25 seconds and closes a link that has not answered for 60 seconds. That close cannot reach a device whose connection died silently, so a client should ping too and reconnect when no pong comes. Rei Link for Mac pings every 25 seconds, after the Mac wakes and when its network changes.
- One link per device: a new link closes the older one with `4409` once its `hello` arrives.
- Revoking the device, or signing it out, closes its link with `4410`. Stop reconnecting after `4401` or `4410` and ask the owner to sign in again.
- Each of these closes carries a fixed reason word: `denied` (4401), `replaced` (4409), `revoked` (4410). Some WebSocket clients do not report codes they do not know (Apple's `URLSessionWebSocketTask` among them), so read the reason when the code is missing.

Frames are capped at 64 MiB (a 25 MiB browser upload travels as base64 inside one CDP message). The schemas are in `packages/protocol/src/contract/device-link.ts`; the server checks every text frame against `DeviceToServerSchema` and closes the link with `1008` on one that does not match.

## Signing in without a screen

A native device that cannot show a sign-in page (a server, [Rei Link for Linux](#rei-link-for-linux)) signs in by code ([ADR 0035](adr/0035-a-linux-machine-lends-through-a-headless-link.md)). The owner approves it in a signed-in client; the credential goes only to the waiting device.

1. `POST /api/auth/device-codes` with `x-rei-client` naming a native kind and `{ deviceLabel? }` answers `{ deviceCode, userCode, expiresIn, interval }`. Show `userCode` (`XXXX-XXXX`) and tell the owner to approve it under **Settings → Devices → Approve a device**. Keep `deviceCode` secret: it is what the credential is handed to. At most five codes wait at a time; the sixth answers `rate_limited`.
2. Poll `POST /api/auth/device-codes/token` with `{ deviceCode }` every `interval` seconds. Until the owner decides it answers `authorization_pending`; polling faster answers `slow_down` (add 5 seconds to the interval). `denied` and `expired` end the sign-in: start again to retry.
3. Once approved, the poll answers the sign-in answer `{ ok, deviceId, token }`, once. Use `token` as the device credential.

A signed-in client reads a waiting device with `GET /api/auth/device-codes/{userCode}` (`{ label, kind, createdAt }`) and decides with `POST …/approve` (`{ label? }` renames it) or `POST …/deny`. Wrong codes count against one limit of five in 15 minutes. Codes live ten minutes, in the server's memory only.

The server reports `protocolVersion` 2 or later in `GET /api/health` when it has these routes. A device credential expires after 30 days without use; a device that stays linked longer should make an ordinary authenticated request (`GET /api/auth/state`) now and then to keep it alive.

## Messages

The first frame must be `hello`. The server answers `welcome`, and only then counts the device as linked.

From the device:

| Frame | Meaning |
| --- | --- |
| `{ type: "hello", protocol: 1, client: { kind, version }, offers }` | Link, and say what the device lends. Another protocol number closes the link with `1008`. |
| `{ type: "offers", offers }` | What the device lends changed (a switch, a folder, an MCP server). |
| `{ type: "result", id, result }` | The answer to call `id`. |
| `{ type: "error", id, code, message }` | Call `id` failed. `code` is `refused`, `unavailable`, `not_found`, `too_large`, `timeout`, `cancelled` or `failed`; `message` is shown to the agent as it stands, so write it for a reader ("Outside the added folders."). |
| `{ type: "event", channel, event, transfer? }` | Something happened on a channel. With `transfer`, a file follows (below). |

From the server:

| Frame | Meaning |
| --- | --- |
| `{ type: "welcome", deviceId, label, limits: { transferBytes } }` | Linked. `transferBytes` is the largest file transfer the server accepts. |
| `{ type: "call", id, channel, method, params, deadlineMs }` | Do something. Answer with `result` or `error` within `deadlineMs`. |
| `{ type: "cancel", id }` | The server gave up on call `id` (its deadline passed, or the agent stopped). Stop the work if you can; an answer that still arrives is ignored. |

Channels are `browser`, `env`, `env-outside` and `mcp:<key>`.

### The browser channel

The server reaches the lent browser's tabs through calls, and the device reports what happens in them through events. Rei opens only the tabs it uses: a page in one of them that opens another tab adds that tab too.

| Call | Answer |
| --- | --- |
| `tab.open { url, width, height }` | `{ tabId, url, title }`: a new window with one tab, attached to the debugger. |
| `tab.close { tabId }` | `{}` once it is closed. |
| `tab.resize { tabId, width, height }` | `{}`: the tab's window gets that size. |
| `tab.send { tabId, method, params?, sessionId?, background? }` | The DevTools command's result; a failure answers `error` with Chrome's message. `sessionId` names a child session of the tab (a frame in another process, a worker). `background: true` marks idle polling that should not show as agent activity in the extension badge. |
| `tab.adopt {}` | `{ tabId, url, title }`: the tab the owner lent most recently that Rei has not taken yet, as it is (no new tab, no navigation). An `error` when none is waiting. Closing a lent tab gives it back to the owner instead of closing it. |
| `tab.takeover { tabId, active, agent?, reason? }` | `{}`: marks the tab as in (or out of) an active takeover. Starts the in-Chrome handoff (group expand, notification, card) and refuses `Page.bringToFront` unless the tab is in takeover. |
| `download.ack { downloadId, saved }` | `{}`: Rei Link deletes its staging copy when `saved` is true, or keeps it when Library save failed or the file exceeded the download limit. |

| Event | Meaning |
| --- | --- |
| `tab.event { tabId, method, params, sessionId? }` | A DevTools event from the tab. |
| `tab.opened { tabId, url, title, openerTabId }` | A page in one of Rei's tabs opened this tab, which is now attached too. |
| `tab.lent { tabId, url, title }` | The owner lent this tab; `tab.adopt` takes it. |
| `tab.closed { tabId, reason }` | The tab is gone (the owner closed it or took it back, or the debugger let go). The agent is told `reason` as it stands, so write it for a reader ("The owner took the tab back."). |
| `tab.takeoverContinue { tabId }` | The owner pressed **Continue** on the in-Chrome takeover card; the server finishes the takeover as done. |
| `download.started { tabId, downloadId, name, totalBytes }` | A download began in the tab. |
| `download { tabId, downloadId, state, name, size, mediaType, path, error? }` | The download finished (`state: "complete"`) or was interrupted (`state: "interrupted"`). The file follows as a transfer when it finished and fits `limits.transferBytes`. |

The browser opens only `http` and `https` pages: the extension refuses restricted schemes (`file:`, `chrome:`, `chrome-extension:`, `chrome-untrusted:`, `devtools:`, `view-source:`, `javascript:` and `data:`), blocks destructive browser-profile methods, and only allows `Page.bringToFront` while `tab.takeover` is active.

### Offers

```ts
{
  browser: { name, version, extension } | null,
  workspace: {
    folders: { key, name, path, readOnly }[],
    os: "macos" | "linux" | "windows", shell, home,
    sandboxNetwork: boolean,
    envVersion: string,
    headless?: boolean,
  } | null,
  mcp: { key, name, fingerprint }[],
}
```

`headless` (optional) says the machine has no screen or desktop, such as a server: the agent is told so, and the device list calls it a server.

`key`s are stable ids made of `a-z`, `0-9`, `_` and `-`. An MCP server's `fingerprint` is the SHA-256 (hex) of its command, arguments, environment variable names and folder, so a changed definition can be told from an unchanged one.

## Byte streams

`env`, `env-outside` and `mcp:<key>` carry byte streams to a program on the device. The server opens one with a call `{ method: "open", params: { stream, ... } }`, where `stream` is 16 random bytes as 32 lowercase hex digits; answer `result` once the program is running.

After that, both sides send binary frames: the 16 stream-id bytes, then up to 1 MiB of data. A frame with no data closes the stream; when the link closes, every stream ends.

### Folders

An `env` or `env-outside` stream is the stdin and stdout of `pi-env serve --token <token>`, the daemon from `@earendil-works/pi-env`; `open` carries `token` (hex). `env` runs the daemon inside the device's sandbox, `env-outside` without it. Closing the stream ends the daemon and everything it started. The server keeps one connection per device and channel while the device lends folders, and opens a new stream when one is lost.

A chat the owner binds to a folder in the offer's `workspace` works there: its file tools and `bash` use the folder's `path` as working directory (see [Chat permissions](chat-permissions.md#a-folder-on-a-linked-device)). A folder's `key` must stay the same for as long as it is added, so a chat bound to it finds it again.

### MCP servers

An `mcp:<key>` stream is the stdio of the MCP server the offer names: newline-delimited JSON-RPC, as a stdio MCP server reads and writes it. Start the server on `open`, pipe the stream to its stdin and its stdout to the stream; stderr is not part of it. The server keeps one stream per MCP server while the device stays linked and the offer's `fingerprint` does not change.

Each offered server is a connector in **Settings → Connectors**, named "<server name> on <device label>", with the device's badge. It takes the same profiles, chat approvals and tool classes as any other connector. Its command and settings change on the device only: the API refuses to rename or remove it (409). A new `fingerprint` is a new definition, so approvals given for the old one are asked again. While the device is offline the connector is unavailable with "The device is offline", and its tools come back when the device links again; a server dropped from the offer is gone from Rei.

## File transfers

An `event` with `transfer: { stream, size, sha256 }` is followed by binary frames on that stream id and a frame with no data. The server checks the size and the SHA-256 before it passes the event on with the file. Do not send the bytes of a file larger than `limits.transferBytes`: send the event without `transfer`. The limit is **Settings → Runtime → Device downloads** (100 MiB by default); a device gets the current value when it links.

Events on a link are delivered in the order they were sent, files included.

## In the device list

`GET /api/devices` gives each device a `link`: `null` for a device that cannot link (a browser), `{ online: false }` for a native device that is not linked, and `{ online: true, connectedAt, offers }` while it is. While a native device is linked, the web app lists it under **Connected devices** at the foot of the sidebar with what it lends (or **Linked, lending nothing**); choosing it opens **Settings → General → Account → Devices**, which refreshes while open.

## Your browser (Rei for Mac)

Rei's agents can use your own Chrome, signed in as you: they open their own tabs in it, and you can lend them a tab you have open. Each chat asks you once before it first uses your browser (see [chat permissions](chat-permissions.md)); trigger runs follow the same rules (automatic in YOLO, or approved **For this trigger**).

### Install the extension

The Rei extension is built from `apps/browser-extension` (`npm run build -w @rei/browser-extension`). In Chrome, open `chrome://extensions`, turn on **Developer mode**, choose **Load unpacked** and pick `apps/browser-extension/dist`. Pin it so its toolbar button and badge stay in view. It requests host access for an observe-only `webRequest` listener used to detect when a page's network has settled, and `notifications` and `alarms` for takeover and debugging-bar notices and idle tab cleanup. It does not inject UI onto pages or block requests, and otherwise reaches only the tabs Rei opens and the ones you lend.

### Pair it

1. In Rei, open **Settings → This Mac**. Turn on **Lend from this Mac**, then on the **Browser** tab turn on **Lend your browser**.
2. Choose **Pair a Browser**. Rei shows an eight-character code formatted `XXXX-XXXX` (Crockford Base32); it works once, for ten minutes, and closes after five wrong attempts.
3. Click the Rei extension in Chrome and enter the code (hyphens, spaces and visually similar `O`/`I`/`L` are handled automatically).

The status then reads **Connected: Chrome** with its version. Rei Link keeps the pairing secret in your Keychain and accepts only the extension that paired, and only from this Mac (it listens on `127.0.0.1`, ports 47610–47619). Pairing uses an ephemeral P-256 ECDH exchange and a PBKDF2 code-derived key, and seals the long-lived secret with AES-GCM, so neither the code nor the secret crosses the loopback socket in plaintext. Every connection proves both sides with HMAC-SHA256 bound to the host, port, route and nonces before the extension sends any credential proof; an unauthenticated local process is dropped and the extension tries the next port. **Unpair** forgets the extension; it must be paired again before Rei can use your browser.

### What you see

- By default, when Rei opens a tab, it goes in the active Chrome window inside a muted, collapsed blue tab group named **Rei**, immediately after your pinned tabs. A page in one of them that opens another tab adds that tab to the group. The group collapses when you switch to a tab outside it, and expands and unmutes when a takeover starts. **This Mac → Browser → Tab placement** can switch to **Separate window** instead.
- When an agent asks you to take over a device tab, Chrome shows a notification naming the agent and site, and the Rei toolbar popup shows the takeover reason with a **Continue** button under the `WAIT` badge. Pressing **Continue** finishes the takeover exactly like finishing it in Rei; the remote phone/web frame-stream takeover keeps working alongside it. Rei does not see what you type in your own Chrome, so a takeover there ends by itself only after an hour without a new page or input through Rei (15 minutes in Rei's own browser). The extension badge shows `ON` when connected, `RUN` while the agent is executing, and `WAIT` while you are in control.
- Agent-opened tabs are cleaned up after an hour idle, even across Chrome extension service-worker restarts. Tabs you lent, tabs you pinned, tabs in active takeover, and tabs you drag out of the **Rei** group are never closed.
- Chrome shows a bar saying that Rei is debugging the browser while Rei holds a tab. **Cancel** on that bar ends Rei's hold on the tabs, and the agent is told; one coalesced notification explains how to **Lend this tab to Rei** again.
- Agent downloads are intercepted before Chrome's download manager (from `showSaveFilePicker`, `<a download>`/`blob:`/`data:` links and document responses) and saved directly to the chat's Library files without a Save As prompt, up to **Settings → Runtime → Device downloads** (100 MiB by default). Real Chrome rejects `Browser.setDownloadBehavior` and `Page.setDownloadBehavior` under `chrome.debugger`, so the extension does not rely on them; `chrome.downloads` and Rei Link's private fallback folder (`~/Library/Application Support/Rei/Downloads`, mode `0700`) remain the reporting path for human-takeover and unintercepted fallback downloads. **This Mac → Browser** can optionally copy fallback downloads to `~/Downloads` when Chrome saves them elsewhere.
- **This Mac → Browser** also has an optional **Human-paced pointer & typing** switch (off by default). When on, the device browser moves the agent's pointer along minimum-jerk curved paths and types with bounded per-character cadence variation. Pages with loading interstitials are settled before snapshotting, while visible verification challenges are reported so the agent asks you to take over rather than trying to solve them.
- Rei drives linked-device tabs directly over CDP without Playwright or `Runtime.enable`; page helpers run in short-lived isolated worlds, and focus emulation is limited to individual actions. The extension still uses `chrome.debugger` for the tab itself.

### Lend a tab

On a page you want the agent to see, click the Rei extension and choose **Lend this tab to Rei**. The tab joins the **Rei** group and the agent can take it as it is (tell it in the chat). **Take back** in the same menu, or dragging the tab out of the group, gives it back; the tab stays open. When the agent is done, it lets go of a lent tab rather than closing it.

### Keep sites from Rei

The **Blocked sites** list on the Browser tab names sites the agent can never open in your browser, with their subdomains. Rei refuses to open one, closes a tab of its own that reaches one, and you cannot lend one.

### Stop

**Stop Lending** (or its shortcut, ⌃⌥⌘. by default) closes the link: Chrome closes the windows Rei opened, lets go of the tabs you lent, and the server reports the Mac offline. Turning off **Lend your browser** does the same for the browser alone. **Quit Rei Link with Rei** in **Settings → This Mac** closes Rei Link and stops lending when you quit Rei, without turning the saved lending switches off; it starts again the next time you open Rei while lending is on.

## Your folders (Rei for Mac)

Rei's agents can work directly inside folders on your Mac: reading, writing and editing files and running shell commands there instead of in Rei's Linux sandbox (see [Chat permissions](chat-permissions.md#a-folder-on-a-linked-device)).

### Add a folder

1. In Rei, open **Settings → This Mac**, turn on **Lend from this Mac**, then open the **Folders** tab and turn on **Lend folders**.
2. Choose **Add Folder…** and pick one or more folders. Each added folder starts read and write; turn on **Read only** for reference folders an agent should read without changing. A folder that later points to a different location is left out until you remove it and add it again; the others stay available.
3. In any chat's composer, click the folder chip (**Sandbox** by default) and choose an added folder. Only you can choose or change where a chat works; an agent cannot move itself onto your Mac.

If a folder lives in a protected location (Desktop, Documents, Downloads, iCloud Drive, or a removable volume), macOS asks once to allow **Rei Link** to access that location. If access is denied, the pane shows **Rei Link can't read this folder** with an **Open System Settings** button.

### The device sandbox

When a chat works in a Mac folder, file tools and `bash` run inside a macOS Seatbelt sandbox (`sandbox-exec`) built from your **Folders** settings:

- **Writes**: only added folders not marked **Read only**, your temporary folder, Xcode's per-user clang module cache, and the sandbox's own caches in `~/Library/Caches/org.rei.link/sandbox`. Rei Link points npm, Yarn, pnpm, Bun, pip, uv, Cargo, Go and XDG caches there (`npm_config_cache`, `CARGO_HOME`, `GOPATH`, `GOCACHE`, `UV_CACHE_DIR`, `XDG_CACHE_HOME` and the like), so a sandboxed install downloads again instead of sharing your caches. Your own caches (`~/.npm`, `~/.cache`, `~/Library/Caches`, `~/.cargo`, `~/.rustup`, `~/.local/share/uv`, `~/go`) are not writable: they hold code that later runs outside the sandbox, such as npx and uvx MCP servers, toolchains and crate or module sources. **Build caches** adds a shared cache you choose; add one only if nothing outside the sandbox runs code from it. Settings saved before this change drop the old default caches, and `~/.rustup` moves to **Extra readable paths**.
- **Git**: inside writable folders, the `.git` entry itself, `.git/hooks`, `.git/config` (with `config.worktree`, their lock files and `commondir`, also for submodules and worktrees) stay read-only, because git runs hooks and configured commands outside the sandbox the next time you, or an approved outside-sandbox command, use git there. Sandboxed commands can still stage, commit, branch, fetch and rebase; `git init`, `git clone`, `git worktree add`, `git submodule update --init` and commands that change repository settings (`git remote add`, `git push -u`) need to run outside the sandbox.
- **Reads**: system and toolchain paths, git configuration (`~/.gitconfig`, `~/.config/git`), the sandbox's own caches, **Build caches**, **Extra readable paths**, and every added folder.
- **Credentials and private app data**: `~/.ssh`, `~/.gnupg`, `~/.aws`, `~/Library/Keychains`, `~/Library/Mail`, `~/Library/Messages`, `~/Library/Cookies`, `~/Library/Containers`, `~/Library/Group Containers`, browser profiles, and Rei Link's own settings are never readable inside the sandbox.
- **Network**: off by default (only local loopback and Unix sockets for build tools are allowed). Turn on **Sandboxed commands can use the network** if you want sandboxed commands such as `npm install` or `uv sync` to reach the internet.
- **Commands that need more**: `swift build` needs `--disable-sandbox` inside Seatbelt; commands that need network while sandbox network is off, or access outside the added folders (`git push`, global installs), can ask to run outside the sandbox (`outside_sandbox: true`), which asks once or for the chat in Strict and Standard.

While a command runs on your Mac, Rei Link's menu bar icon fills in and lists the folder and command; a command running outside the sandbox highlights in orange. **Stop Lending** (or ⌃⌥⌘.) closes the link and stops any running workspace daemon at once.

## Your MCP servers (Rei for Mac)

Rei's agents can use MCP servers that run on your Mac: the kind a desktop app starts as a program and talks to over its standard input and output (a "stdio" server). Rei Link starts the program when an agent first uses it and stops it after 10 minutes without use. The program runs with your permissions, outside any sandbox, so add only programs you trust.

### Add a server

1. In Rei, open **Settings → This Mac**, turn on **Lend from this Mac**, then open the **MCP servers** tab.
2. Choose **Add Server…** and give it a name, the command (a program name such as `npx` or `uvx`, found on your login shell's `PATH`, or a full path), its arguments one per line, and optionally a working folder and environment variables.
3. Or choose **Import from a JSON File…** and pick a file in the `mcpServers` shape most desktop MCP clients use (`command`, `args`, `env`, `cwd`). Servers in the file that are reached by URL are skipped and named.

Each server you turn on appears in **Settings → Connectors** as "<name> on <this Mac>". Its tools take approvals, profiles and tool classes like any connector, starting at **Always Ask**.

### Secrets

Environment variable values are kept in your Keychain, never in Rei Link's settings file and never sent to the server. A value is passed to the program only when Rei Link starts it. Leave a value empty when editing to keep the saved one.

### What changes ask again

Changing a server's command, arguments, environment variable names or working folder makes it a new definition: Rei asks again before its tools run, in every chat. Renaming it or turning it off and on does not.

### When something goes wrong

The tab shows whether each server is running and the last line it wrote before it stopped. Its full error output is in `~/Library/Logs/Rei/mcp-<key>.log` (kept to three files of 1 MiB). A server that exits is started again by the next call, at most three times a minute. Turning a server off, **Stop Lending**, or quitting Rei Link stops it; while the Mac is offline its connectors show "The device is offline".


## Rei Link for Linux

Rei Link for Linux (`rei-link`, [ADR 0035](adr/0035-a-linux-machine-lends-through-a-headless-link.md)) lends a Linux machine the same way Rei for Mac lends a Mac: folders, local MCP servers and, on a machine with a desktop, the browser. It is made for machines without a screen, such as a home server. It runs as a systemd user service under your own user and opens the link itself, so the machine needs no open port. Everything it lends is set on the machine with `rei-link`; Rei shows what is lent but cannot change it.

### Install and sign in

You need Linux with systemd, Node.js 26 or newer and, to lend folders, bubblewrap (`sudo apt install bubblewrap` on Debian and Ubuntu).

```sh
npm i -g rei-link
rei-link login https://rei.example.com
rei-link install-service
```

`rei-link login` shows a short code. In Rei, open **Settings → General → Account → Devices → Approve a device**, enter the code, name the machine and approve it ([Signing in without a screen](#signing-in-without-a-screen)). `--password` signs in with your password instead. `rei-link install-service` writes a systemd user unit, starts it, and keeps it running at every boot; on a machine nobody logs in to, also run `sudo loginctl enable-linger $USER` so the service starts without a login (`rei-link doctor` says so when it is needed).

`rei-link status` shows the link, what is lent and what is running. `rei-link stop` closes the link and stops every daemon and server at once; `rei-link start` opens it again. `rei-link doctor` checks each part and says how to fix what it finds. The service logs to the journal: `journalctl --user -u rei-link`.

A machine reports itself as headless unless systemd's default target is `graphical.target`; `rei-link config headless on|off|auto` overrides that. Rei lists a headless machine as **Linux server**, and tells agents working there that GUI programs cannot open.

### Commands

| Command | What it does |
| --- | --- |
| `rei-link login <server> [--name <label>] [--password]` | Sign in by a code you approve in Rei, or with your password. Signing in again replaces the old sign-in. |
| `rei-link logout` | Sign this machine out of Rei and forget its credential. |
| `rei-link install-service` / `uninstall-service` | Run Rei Link as a systemd user service now and at every boot, or stop doing so. |
| `rei-link start` / `stop` | Open the link, or close it and stop everything it runs at once. |
| `rei-link status [--json]` | The link, what is lent, and what Rei is running here. |
| `rei-link doctor` | Check each part and say how to fix what is wrong. |
| `rei-link config headless auto\|on\|off` | Whether Rei treats this machine as having no desktop. |
| `rei-link folders …`, `rei-link sandbox …` | [Lend folders](#lend-folders) and set [the Linux sandbox](#the-linux-sandbox). |
| `rei-link mcp …` | [Lend MCP servers](#lend-mcp-servers). |
| `rei-link browser …` | [Lend the browser](#lend-the-browser). |
| `rei-link serve` | The service itself; systemd runs it. |
| `rei-link help`, `rei-link --version` | Usage and version. |

Its files follow the XDG folders: settings, the credential, `secrets.json` and the browser pairing in `~/.config/rei-link` (mode `0600`; Rei Link does not link while the credential or `secrets.json` can be read by others), logs and state in `~/.local/state/rei-link`, sandbox caches in `~/.cache/rei-link`, and the control socket in `$XDG_RUNTIME_DIR/rei-link`.

### Lend folders

```sh
rei-link folders add ~/src/project            # read and write
rei-link folders add ~/docs --read-only
rei-link folders                              # list them
rei-link folders remove project
```

Then pick the folder from a chat's folder chip, as on a Mac. The home folder itself, `/`, and folders that are or hold private data (below) cannot be added.

### The Linux sandbox

On Linux, sandboxed commands run inside [bubblewrap](https://github.com/containers/bubblewrap). Where the Mac's sandbox refuses what it must, bubblewrap starts from an empty filesystem and mounts only what is allowed:

- **Reads**: `/usr`, `/etc`, `/opt`, `/nix`, `/snap` and the top-level links into them, git configuration (`~/.gitconfig`, `~/.config/git`), toolchains in your home folder (`~/.local/bin`, `~/.cargo/bin`, `~/.rustup`, `~/.nvm`, `~/.local/share/mise` and similar), **extra readable** paths and every added folder.
- **Writes**: added folders not marked read only, the sandbox's own temporary folder and its own caches in `~/.cache/rei-link/sandbox`. As on the Mac, package managers and compilers are pointed at those caches; shared caches are writable only if you add them (`rei-link sandbox cache add <path>`).
- **Everything else in your home folder does not exist** inside the sandbox: `~/.ssh`, `~/.gnupg`, `~/.aws`, browser profiles, keyrings and Rei Link's own settings are not there to read. They also cannot be added as extra readable paths or caches.
- **Git**: every git folder in or above an added folder is read only, found by a scan of the folder when the sandbox starts. Sandboxed commands can read history and status (`git log`, `git diff`, `git status`); git commands that write (`add`, `commit`, `checkout`, `init`, `clone`) run outside the sandbox. This is stricter than the Mac, where bubblewrap's limits differ: it can only protect files that exist. A `.git` that appears while the sandbox runs is moved aside to `.git.rei-quarantine` beside it, and `rei-link status` lists it; look inside before using git there, since git runs hooks and configured commands outside any sandbox. Rei Link cannot tell who made it, so this includes one that you, or an approved command outside the sandbox, make at that moment. To keep those moments short, the sandbox ends 15 seconds after its last command, and before a command runs outside it, unless a sandboxed command is still running or left something running in the background. A repository made while no sandbox runs stays, and is read only to the next one. If yours was moved aside, look inside it, then rename it back when no sandboxed command has run for 15 seconds. Subfolders of yours that cannot be listed are opened for the moment it takes to look inside. A folder too large to scan (more than 300,000 entries), or with a part that Rei Link cannot look into, is lent read only to the sandbox until that changes.
- **Network**: off by default. The sandbox gets its own network with only its own loopback, so it cannot reach the internet or services on the machine's own `localhost`. `rei-link sandbox network on` lets sandboxed commands use the network.
- **Commands that need more** ask to run outside the sandbox, as on the Mac.

`rei-link sandbox` shows the current rules; `rei-link sandbox read add|remove <path>` and `rei-link sandbox cache add|remove <path>` change them.

If bubblewrap cannot create a sandbox, Rei Link lends no folders (it never runs sandboxed commands without one) and `rei-link doctor` says why. On Ubuntu 23.10 and later, AppArmor may block the unprivileged user namespaces bubblewrap needs. Allow them for bubblewrap only with a profile, `/etc/apparmor.d/bwrap`:

```
abi <abi/4.0>,
include <tunables/global>

profile bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
  include if exists <local/bwrap>
}
```

then `sudo apparmor_parser -r /etc/apparmor.d/bwrap`. Inside a container, bubblewrap also needs the container's `/proc` unmasked.

### Lend MCP servers

Stdio MCP servers work as they do on a Mac (see [Your MCP servers](#your-mcp-servers-rei-for-mac)): Rei Link starts the program when an agent first uses it and relays its standard input and output. The program runs with your permissions, **outside** the bubblewrap sandbox, so add only programs you trust.

```sh
rei-link mcp add github --env GITHUB_TOKEN -- docker run -i --rm -e GITHUB_TOKEN ghcr.io/github/github-mcp-server
rei-link mcp env github set GITHUB_TOKEN      # asks for the value; it is not shown
rei-link mcp                                  # list the servers
rei-link mcp off github                       # stop lending it (and `on` to lend it again)
rei-link mcp remove github                    # also deletes its saved values
rei-link mcp import ~/.config/Claude/claude_desktop_config.json
```

`add` takes the name, then `--env NAME` for each variable the program needs and `--cwd <dir>` if it must run in a folder, then `--` and the command with its arguments. A command without a `/` is looked up on your login shell's `PATH`; the program starts in your home folder unless you give `--cwd`. `import` reads the `mcpServers` shape most desktop MCP clients use and adds the servers that start a program; servers reached by URL are skipped and named, and a name that is already lent is not added again.

Each server appears in Rei's connector list as "<name> on <this machine>", with approvals as for any connector. Changing a server's command, arguments, environment variable names or folder makes it a new definition and Rei asks again; renaming it or turning it off and on does not.

Environment variable values are asked for with `rei-link mcp env <name> set NAME` and kept in `~/.config/rei-link/secrets.json` (mode 0600), never in the settings file, on a command line, in a log or in what the machine tells Rei. `rei-link mcp env <name> unset NAME` removes one, and `rei-link mcp env <name>` shows which have a value. The program gets only the variables it lists, plus `HOME`, `USER`, `LOGNAME`, `PATH`, `SHELL`, `TMPDIR` and `LANG`. A running program keeps the values it started with, so a change stops it and the next call starts it again. `rei-link mcp import` writes the values in the file into `secrets.json`; delete the imported file if it held any.

A server with no traffic for 10 minutes is stopped, and the next call starts it again. A server that exits is started again by the next call, at most three times a minute; after that Rei Link refuses the call, with the reason, until the minute has passed. Turning a server off, removing it, changing its definition, `rei-link stop` and stopping the service all stop it. `rei-link status` shows each server's state and the last line it wrote to standard error before it stopped; `rei-link doctor` warns about a program it cannot find or a variable with no value. Its full error output is in `~/.local/state/rei-link/mcp-<key>.log` (the `key` is in `link.json`), kept to three files of 1 MiB.

### Lend the browser

The browser needs a desktop on the machine, with Chrome (or Chromium, Edge or Brave) and the Rei extension ([Install the extension](#install-the-extension)). A machine without a desktop can turn it on now and pair once it has one.

```sh
rei-link browser on
rei-link browser pair      # shows a code such as 7KQ2-M9XD
```

Open the Rei extension's popup in that browser and enter the code within 10 minutes. From then on the extension reconnects by itself, proving the secret it was given; `rei-link browser unpair` forgets it. Pairing and the relay work as on a Mac ([Your browser](#your-browser-rei-for-mac)): Rei Link listens only on `127.0.0.1` ports 47610–47619, and only the paired extension (or any extension while a code is open) gets through.

- `rei-link browser block add|remove <site>` keeps a site from Rei's agents.
- `rei-link browser tabs group|window` chooses where agents' tabs open.
- `rei-link browser human-input on|off` moves the pointer and types at a human pace.
- Downloads are kept in `~/.local/share/rei-link/downloads` (mode `0700`) until Rei has saved them to the chat's files; `rei-link browser downloads-copy on` also copies them to `~/Downloads`.

`rei-link browser off` or `rei-link stop` drops the extension at once, which closes the tabs Rei opened.
