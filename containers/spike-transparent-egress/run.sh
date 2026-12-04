#!/usr/bin/env bash
# The ADR 0025 spike. Builds and starts its own compose project (compose.yaml: hardened exec, the exec shim from this
# checkout, the real egress image, a stand-in decide socket), runs checks.sh in the sandbox as uid 1000, then recreates
# exec's namespaces four ways and checks the shim comes back with its route and DNS rules. Needs rei/exec:dev and
# rei/egress:dev (./rei setup builds them). Leaves the project running; `docker compose -p rei-spike-egress down -v` removes it.
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
C() { docker compose -f "$here/compose.yaml" "$@"; }
status=0
C up -d --build exec exec-shim egress >/dev/null 2>&1 || { C up -d --build exec exec-shim egress; exit 1; }
sleep 3
run_checks() { docker exec -u 1000 rei-spike-egress-exec-1 bash /spike/checks.sh; }
quick() {
  docker exec -u 1000 -e REI_EGRESS_TOKEN=spike-any rei-spike-egress-exec-1 \
    curl -s -o /dev/null -w '%{http_code}' --max-time 20 https://example.com/
}
# Polls until the transparent path answers 200 again, printing how long it took.
recovered() {
  local start=$SECONDS got
  for _ in $(seq 1 30); do
    got="$(quick 2>/dev/null)"
    [ "$got" = 200 ] && { echo "PASS  $1: back after $((SECONDS - start)) s"; return 0; }
    sleep 1
  done
  echo "FAIL  $1: last answer '$got'"; return 1
}
echo "=== checks"
run_checks || status=1
echo "=== what the local default route must not break"
# Docker's embedded DNS, as the shim's own uid asks it (its lookups are not steered).
got="$(docker exec rei-spike-egress-exec-shim-1 setpriv --reuid=10053 --regid=10053 --clear-groups getent hosts egress 2>&1)"
[[ "$got" == [0-9]* ]] && echo "PASS  127.0.0.11 still answers the shim's uid ($got)" || { echo "FAIL  docker dns: $got"; status=1; }
# Inbound connections from exec-net, as the control plane's ssh to exec:2222: a listener as uid 1000, reached from egress.
docker exec -d -u 1000 -w /home/agent rei-spike-egress-exec-1 python3 -m http.server 2222 --bind 0.0.0.0
sleep 1
got="$(docker exec rei-spike-egress-egress-1 node -e "fetch('http://exec:2222/').then(r => console.log(r.status), e => console.log('error', e.cause?.code))")"
[ "$got" = 200 ] && echo "PASS  an inbound connection from exec-net to exec:2222 is answered (control's ssh path)" \
  || { echo "FAIL  inbound: $got"; status=1; }
echo "=== after the drop"
shim_pid="$(docker exec rei-spike-egress-exec-1 pgrep -u 10053 -f exec-shim | head -1)"
st="$(docker exec rei-spike-egress-exec-1 grep -E '^(Uid|CapInh|CapPrm|CapEff|CapBnd|CapAmb|NoNewPrivs):' "/proc/$shim_pid/status" | tr -s '\t' ' ')"
echo "$st" | sed 's/^/      /'
want="Uid: 10053 10053 10053 10053
CapInh: 0000000000080404
CapPrm: 0000000000080404
CapEff: 0000000000080404
CapBnd: 0000000000080404
CapAmb: 0000000000080404
NoNewPrivs: 1"
[ "$st" = "$want" ] && echo "PASS  the running shim is uid 10053 with exactly SYS_PTRACE, DAC_READ_SEARCH, NET_BIND_SERVICE in every set" \
  || { echo "FAIL  shim privileges"; status=1; }
# The same drop start.sh makes, then an attempt to change exec's namespace as the dropped process.
keep=-all,+sys_ptrace,+dac_read_search,+net_bind_service
got="$(docker exec rei-spike-egress-exec-shim-1 setpriv --reuid=10053 --regid=10053 --clear-groups --bounding-set=$keep \
  --inh-caps=$keep --ambient-caps=$keep sh -c 'ip route add local 203.0.113.0/24 dev lo 2>&1; echo "route=$?";
  iptables -t nat -A OUTPUT -d 203.0.113.1 -j ACCEPT 2>&1; echo "iptables=$?"' | tr '\n' ' ')"
