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
for proto in udp tcp; do
  set -- -d 127.0.0.11/32 -p "$proto" --dport 53 -m owner ! --uid-owner "$shim_uid" -j DNAT --to-destination 127.0.0.1:53
  iptables -t nat -C OUTPUT "$@" 2>/dev/null || iptables -t nat -I OUTPUT 1 "$@"
done
echo "exec-shim: 198.18.0.0/15 and default local, DNS to 127.0.0.1:53 (all but uid $shim_uid)"

caps=-all,+sys_ptrace,+dac_read_search,+net_bind_service
exec setpriv --reuid="$shim_uid" --regid="$shim_uid" --clear-groups --bounding-set="$caps" --inh-caps="$caps" \
  --ambient-caps="$caps" node /app/apps/exec-shim/src/main.ts
