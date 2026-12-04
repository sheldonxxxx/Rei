#!/usr/bin/env bash
# Runs inside the spike's sandbox as uid 1000 (run.sh: docker exec -u 1000). No proxy variables are set unless a check
# sets them. REI_EGRESS_TOKEN is spike-any (Any mode) unless a check sets another one. Prints PASS/FAIL per check.
set -u
export REI_EGRESS_TOKEN=spike-any
unset HTTP_PROXY HTTPS_PROXY http_proxy https_proxy NODE_USE_ENV_PROXY ALL_PROXY all_proxy
cd /home/agent
fails=0
pass() { echo "PASS  $1"; }
fail() { echo "FAIL  $1: $2"; fails=$((fails + 1)); }
# expect <name> <expected output> <command...>: the command's trimmed stdout must equal the expected text.
expect() {
  local name="$1" want="$2"; shift 2
  local got; got="$("$@" 2>&1 | tail -n 1 | tr -d '\r')"
  [ "$got" = "$want" ] && pass "$name ($got)" || fail "$name" "got '$got', want '$want'"
}
code() { curl -sS -o /dev/null -w '%{http_code}' --max-time 20 "$@"; }
elapsed() { local s; s=$(date +%s%N); "$@" >/dev/null 2>&1; echo $(( ($(date +%s%N) - s) / 1000000 )); }

echo "== DNS"
fake="$(getent ahostsv4 example.com | awk 'NR==1{print $1}')"
[[ "$fake" == 198.1[89].* ]] && pass "example.com resolves to a fake address ($fake)" || fail "fake address" "$fake"
again="$(getent ahostsv4 example.com | awk 'NR==1{print $1}')"
[ "$again" = "$fake" ] && pass "the same name keeps its address" || fail "stable address" "$again"
v6="$(python3 -c "import socket; print(sorted({a[0].name for a in socket.getaddrinfo('example.com', 443)}))")"
[ "$v6" = "['AF_INET']" ] && pass "getaddrinfo returns IPv4 only ($v6)" || fail "no AAAA" "$v6"
eg="$(getent ahostsv4 egress | awk 'NR==1{print $1}')"
[[ -n "$eg" && "$eg" != 198.1[89].* ]] && pass "egress resolves to its real address ($eg)" || fail "egress address" "$eg"
getent hosts exec-shim >/dev/null && fail "stack names" "exec-shim resolved" || pass "a stack service name does not resolve"
getent hosts localhost.localhost >/dev/null && fail "localhost suffix" "resolved" || pass "*.localhost does not resolve"

eg_port="$(timeout 5 bash -c 'exec 3<>/dev/tcp/egress/3128 && echo open' 2>&1)"
[ "$eg_port" = open ] && pass "egress:3128 is reached directly over exec-net (not through the local default route)" || fail "egress port" "$eg_port"

echo "== Programs that ignore proxy settings (Any)"
expect "curl https, no proxy variables" 200 code https://example.com/
expect "curl http (port 80)" 200 code http://example.com/
expect "python urllib" 200 python3 -c "import urllib.request; print(urllib.request.urlopen('https://example.com/', timeout=20).status)"
expect "node fetch without NODE_USE_ENV_PROXY" 200 node -e "fetch('https://example.com/').then(r => console.log(r.status), e => console.log('error', e.cause?.code ?? e.message))"
expect "go static client (own transport, pure-Go resolver)" 200 /opt/spike/goclient https://example.com/
expect "curl https to a literal public address (its redirect)" 301 code https://1.1.1.1/
expect "go static client to a literal public address" 200 /opt/spike/goclient https://1.1.1.1/
rm -rf hw; git clone -q --depth 1 https://github.com/octocat/Hello-World hw 2>&1 | tail -1
[ -f hw/README ] && pass "git clone https://github.com/..." || fail "git clone" "no README"
if uv venv -q venv 2>/dev/null && VIRTUAL_ENV=venv uv pip install -q aiohttp 2>&1 | tail -1; then
  expect "uv pip install (no proxy variables) + aiohttp without trust_env" 200 venv/bin/python -c "
import asyncio, aiohttp
async def main():
    async with aiohttp.ClientSession() as s:
        async with s.get('https://example.com/') as r: print(r.status)
asyncio.run(main())"
else fail "uv pip install aiohttp" "install failed"; fi

