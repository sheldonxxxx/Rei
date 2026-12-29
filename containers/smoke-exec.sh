#!/usr/bin/env bash
# Checks the sandbox wiring on the running stack (run it on the machine where docker runs, from any directory):
#   containers/smoke-exec.sh
# The control plane can ssh into exec with its mounted key and the pinned host key; the sandbox is locked down; exec cannot
# reach the control plane or the gateway, and its only way out is the egress proxy: through the proxy variables, or
# directly through the exec shim (ADR 0025), which runs as its own uid with three capabilities and hands every connection
# to the proxy with the run's token. Prints PASS/FAIL lines only, never a key or a token. Exit status 1 if anything failed. REI_ENV_DIR, REI_PROJECT and REI_NET pick
# the stack the way ./rei does (stack-env.sh).
set -uo pipefail
source "$(dirname "$0")/stack-env.sh"
cd "$(dirname "$0")"
failures=0
report() { # description, "ok" or anything else
  if [[ $2 == ok ]]; then echo "PASS  $1"; else echo "FAIL  $1"; failures=$((failures + 1)); fi
}

# Runs $1 in exec the way the control plane does: ssh with the client key from /run/exec-keys, host key pinned from the
# mounted public key (a known_hosts file built here, nothing scanned). Prints the remote output; exit status is ssh's.
control_ssh() {
  "${compose[@]}" exec -T control sh -c '
    kh=$(mktemp)
    printf "[exec]:2222 %s\n" "$(cut -d" " -f1,2 /run/exec-keys/host_ed25519_key.pub)" > "$kh"
    ssh -i /run/exec-keys/id_ed25519 -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes \
      -o UserKnownHostsFile="$kh" -o ConnectTimeout=5 -p 2222 agent@exec "$1"
    status=$?
    rm -f "$kh"
    exit $status
  ' sh "$1" 2>&1
}

running=$("${compose[@]}" ps --status running --services 2>/dev/null | grep -cE '^(control|exec|exec-pod|exec-shim|egress)$')
report "control, exec, exec-pod, exec-shim and egress are running" "$([[ $running == 5 ]] && echo ok)"

out=$(control_ssh 'echo "$(id -un):$(id -u)"')
report "control reaches exec over ssh as agent (uid 1000) with the pinned host key" "$([[ $out == "agent:1000" ]] && echo ok)"

# A different pinned key must be refused: proves StrictHostKeyChecking is in force.
if "${compose[@]}" exec -T control sh -c '
  kh=$(mktemp)
  ssh-keygen -q -t ed25519 -N "" -f "$kh.k"
  printf "[exec]:2222 %s\n" "$(cut -d" " -f1,2 "$kh.k.pub")" > "$kh"
  ssh -i /run/exec-keys/id_ed25519 -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile="$kh" \
    -o ConnectTimeout=5 -p 2222 agent@exec true
  status=$?
  rm -f "$kh" "$kh.k" "$kh.k.pub"
  exit $status' >/dev/null 2>&1; then report "ssh with a wrong pinned host key is refused" fail; else report "ssh with a wrong pinned host key is refused" ok; fi

# Hardening, seen from inside the sandbox.
out=$(control_ssh 'f=/workspace/.smoke.$$; touch "$f" && rm "$f" && echo writable')
report "/workspace is writable" "$([[ $out == writable ]] && echo ok)"
out=$(control_ssh 'touch /etc/.smoke 2>/dev/null && echo writable || echo read-only')
report "the root filesystem is read-only" "$([[ $out == read-only ]] && echo ok)"
out=$(control_ssh 'cp /bin/true /tmp/.smoke; bash -c /tmp/.smoke 2>/dev/null && echo ran || echo blocked; rm -f /tmp/.smoke')
report "/tmp is noexec" "$([[ $out == blocked ]] && echo ok)"
out=$(control_ssh 'grep -E "^(Cap(Eff|Bnd)):" /proc/self/status | tr -d "\t" | tr "\n" " "')
report "exec has no capabilities" "$([[ $out == "CapEff:0000000000000000 CapBnd:0000000000000000 " ]] && echo ok)"

# No way into the stack: every one of these must fail from inside exec (the name does not resolve, or the port is not 80
# or 443 and the connection is refused).
for destination in control:8787 gateway:8780 $net.235.2:8780 $net.234.2:8781 $net.231.10:8787 1.1.1.1:22; do
  out=$(control_ssh "timeout 6 bash -c 'exec 3<>/dev/tcp/${destination%:*}/${destination#*:}' >/dev/null 2>&1 && echo reached || echo blocked")
  report "exec cannot reach $destination directly" "$([[ $out == blocked ]] && echo ok)"
