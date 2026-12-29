#!/bin/sh
# The exec-shim container's entrypoint (ADR 0025). It runs as root, in the network and process namespaces that exec-pod owns
# and exec runs in (ADR 0040), at every start: when exec-pod is replaced or restarted, the shim's restart policy brings it
# back into the new namespaces, and this setup comes back with it. Every step is safe to repeat.
#
# 1. the sandbox's network namespace (needs NET_ADMIN):
#  - 198.18.0.0/15 (the fake addresses the shim's DNS hands out) and the default route are routed as local, so a connection
#    to any outside IPv4 address, fake or real, is delivered to a listener in this namespace (the shim's, on 80 and 443)
#    with the address it was made to as its local address. Any other port is refused by the kernel. exec-net's own subnet
#    route is more specific, so egress and the other containers on exec-net are reached as before. The default goes in the
#    main table on purpose: a local route lands in the local table by default, which the kernel looks up before main
#    whenever it keeps the two apart, and there it would capture exec-net too.
#  - Outbound filtering in REI_EXEC_OUT isolates the Docker bridge gateway (.1 of each non-loopback link-scoped IPv4
#    subnet) and denies non-loopback traffic other than established replies and TCP port 3128 (the egress proxy).
#  - DNS to Docker's resolver (127.0.0.11:53, as resolv.conf names it) from anyone but the shim's uid goes to the shim on
#    127.0.0.1:53. The rule sits before Docker's own DOCKER_OUTPUT jump, so the shim's own lookups still reach Docker.
# 2. The drop, for good: the shim becomes SHIM_UID with the bounding, permitted, effective, inheritable and ambient sets all
#    cut down to SYS_PTRACE and DAC_READ_SEARCH (to read another uid's /proc/<pid>/fd and environ) and NET_BIND_SERVICE
#    (ports 80, 443 and 53), kept as ambient capabilities because Docker gives a non-root user none. SETUID and SETGID are
#    needed for the uid change and SETPCAP for clearing the bounding set; with no-new-privileges, none of them, NET_ADMIN or
#    root can come back. setpriv quietly leaves the bounding set alone without SETPCAP, so the shim checks its own status
#    and refuses to start unless it holds exactly the three (apps/exec-shim/src/capabilities.ts).
set -eu
shim_uid="${SHIM_UID:?}"

ip route replace local 198.18.0.0/15 dev lo
ip route replace local default dev lo table main
gw_ips="$(ip -o -4 route show proto kernel scope link | node -e '
  const fs = require("node:fs");
  const out = new Set();
  for (const line of fs.readFileSync(0, "utf8").split("\n")) {
    if (!line.trim() || /\bdev\s+lo\b/.test(line)) continue;
    const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)\/(\d+)\b/.exec(line.trim());
    if (!m) continue;
    const prefix = Number(m[5]);
    if (prefix < 1 || prefix > 30) continue;
    const octets = m.slice(1, 5).map(Number);
    if (octets.some((o) => o < 0 || o > 255)) continue;
    const ip = (((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0);
    const mask = (0xffffffff << (32 - prefix)) >>> 0;
    const gw = ((ip & mask) + 1) >>> 0;
    out.add(`${(gw >>> 24) & 255}.${(gw >>> 16) & 255}.${(gw >>> 8) & 255}.${gw & 255}`);
  }
  if (out.size === 0) process.exit(1);
  console.log([...out].join("\n"));
')"
iptables -t filter -N REI_EXEC_OUT 2>/dev/null || iptables -t filter -F REI_EXEC_OUT
iptables -t filter -A REI_EXEC_OUT -o lo -j ACCEPT
iptables -t filter -A REI_EXEC_OUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
for gw_ip in $gw_ips; do
  iptables -t filter -A REI_EXEC_OUT -d "$gw_ip/32" -j REJECT --reject-with icmp-admin-prohibited
done
iptables -t filter -A REI_EXEC_OUT -p tcp --dport 3128 -j ACCEPT
iptables -t filter -A REI_EXEC_OUT ! -o lo -j REJECT --reject-with icmp-admin-prohibited
iptables -t filter -C OUTPUT -j REI_EXEC_OUT 2>/dev/null || iptables -t filter -I OUTPUT 1 -j REI_EXEC_OUT
for proto in udp tcp; do
  set -- -d 127.0.0.11/32 -p "$proto" --dport 53 -m owner ! --uid-owner "$shim_uid" -j DNAT --to-destination 127.0.0.1:53
  iptables -t nat -C OUTPUT "$@" 2>/dev/null || iptables -t nat -I OUTPUT 1 "$@"
done
echo "exec-shim: 198.18.0.0/15 and default local, gateway isolated ($(echo "$gw_ips" | tr '\n' ' ')), DNS to 127.0.0.1:53 (all but uid $shim_uid)"

caps=-all,+sys_ptrace,+dac_read_search,+net_bind_service
exec setpriv --reuid="$shim_uid" --regid="$shim_uid" --clear-groups --bounding-set="$caps" --inh-caps="$caps" \
  --ambient-caps="$caps" node /app/apps/exec-shim/src/main.ts