[[ "$got" == *"route=2"* || "$got" == *"route=1"* ]] && [[ "$got" == *"iptables="[1-9]* ]] \
  && echo "PASS  after the drop it cannot add a route or an iptables rule ($got)" || { echo "FAIL  after drop: $got"; status=1; }
# Its own check fails closed: started without SETPCAP (bounding set left as it was), it refuses to run.
docker run --rm --network container:rei-spike-egress-exec-1 --pid container:rei-spike-egress-exec-1 --read-only \
  --cap-drop ALL --cap-add NET_ADMIN --cap-add SETUID --cap-add SETGID --cap-add SYS_PTRACE --cap-add DAC_READ_SEARCH \
  --cap-add NET_BIND_SERVICE --security-opt no-new-privileges:true -e SHIM_PORTS=8081 rei-spike-egress/exec-shim:dev \
  >/tmp/noscap.log 2>&1; code=$?
grep -q '"reason":"CapBnd:0x' /tmp/noscap.log && [ "$code" != 0 ] \
  && echo "PASS  without SETPCAP the shim exits $code ($(grep -o '"reason":"[^"]*"' /tmp/noscap.log))" \
  || { echo "FAIL  fail-closed: exit $code"; cat /tmp/noscap.log; status=1; }
rm -f /tmp/noscap.log
rules() {
  docker exec rei-spike-egress-exec-shim-1 sh -c 'ip route show table local | grep -c "^local 198.18.0.0/15";
    ip route show table main | grep -c "^local default"; iptables -t nat -S OUTPUT | grep -c "uid-owner 10053"' 2>/dev/null | tr '\n' ' '
}
docker restart rei-spike-egress-exec-shim-1 >/dev/null; sleep 2
[ "$(rules)" = "1 1 2 " ] && echo "PASS  a shim restart re-applies the setup without duplicating it (routes and DNS rules: $(rules))" \
  || { echo "FAIL  idempotent: $(rules)"; status=1; }
docker restart rei-spike-egress-exec-1 >/dev/null; start=$SECONDS; got=""
for _ in $(seq 1 20); do got="$(rules)"; [ "$got" = "1 1 2 " ] && break; sleep 0.5; done
[ "$got" = "1 1 2 " ] && echo "PASS  after docker restart exec the routes and DNS rules are back within $((SECONDS - start)) s" \
  || { echo "FAIL  rules after restart: '$got'"; status=1; }
echo "=== exec's namespaces recreated"
docker restart rei-spike-egress-exec-1 >/dev/null; recovered "docker restart exec" || status=1
# A crash: pid 1 exits (compose.yaml traps SIGTERM like sshd), and Docker's restart policy restarts exec and the shim.
for i in 1 2 3 4 5; do
  docker exec -u 1000 rei-spike-egress-exec-1 kill -TERM 1
  sleep 2; recovered "exec crashed ($i), restarted by the restart policies" || status=1
done
C restart exec >/dev/null 2>&1; recovered "docker compose restart exec" || status=1
# A new exec container (a new image, as ./rei setup brings it): compose recreates the shim with it when the whole
# project is brought up. (`up -d exec` alone would leave the shim joined to the removed container until the next `up -d`.)
C up -d --force-recreate >/dev/null 2>&1; recovered "docker compose up -d --force-recreate (new exec container)" || status=1
echo "=== egress lines (host names only, as the proxy saw them)"
docker logs rei-spike-egress-egress-1 2>&1 | grep -o '"event":"egress\.[a-z]*","host":"[^"]*","port":[0-9]*' | sort | uniq -c
echo "=== shim lines"
docker logs rei-spike-egress-exec-shim-1 2>&1 | grep -o '"event":"shim\.[a-z_]*"[^}]*' | sed 's/"durationMs":[0-9]*//' | sort | uniq -c | sort -rn | head -20
exit $status