done
exec_pod_id=$("${compose[@]}" ps -q exec-pod 2>/dev/null)
exec_cidr=$([[ -n $exec_pod_id ]] && docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}/{{.IPPrefixLen}}{{"\n"}}{{end}}' "$exec_pod_id" 2>/dev/null | awk 'NF{print; exit}')
exec_gw=$([[ $exec_cidr == */* ]] && "${compose[@]}" exec -T control node -e '
  const [ipStr, prefixStr] = (process.argv[1] ?? "").split("/");
  const octets = (ipStr ?? "").split(".").map(Number);
  const prefix = Number(prefixStr);
  if (octets.length !== 4 || octets.some((o) => Number.isNaN(o) || o < 0 || o > 255) || !(prefix >= 1 && prefix <= 30)) process.exit(1);
  const ip = (((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0);
  const mask = (0xffffffff << (32 - prefix)) >>> 0;
  const gw = ((ip & mask) + 1) >>> 0;
  console.log(`${(gw >>> 24) & 255}.${(gw >>> 16) & 255}.${(gw >>> 8) & 255}.${gw & 255}`);
' "$exec_cidr" 2>/dev/null | tr -d '\r')
if [[ -n $exec_gw ]]; then
  for port in 22 3128; do
    out=$(control_ssh "timeout 6 bash -c 'exec 3<>/dev/tcp/$exec_gw/$port' >/dev/null 2>&1 && echo reached || echo blocked")
    report "exec cannot reach the exec-net bridge gateway ($exec_gw:$port)" "$([[ $out == blocked ]] && echo ok)"
  done
else
  report "could not determine the exec-net bridge gateway address" fail
fi

# The exec shim: outside names get fake addresses, the proxy's own name its real one, other stack names none.
out=$(control_ssh 'getent ahostsv4 example.com | head -n 1 | cut -d" " -f1')
report "an outside name resolves to a fake address in 198.18.0.0/15 ($out)" "$([[ $out == 198.1[89].* ]] && echo ok)"
out=$(control_ssh 'getent ahostsv4 egress | head -n 1 | cut -d" " -f1')
report "egress resolves to its real address ($out)" "$([[ -n $out && $out != 198.1[89].* ]] && echo ok)"
out=$(control_ssh 'getent hosts control >/dev/null && echo resolved || echo none')
report "a stack service name does not resolve in the sandbox" "$([[ $out == none ]] && echo ok)"
# It runs as its own uid with exactly SYS_PTRACE, DAC_READ_SEARCH and NET_BIND_SERVICE in every set, and the agent cannot
# signal it.
out=$(control_ssh 'p=$(pgrep -u 10053 -f exec-shim | head -n 1); [ -n "$p" ] || exit; grep -E "^(Uid|Cap(Inh|Prm|Eff|Bnd|Amb)|NoNewPrivs):" /proc/$p/status | tr -s "\t" " " | tr "\n" " "; kill -0 "$p" 2>/dev/null && echo signalled || echo protected')
report "the shim is uid 10053 with only its three capabilities and no-new-privileges, out of the agent's reach" \
  "$([[ $out == "Uid: 10053 10053 10053 10053 CapInh: 0000000000080404 CapPrm: 0000000000080404 CapEff: 0000000000080404 CapBnd: 0000000000080404 CapAmb: 0000000000080404 NoNewPrivs: 1 protected" ]] && echo ok)"
# The guard (ADR 0040) ends a command that takes too many processes; it runs as root with only KILL, and a command cannot
# end it.
out=$(control_ssh 'p=$(pgrep -u 0 -f exec-shim/src/pod/main.ts | head -n 1); [ -n "$p" ] || exit; grep -E "^(CapEff|CapBnd|NoNewPrivs):" /proc/$p/status | tr -s "\t" " " | tr "\n" " "; kill -0 "$p" 2>/dev/null && echo signalled || echo protected')
report "the process guard runs with only KILL, out of the agent's reach" \
  "$([[ $out == "CapEff: 0000000000000020 CapBnd: 0000000000000020 NoNewPrivs: 1 protected" ]] && echo ok)"
# A program without the run's token is cut off by the shim; with a token the proxy does not know, the shim hands it over and
# the proxy refuses it (403, passed on to a plain-HTTP client), so the whole path to the control plane's decision works.
out=$(control_ssh "env -u REI_EGRESS_TOKEN curl -s -o /dev/null -m 8 -w '%{http_code}' http://example.com/")
report "a direct connection without REI_EGRESS_TOKEN is closed by the shim" "$([[ $out == 000 ]] && echo ok)"
out=$(control_ssh "REI_EGRESS_TOKEN=not-a-token curl -s -o /dev/null -m 8 -w '%{http_code}' http://example.com/")
report "a direct connection reaches the proxy, which refuses (403) a token the control plane does not know" "$([[ $out == 403 ]] && echo ok)"
out=$(control_ssh "REI_EGRESS_TOKEN=not-a-token curl -s -o /dev/null -m 8 -w '%{http_code}' http://1.1.1.1/")
report "a literal outside address takes the same path (403 for an unknown token)" "$([[ $out == 403 ]] && echo ok)"

# The proxy is the way out, and it asks for credentials, then the control plane (a made-up token is not a running task).
out=$(control_ssh "curl -s -o /dev/null -m 8 -w '%{http_code}' -x http://egress:3128 http://example.com/")
report "the egress proxy answers 407 without a token" "$([[ $out == 407 ]] && echo ok)"
out=$(control_ssh "curl -s -o /dev/null -m 8 -w '%{http_connect}' -x http://run:not-a-token@egress:3128 https://example.com/")
report "the egress proxy refuses (403) a token the control plane does not know" "$([[ $out == 403 ]] && echo ok)"

echo
if ((failures)); then echo "$failures check(s) failed"; exit 1; fi
echo "all checks passed"
