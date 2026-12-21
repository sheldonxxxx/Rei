# A Linux machine lends through a headless link

Status: proposed (2026-12-21). Extends [ADR 0033](0033-devices-lend-tools-over-a-link-they-open.md).

ADR 0033 lets a signed-in native device lend folders, a browser and local MCP servers over a link it opens, and the Mac does this through Rei Link. The owner also wants to add a Linux machine with no screen, such as a home server, as a device: agents work in its folders and use its MCP servers. If a desktop is added to it later, they should be able to use its browser too. The link protocol, the device kinds and the agent's workspace note already allow `linux`; what is missing is a client that runs without a window, a way to sign in without one, and a sandbox for Linux.

## Decisions

- **Rei Link for Linux is a background service with a command line.** `apps/link` is a TypeScript program published on npm as `rei-link` (Node.js 26 or newer, like `rei-ai`). It runs as a systemd user service under the owner's own account, with lingering on so it starts at boot without a login. The `rei-link` command configures it and talks to the running service over a Unix socket in `$XDG_RUNTIME_DIR`. It uses `@rei/protocol`'s link schemas directly, so it cannot drift from the contract.
- **It signs in by a code the owner approves in another client.** `rei-link login <origin>` shows a one-time code; the owner types it in a signed-in client under **Settings → Devices → Approve a device**, sees the machine's name and address, and approves. The server then hands the waiting machine a new device credential (ADR 0011) of kind `linux`. The link the owner opens does not carry the code: the code is typed, so approving needs both the machine's terminal and a signed-in client. Codes last ten minutes, work once and end after five wrong tries. Password sign-in (`rei-link login --password`) stays as a fallback. The credential is kept in a file only the owner can read; a headless machine has no keyring.
- **Consent stays on the machine.** What the machine lends is set only with `rei-link` on the machine (folders, read only, sandbox network, MCP servers and their secrets, the browser). Rei shows what it lends but cannot change it. `rei-link stop` closes the link and turns lending off until `rei-link start`; revoking the device in any client ends the link as before.
- **Commands run inside bubblewrap.** The `env` channel runs `pi-env serve` under `bwrap`, which bind-mounts only what the profile allows: system and toolchain locations and the added folders read only, writable added folders, the temp folder and the sandbox's own caches writable. Nothing else in the home folder exists inside the sandbox, so credentials are absent by construction rather than denied by a list. Git hooks and repository settings stay read only as on the Mac. With sandbox network off, the sandbox gets its own network namespace with only its own loopback. `env-outside` runs pi-env without bubblewrap and asks as before. If bubblewrap cannot run (missing, or user namespaces disabled), Rei Link does not lend folders and `rei-link doctor` says why; it never runs `env` unsandboxed.
- **The machine says whether it is headless.** The workspace offer gains an optional `headless` flag. Rei Link sets it from the system's default target unless the owner sets it, and the agent's note then calls the machine the owner's Linux server, with no screen, instead of their own computer.
- **The browser works the same way when there is one.** On a machine with a desktop, the owner installs the Rei extension in Chrome and pairs it with `rei-link browser pair`, which shows the same eight-character code. Rei Link listens on `127.0.0.1` ports 47610–47619 with the handshake the Mac uses, and relays CDP over the `browser` channel. Downloads land in `$XDG_DATA_HOME/rei-link/downloads` (mode `0700`). With no paired extension the offer's `browser` is `null`. The pairing and handshake code moves into a package that the extension and Rei Link both import.
- **Activity is visible from the machine.** `rei-link status` shows the link, what is lent and any command running now. Each command, MCP start and browser tab is logged to the journal without arguments, paths or content beyond the folder name, so the owner can see afterwards what Rei did.

## Considered and not done

- **A single executable with Node.js inside.** It saves installing Node on the machine but needs a build per architecture and its own release path; npm is how `rei-ai` already ships.
- **A Go or Rust binary.** It would reimplement the link schemas and the extension's pairing in another language and drift from them.
- **Configuring lending from the web app.** It is easier on a machine without a screen, but it lets whoever controls the server decide what the device lends, which ADR 0033 rules out.
- **Password sign-in only.** It means typing the account password on a server and cannot use a passkey.
- **A dedicated `rei` user.** It would keep agents away from the owner's files, which is the reason to add the machine; the sandbox already bounds what sandboxed commands reach.
- **Landlock and seccomp directly** (as Codex CLI does on Linux). They need native code in a Node program; bubblewrap is packaged by every major distribution and expresses the same allow-list as mounts.
- **Rei driving a headless Chromium on the machine.** That is Rei's own browser again, without the owner's sign-ins; the reason to lend a browser is the owner's profile.

## Consequences

- The server gains sign-in by code (start, poll, approve, deny), an approval screen in the web app, the `headless` flag in the workspace offer and the agent note, and protocol version 2, which `rei-link` requires.
- `apps/link` is a new workspace with its own tests and npm release; it depends on `@earendil-works/pi-env` for the Linux daemon and checks the binary against pinned hashes before running it.
- The pairing protocol moves from `apps/browser-extension` into a shared package; the Mac keeps its Swift implementation and the shared test vectors.
- On a machine where bubblewrap cannot create user namespaces (Ubuntu 24.04 and later restrict them by default), the owner has to allow it before lending folders.
