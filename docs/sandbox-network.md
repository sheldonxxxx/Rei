# Sandbox network

Each agent has a sandbox network mode for connections made by sandbox commands. The egress proxy handles these connections on ports 80 and 443. Programs need no proxy settings: a direct connection reaches the same proxy and the same decision as one made through `HTTP_PROXY` (see [How sandbox traffic reaches the proxy](#how-sandbox-traffic-reaches-the-proxy)).

| Mode | Sandbox command access |
| --- | --- |
| **Block** (`block`, default) | Denies all destinations. |
| **Whitelist** (`whitelist`) | Allows only listed destinations. A local-network hostname needs both a name entry and an address entry. |
| **Any** (`any`) | Allows public and local-network destinations. |

The sandbox proxy makes its decision without prompting, regardless of the chat's approval profile or data labels. Loopback, link-local and the stack's own subnets are refused in every mode.

### Local-network addresses need both the name and the address

In Whitelist mode, an address on the user's local network (`10.x`, `172.16–31.x`, `192.168.x`, `100.64/10`, IPv6 unique-local) is reached only when the whitelist names **both**:

1. **The site**, by host name or wildcard (`nas.lan`, `*.corp.lan`). This is what the request is for.
2. **The address**, by an IP address (`10.0.0.5`) or a network (`10.0.0.0/8`) that covers the address the name resolves to.

Rules that follow from this:

- A whitelisted name that resolves to a local address is allowed only if an IP or network entry covers that address. If none does, the connection is refused.
- An IP address is its own name. An IP or network entry that covers the address you connect to is enough, so `10.0.0.0/8` opens `10.0.0.5`.
- A network entry does not open a name. `10.0.0.0/8` does not open `nas.lan`, even when `nas.lan` resolves into that network. Only a `nas.lan` entry does.
- A name that is not on the whitelist gets no local-network address, and the sandbox proxy denies the connection before DNS resolution.

Example: to reach `wiki.lan` on `10.0.0.42`, add both `wiki.lan` and `10.0.0.0/8` (or `10.0.0.42`) to the whitelist. Any mode reaches the local network without any of this.

The browser has its own network policy. The dedicated `web_fetch` tool can read public pages through the shared reader. It uses the sandbox network mode to scope local-network access.

## The whitelist

Whitelist agents reach the whitelist without asking. It is one list for the whole installation, edited in **Settings → Permissions → Sandbox network**.

- An entry is a host name (`pypi.org`), a wildcard for subdomains (`*.github.com`, which does not match the bare domain), an IP address (`192.168.1.5`), or a network (`10.0.0.0/8`). Entries are lowercased, a trailing dot is dropped, and duplicates are removed.
- To reach a local-network address, list both its host name and its address (an IP address or a network). A name entry alone does not open the address, and an address entry alone does not open the name. See [Local-network addresses need both the name and the address](#local-network-addresses-need-both-the-name-and-the-address).
- The list holds at most 200 entries. An entry that is not valid refuses the whole save, and the saved list stays as it was.
- The out-of-the-box list is the package registries and repository hosts: `pypi.org`, `files.pythonhosted.org`, `registry.npmjs.org`, `github.com`, `objects.githubusercontent.com`, `codeload.github.com`. **Restore defaults** brings it back, after a confirmation.
- Changes apply to the next request an agent makes; no restart is needed.

Storage: the list is a JSON array under the `sandbox_whitelist` key of the `meta` table. Without a saved list, the defaults apply.

## Where it is set

- **Per agent:** agent settings, **Sandbox network** (**Block**, **Whitelist** or **Any**). New agents start at **Block**.
- **Whitelist:** **Settings → Permissions → Sandbox network**.
- **API:** `PATCH /api/agents/:id` takes `networkMode`. `GET /api/settings/sandbox-network` returns `{ whitelist, defaults }`. `PUT /api/settings/sandbox-network` takes `{ whitelist: string[] }` to replace the list, or `{ reset: true }` to restore the defaults. A bad list answers `400 bad_request`.

The agent tells the model which mode applies, and which ports, in its sandbox note, so a refused command is reported to the user rather than retried. The note does not mention a proxy: programs reach the network without being configured.

The initial note stays unchanged in a conversation. When the tree's mode changes mid-session (for example from Block to Whitelist, Whitelist to Any, or Any to Block), the sandbox section is rendered with the new mode's note and, if the previous section was already shown in the transcript, a short `Update: sandbox network access is now …` line states the new access and says it supersedes the earlier instructions. Device-folder workspaces likewise report when the device starts or stops offering network access. To keep retries and rewinds honest, the control plane keeps a per-conversation map of rendered-section digests to their network state under the `sandbox-network:<treeId>:<conversationId>` key of the `meta` table (bounded to the latest 64 rendered sections). A render that never reached the transcript cannot suppress the update on retry, and rewinding to an earlier branch compares against the section that branch actually showed; if the stored map is missing, the state is derived from the shown note's wording.

## How a decision is made

1. The proxy sends the destination hostname and port to the control plane before resolving the name.
2. The control plane returns allow or deny. An allow includes the scope of local-network addresses the destination may reach.
3. After an allow, the proxy resolves the name and checks each resolved address against that scope and the reserved-address rules.

## How sandbox traffic reaches the proxy

The sandbox (`exec`) is on `exec-net`, which has no route out. Its traffic reaches the egress proxy in one of two ways, and both end at the same decision ([ADR 0025](adr/0025-sandbox-traffic-reaches-egress-without-proxy-settings.md)):

- **Directly.** The `exec-shim` service runs in the sandbox's network and process namespaces, which `exec-pod` owns ([below](#restarts-and-runaway-commands)). It answers the sandbox's DNS: every outside name gets an address from `198.18.0.0/15`, and the same name keeps its address, so `getent hosts pypi.org` shows a `198.18.x.x` address. No query is forwarded anywhere; the proxy resolves the real name only after the policy allows it. A connection on port 80 or 443 to such an address, or to any other outside IPv4 address, is delivered to the shim, which opens `CONNECT <name or address>:<port>` to the proxy with the run's token and relays the bytes. Programs that ignore proxy settings (aiohttp, Go programs with their own transport, most WebSocket clients, `git` and anything started with its own environment) therefore work as the agent's mode allows.
- **Through the proxy variables.** bash still sets `HTTP_PROXY`, `HTTPS_PROXY` (with the run's token) and `NODE_USE_ENV_PROXY`, and programs that honour them use them.

What follows from this:

- The run is identified by `REI_EGRESS_TOKEN`, which bash sets for each command and every child process inherits. A process started with an emptied environment (`env -i`) has no token, so its connections are closed without reaching the proxy.
- Only ports 80 and 443 are accepted. Any other port to an outside address is refused at once, and UDP (QUIC) gets port-unreachable, so HTTP/3 clients fall back to TCP.
- A literal IPv4 address is decided as the proxy decides any IP address: Any allows it, Whitelist only when an address entry covers it, Block never. The stack's own networks, loopback and other special addresses are refused in every mode. IPv6 has no route, and AAAA queries answer empty.
- The stack's own service names do not resolve in the sandbox, except `egress`, the proxy itself.
- While the shim restarts (under a second), names do not resolve and direct connections fail.

## Restarts and runaway commands

`exec` (the sandbox) and `exec-shim` run in the namespaces of a third container, `exec-pod` ([ADR 0040](adr/0040-the-sandbox-runs-in-a-pod-with-a-guard.md)). Stopping, restarting or crashing either one leaves the other running, and the one that comes back joins the same namespaces. Restarting `exec-pod` restarts both. Stopping `exec-pod` by itself with `docker stop` stops both, and they stay stopped until `./rei start`.

All commands of all chats share the sandbox's limit of 1,024 processes and threads. The guard in `exec-pod` looks four times a second and ends, with every process it started:

- a command with more than 512 processes and threads. The agent sees exit code 137;
- when the sandbox holds 960 or more, the command with most of them; when no command has a quarter of them, all commands. A command that detaches every process it starts cannot be told apart from the others, so that case ends everyone's.

A server or another process that a finished command left in the background within these limits keeps running. What the guard ended is in its log, by count: `docker compose logs exec-pod`, event `guard.command_ended`. The container's health check runs a command, so a sandbox where nothing can start shows as unhealthy.

## Migration

Schema version 20 upgrades version 18 and 19 databases in place. It maps `off` and `ask` to `block`, `restricted` and `whitelist` to `whitelist`, and `full` and `any_site` to `any`. Pending sandbox network approvals expire during the upgrade. The saved whitelist is preserved.

## Not included

- Package caches (uv, npm) live in the `exec-cache` volume mounted at the sandbox's `~/.cache`, so a reinstall after a restart reuses them; they are still separate from the agent's workspace (`exec-workspace`), and `docker compose down -v` removes them.
- The whitelist is one list for the whole installation. Every Whitelist agent reaches every whitelisted site.
