# Sandbox traffic reaches egress without proxy settings

Status: proposed (2026-12-04). A spike (`containers/spike-transparent-egress/`) must show the mechanism below works in the hardened `exec` container before the implementation lands; this ADR is then marked accepted with the spike's results under Evidence.

The sandbox (`exec`) sits on `exec-net`, which has no route out and no DNS for outside names. Its only way out is the egress proxy, and the proxy knows which run, and so which agent's network mode, a connection belongs to only from the run token in `Proxy-Authorization`. The bash tool puts that token in `HTTP_PROXY`, `HTTPS_PROXY` and `NODE_USE_ENV_PROXY`. A program that ignores those variables gets no network even when the agent's mode allows the destination: it fails to resolve the name or to connect. That covers libraries that resolve before they connect, aiohttp without `trust_env`, most WebSocket clients, Go programs with their own transport, `git` over a custom transport, and anything started with a cleaned environment. The agent then sees an unexplained failure instead of either working network or a clear refusal.

The decision about a destination is right; only the way traffic reaches it depends on each program's cooperation.

## Decisions

- **A sidecar turns plain connections into the existing proxy protocol.** A new `exec-shim` service shares exec's network and process namespaces (`network_mode: service:exec`, `pid: service:exec`). It accepts the sandbox's direct connections, works out the run and the host name, and opens an authenticated `CONNECT host:port` to `egress:3128` with that run's token, then relays bytes. The egress proxy, its decide call, the policy in `EgressService`, the refused networks, taint and the blocked-network notes stay as they are. The shim makes no decision of its own.
- **Names resolve to fake addresses.** The shim answers the sandbox's DNS queries itself. Each outside name gets an address from `198.18.0.0/15` (the benchmarking range, never routed), remembered for a while, and the same name keeps its address. No query is forwarded upstream, so DNS cannot carry data out and a name's real addresses are still resolved only by the egress proxy after the policy allows it. Names of the stack's own services are not answered, except the proxy's host name (`egress`), which resolves to its real address so programs that use the proxy variables keep working. AAAA queries for outside names answer empty, so clients use the IPv4 fake address.
- **The fake range is local to exec's network namespace.** A one-shot `exec-net-init` service with `NET_ADMIN`, sharing exec's network namespace, adds `ip route add local 198.18.0.0/15 dev lo` and points DNS from the sandbox's uid at the shim. A connection to any fake address is then delivered to the shim's listener, and the socket's local address and port say which name and port were asked for, so the shim needs no `SO_ORIGINAL_DST` and no iptables redirect for TCP. The shim listens on ports 80 and 443; other ports to a fake address are refused at once, and UDP (QUIC) gets port-unreachable, so HTTP/3 clients fall back to TCP.
- **The run comes from the connecting process.** The bash tool sets `REI_EGRESS_TOKEN` (the same HMAC run token as today) for each command, and child processes inherit it whether or not they read proxy settings. On accept, the shim finds the socket's inode in `/proc/net/tcp`, the process that holds it, and that process's `REI_EGRESS_TOKEN`. A connection with no token is closed, with nothing sent upstream.
- **`exec` keeps its hardening.** `exec` still runs with `cap_drop: [ALL]`, `no-new-privileges` and a read-only root. `exec-net-init` exits after setting up the namespace. `exec-shim` runs as its own uid, not the agent's 1000, with only the capabilities it needs (`SYS_PTRACE` to read the token of another uid's process, `NET_BIND_SERVICE` for ports 80 and 443), so the agent's commands cannot signal or trace it.
- **The proxy variables stay.** Programs that honour `HTTP_PROXY` keep using it, and it remains the way to reach a literal IP address, which the shim does not intercept. Direct connections to a literal outside address still fail as today, because `exec-net` has no route out.
- **The agent's note no longer mentions a proxy.** The sandbox network note says what is reachable (ports 80 and 443, by mode), not how to configure a program.

## Identity is as strong as before, not stronger

Every command runs as uid 1000, and a process can read the environment of any other process of the same uid. One run could already read a concurrent run's token from `/proc/<pid>/environ` and use it in `Proxy-Authorization`. Reading the token from the connecting process changes nothing there: per-run identity inside the shared sandbox is cooperative today and stays cooperative. What changes is that ordinary programs no longer have to opt in.

## Alternatives not chosen

- **More proxy configuration** (git, pip, npm and Java settings, `proxychains` or `graftcp` through `LD_PRELOAD`). Static binaries and cleaned environments still escape, and every new tool needs its own setting.
- **A network namespace per run** (`unshare` with `pasta` or `slirp4netns`). Each run would get an identity no other run can borrow, which is stronger than today. Docker's default seccomp profile refuses unprivileged user namespaces, so it needs a custom seccomp profile and, on some hosts, AppArmor changes. It remains the next step if runs need isolation from each other.
- **A VM or gVisor sandbox per session.** The strongest isolation, and far heavier than this problem.
- **Intercepting at the egress container** (exec's default route through egress, read TLS SNI). The traffic would arrive from exec's single address, so it still could not be tied to a run.

## Consequences

- Tools that ignore proxy settings reach whatever the agent's mode allows, and a refusal is reported through the same note as now.
- Two more services in `containers/compose.yaml`; `containers/smoke-exec.sh` and `rei doctor`'s sandbox check cover them.
- The fake range and DNS take over name resolution in the sandbox: `getent hosts example.com` shows a `198.18.x.x` address. `docs/sandbox-network.md` says so.
- If the shim is down, direct connections fail as they do today and the proxy variables still work.
- Literal outside IP addresses work only through the proxy variables.
