#!/bin/sh
# The exec-pod container's entrypoint (ADR 0040). The container is there to own the network and process namespaces that exec
# and exec-shim run in, so it must not end with either of them, or with the guard: this loop starts the guard again.
# compose runs it under docker-init, which collects the processes that commands leave behind.
trap 'exit 0' TERM INT
while :; do
  node /app/apps/exec-shim/src/pod/main.ts &
  wait $!
  sleep 1
done
