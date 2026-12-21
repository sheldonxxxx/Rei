# Frozen servers

Each folder here holds the contract and sample answers a server release published (`scripts/freeze-server.mjs`). `npm run contract:compat`, the server's response-fixture test and the Mac app's checks compare the current contract with every frozen server whose protocol is still supported (`MIN_CLIENT_PROTOCOL` or `MIN_SERVER_PROTOCOL` in `packages/protocol/src/contract/version.ts`).

Protocol 3 dropped support for every earlier protocol, so v0.3.1 (protocol 1) was removed. The next release is frozen here as part of its version bump ([versioning](../../../../docs/versioning.md)).
