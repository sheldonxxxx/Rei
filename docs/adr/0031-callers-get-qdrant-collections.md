# Callers get Qdrant collections

Status: accepted (2026-12-13). Carries out the Qdrant step that [ADR 0021](0021-storage-is-a-dodai-service.md) left for when a caller needs vectors. Caller guide: [docs/gateway-callers.md](../gateway-callers.md#vector-search).

A caller that wants BM25 and dense search over its own data would otherwise run its own vector store. Dodai already runs one for Rei's history search, so callers get collections in it, isolated by Qdrant's own access control.

## Decisions

- **Qdrant's JWT RBAC.** Qdrant runs with `JWT_RBAC` on. Its API key stays the master key: Rei keeps using it unchanged, and it signs callers' tokens. Rei is not moved to a token of its own: it creates and drops dense collections, which needs global manage access, and a global-manage token can do what the key can.
- **A caller's token names its collections by exact name, read-write, and nothing else.** That lets it write, search and build payload indexes (including the BM25 full-text index) in them, and nothing outside them. Qdrant's access lists have no prefixes and only a manage key can create a collection, so the CLI creates a caller's collections (`--qdrant <name>[:<dims>]`) under names fixed in advance, `<id>_<suffix>`. The id cannot contain `_`, so one caller's prefix is never the start of another's; `rei` and `dodai` are reserved.
- **Revocation through a grant record, not expiry.** Each token carries a `value_exists` claim on the caller's point in `dodai_grants` (caller id and a random nonce). Rotating writes a new nonce and every older token is refused at once; revoking clears it. No caller token names `dodai_grants`. Tokens do not expire, because revocation is immediate without it and an expiring token would need a renewal path into every caller.
- **Admin in a one-off container.** `./rei callers` runs Dodai's `qdrant-admin` (the gateway image, for its Node, on `rei-storage` only, profile `admin`), which holds the API key in its own environment, makes the requests and signs the token. The host CLI never reads the key, as with Garage's `json-api`.
- **Qdrant joins `rei-storage-shared`.** The egress proxy and the reader already refuse that subnet, so agents cannot reach it. On the network, the token is the boundary, as the S3 key is for Garage.

## Consequences

- A caller gets vector search for the price of `./rei callers add <id> --qdrant <id>_lexical_v1 --qdrant <id>_dense_v1:<dims>`; a new embedding model means `set --qdrant` with a new name.
- Callers' collections are derived data. Dodai's backup covers them only as part of the Qdrant volume; a caller rebuilds from its own database.
- Qdrant 1.20 answers `GET /telemetry` to a collection token, filtered to that token's collections; `containers/smoke-storage/run.sh` checks that it shows nothing else, along with the rest of the isolation.
- Changing Qdrant's API key invalidates every caller token, as it would orphan nothing else: callers need `set --qdrant` again.