echo "== Refusals"
ms="$(elapsed env -u REI_EGRESS_TOKEN curl -sS --max-time 10 https://example.com/)"
env -u REI_EGRESS_TOKEN curl -sS --max-time 10 https://example.com/ >/dev/null 2>&1 && fail "no token" "connected" \
  || pass "no REI_EGRESS_TOKEN: refused (${ms} ms)"
ms="$(elapsed curl -sS --max-time 10 https://example.com:8443/)"
[ "$ms" -lt 1000 ] && pass "another port to a fake address is refused at once (${ms} ms)" || fail "other port" "${ms} ms"
udp="$(python3 -c "
import socket
s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); s.settimeout(3); s.connect(('$fake', 443)); s.send(b'quic')
try: s.recv(10); print('answered')
except ConnectionRefusedError: print('refused')
except TimeoutError: print('timeout')")"
[ "$udp" = refused ] && pass "UDP 443 (QUIC) gets port-unreachable, so HTTP/3 falls back" || fail "udp" "$udp"
expect "Block: https refused" 000 env REI_EGRESS_TOKEN=spike-block curl -s -o /dev/null -w '%{http_code}' --max-time 10 https://example.com/
body="$(REI_EGRESS_TOKEN=spike-block curl -s --max-time 10 http://example.com/)"
[[ "$body" == *"sandbox network is Block"* ]] && pass "Block: http gets the proxy's refusal text" || fail "block text" "$body"
expect "Whitelist: listed host" 200 env REI_EGRESS_TOKEN=spike-whitelist curl -s -o /dev/null -w '%{http_code}' --max-time 20 https://example.com/
expect "Whitelist: unlisted host refused" 000 env REI_EGRESS_TOKEN=spike-whitelist curl -s -o /dev/null -w '%{http_code}' --max-time 10 https://www.wikipedia.org/
expect "Block: a literal public address refused" 000 env REI_EGRESS_TOKEN=spike-block curl -s -o /dev/null -w '%{http_code}' --max-time 10 https://1.1.1.1/
ms="$(elapsed curl -sS --max-time 10 https://1.1.1.1:8443/)"
[ "$ms" -lt 1000 ] && pass "another port to a literal address is refused at once (${ms} ms)" || fail "literal other port" "${ms} ms"
body="$(curl -s --max-time 10 http://10.89.231.10/)"
[[ "$body" == *"stack's own networks"* ]] && pass "a stack network address reaches the shim and egress refuses it" || fail "stack network" "$body"
v6="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 'https://[2606:4700:4700::1111]/' 2>&1)"
[ "$v6" = 000 ] && pass "a literal IPv6 address has no route" || fail "ipv6" "$v6"

echo "== The proxy variables still work"
expect "curl with HTTPS_PROXY" 200 env HTTPS_PROXY="http://run:spike-any@egress:3128" curl -s -o /dev/null -w '%{http_code}' --max-time 20 https://example.com/
expect "node fetch with NODE_USE_ENV_PROXY" 200 env NODE_USE_ENV_PROXY=1 HTTPS_PROXY="http://run:spike-any@egress:3128" node -e "fetch('https://example.com/').then(r => console.log(r.status), e => console.log('error', e.message))"
expect "a literal address through HTTPS_PROXY" 200 env HTTPS_PROXY="http://run:spike-any@egress:3128" curl -s -o /dev/null -w '%{http_connect}' --max-time 20 https://1.1.1.1/

echo "== The agent cannot touch the shim"
shim="$(pgrep -u 10053 -f exec-shim | head -1)"
[ -n "$shim" ] && pass "shim visible as pid $shim, uid $(stat -c %u /proc/"$shim")" || fail "shim pid" "not found"
kill -0 "$shim" 2>/dev/null && fail "signal" "kill -0 worked" || pass "uid 1000 cannot signal it"
cat /proc/"$shim"/environ >/dev/null 2>&1 && fail "environ" "readable" || pass "uid 1000 cannot read its environment"
pt="$(python3 -c "
import ctypes, os; libc = ctypes.CDLL(None, use_errno=True)
r = libc.ptrace(16, $shim, 0, 0); print(r, os.strerror(ctypes.get_errno()))")"
[[ "$pt" == "-1 "* ]] && pass "uid 1000 cannot ptrace it ($pt)" || fail "ptrace" "$pt"
echo "== $fails failed"
exit $((fails > 0))
