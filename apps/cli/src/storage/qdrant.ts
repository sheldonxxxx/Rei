// Qdrant for one caller: collections made for it under names fixed in advance, and a JWT that names only those
// (docs/adr/0031). Qdrant's JWT RBAC is on and its API key, the master key, signs the tokens. Only a manage key can
// create a collection, so this CLI makes them; the caller then writes, searches and builds its own payload indexes.
//
// Every token also carries a `value_exists` claim on the caller's grant record, a point in `dodai_grants` with a random
// nonce: rotating writes a new nonce, so every older token stops working at once, and revoking clears it.
//
// The work runs in Dodai's one-off `qdrant-admin` container, on the storage network, which holds the API key in its
// own environment. This CLI sends it a list of requests on stdin and reads the results back; it never holds the key.
// The only secret that passes through is a new token, printed once. Every operation is safe to repeat.
import { createHash, randomBytes } from "node:crypto";
import type { Ctx } from "../ctx.ts";
import { StorageError, validateStorageId } from "./garage.ts";

export const GRANTS = "dodai_grants";

/** A collection to make: no dense vectors (for BM25 over a payload field), or a cosine vector of `dims`. */
export interface CollectionSpec {
  name: string;
  dims?: number;
}

/** A caller's grant record, the payload of its point in `dodai_grants`. */
export interface GrantRecord {
  caller: string;
  nonce: string;
  collections: CollectionSpec[];
  revoked: boolean;
}

export interface QdrantGrant {
  collections: CollectionSpec[];
  /** The collections this call made. */
  created: string[];
  token: string;
  /** A new nonce was written, so older tokens no longer work. */
  rotated: boolean;
}

export interface QdrantInfo {
  caller: string;
  revoked: boolean;
  collections: { name: string; dims?: number; points: number | undefined }[];
}

const SUFFIX = /^[a-z0-9_]{1,48}$/;
const MAX_DIMS = 65_536;

/**
 * Storage's id rule, so that `<id>_` can never be the start of another caller's prefix. `rei` and `dodai` are reserved:
 * Rei's collections are `rei_…` and the grant records are in `dodai_grants`.
 */
export function validateQdrantId(id: string): string | undefined {
  if (id === "rei" || id === "dodai") return `"${id}" is reserved`;
  if (id.includes("_"))
    return "an id with an underscore cannot have Qdrant collections (their names join the id and a suffix with _)";
  return validateStorageId(id);
}

/** `<id>_<suffix>` or `<id>_<suffix>:<dims>`. Returns the spec or what is wrong with it. */
export function parseCollection(id: string, raw: string): CollectionSpec | string {
  const [name = "", dims, extra] = raw.split(":");
  if (extra !== undefined) return `${raw}: use <name> or <name>:<dims>`;
  const prefix = `${id}_`;
  if (!name.startsWith(prefix) || !SUFFIX.test(name.slice(prefix.length)))
    return `${name || raw}: a collection of ${id} is named ${prefix}<suffix>, the suffix 1 to 48 lower-case letters, digits or _`;
  if (dims === undefined) return { name };
  const n = Number(dims);
  if (!/^\d+$/.test(dims) || !Number.isSafeInteger(n) || n < 1 || n > MAX_DIMS)
    return `${raw}: the dimensions must be a whole number from 1 to ${MAX_DIMS}`;
  return { name, dims: n };
}

export const describeCollection = (c: CollectionSpec): string =>
  c.dims === undefined ? `${c.name} (no dense vectors)` : `${c.name} (${c.dims}, cosine)`;

/** The grant record's point id: a UUID derived from the caller id, so one caller has one record. */
export function grantPointId(id: string): string {
  const d = createHash("sha1").update(`dodai-grant:${id}`).digest();
  d[6] = (d[6]! & 0x0f) | 0x50;
  d[8] = (d[8]! & 0x3f) | 0x80;
  const h = d.subarray(0, 16).toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

/** The claims of a caller's token: its collections, read and write, and its grant record as it is now. */
export function tokenClaims(record: GrantRecord): Record<string, unknown> {
  return {
    access: record.collections.map((c) => ({ collection: c.name, access: "rw" })),
    value_exists: {
      collection: GRANTS,
      matches: [
        { key: "caller", value: record.caller },
        { key: "nonce", value: record.nonce },
      ],
    },
  };
}

// The relay, as text: it runs in the qdrant-admin container with `node --input-type=module -e`. RELAY_CORE is plain
// JavaScript with no imports, so a test can evaluate it with its own fetch.
export const RELAY_CORE = String.raw`
function signJwt(claims, key, createHmac) {
  const part = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const body = part({ alg: "HS256", typ: "JWT" }) + "." + part(claims);
  return body + "." + createHmac("sha256", key).update(body).digest("base64url");
}
async function relay(steps, key, base, fetchFn, sign) {
  const results = [];
  for (const step of steps) {
    if (step.op === "sign") {
      results.push({ token: sign(step.claims) });
      continue;
    }
    let res;
    try {
      res = await fetchFn(base + step.path, {
        method: step.method,
        headers: { "api-key": key, "content-type": "application/json" },
        body: step.body === undefined ? undefined : JSON.stringify(step.body),
        signal: AbortSignal.timeout(30000),
      });
    } catch (cause) {
      return { results, error: "unreachable: " + (cause && cause.cause && cause.cause.code ? cause.cause.code : String(cause && cause.message)) };
    }
    const text = await res.text();
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = { text: text.slice(0, 300) }; }
    results.push({ status: res.status, body });
    const ok = (res.status >= 200 && res.status < 300) || (step.allow || []).includes(res.status);
    if (!ok) return { results, error: step.method + " " + step.path + " answered " + res.status };
  }
  return { results };
}
`;

export const RELAY = `${RELAY_CORE}
import { createHmac } from "node:crypto";
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const key = process.env.QDRANT__SERVICE__API_KEY || "";
if (!key) {
  process.stdout.write(JSON.stringify({ results: [], error: "the container has no QDRANT__SERVICE__API_KEY" }));
  process.exit(2);
}
const out = await relay(JSON.parse(Buffer.concat(chunks).toString("utf8")), key, process.env.QDRANT_URL, fetch, (claims) => signJwt(claims, key, createHmac));
process.stdout.write(JSON.stringify(out));
`;

export type Step =
  | { op: "http"; method: "GET" | "PUT" | "POST" | "DELETE"; path: string; body?: unknown; allow?: number[] }
  | { op: "sign"; claims: Record<string, unknown> };
export interface StepResult {
  status?: number;
  body?: unknown;
  token?: string;
}

const get = (path: string): Step => ({ op: "http", method: "GET", path, allow: [404] });
const KEYWORD = (field: string): Step => ({
  op: "http",
  method: "PUT",
  path: `/collections/${GRANTS}/index?wait=true`,
  body: { field_name: field, field_schema: "keyword" },
});

interface CollectionInfo {
  result?: { points_count?: number; config?: { params?: { vectors?: { size?: number; distance?: string } } } };
}

export class QdrantAdmin {
  readonly ctx: Ctx;
  readonly #nonce: () => string;
  constructor(ctx: Ctx, nonce: () => string = () => randomBytes(18).toString("base64url")) {
    this.ctx = ctx;
    this.#nonce = nonce;
  }

  /** Runs the steps in the qdrant-admin container. Stops at the first answer that is not 2xx or allowed, and throws. */
  async run(steps: Step[]): Promise<StepResult[]> {
    const r = await this.ctx.shared.run(
      ["run", "--rm", "--no-deps", "-T", "qdrant-admin", "--input-type=module", "-e", RELAY],
      { input: JSON.stringify(steps), timeoutMs: 120_000 },
    );
    let out: { results?: StepResult[]; error?: string } | undefined;
    try {
      out = JSON.parse(r.stdout.trim()) as typeof out;
    } catch {
      out = undefined;
    }
    if (!out) {
      const text = `${r.stderr}\n${r.stdout}`.trim();
      if (/no such service|not found|pull access denied|No such image/i.test(text))
        throw new StorageError(
          "Dodai has no qdrant-admin service or its image. Update and start Dodai with ./rei start, then try again.",
        );
      throw new StorageError(`qdrant-admin failed: ${text.split(/\r?\n/).at(-1)?.slice(0, 300) || `exit ${r.code}`}`);
    }
    if (out.error?.startsWith("unreachable"))
      throw new StorageError("Dodai's Qdrant is not reachable. Start it with ./rei start, then try again.");
    if (out.error) {
      const last = out.results?.at(-1)?.body as { status?: { error?: string } } | undefined;
      throw new StorageError(`Qdrant: ${out.error}${last?.status?.error ? ` (${last.status.error})` : ""}`);
    }
    return out.results ?? [];
  }

  async record(id: string): Promise<GrantRecord | undefined> {
    const [r] = await this.run([get(`/collections/${GRANTS}/points/${grantPointId(id)}`)]);
    if (r?.status !== 200) return undefined;
    const p = (r.body as { result?: { payload?: Partial<GrantRecord> } } | null)?.result?.payload;
    if (!p || p.caller !== id) return undefined;
    return {
      caller: id,
      nonce: String(p.nonce ?? ""),
      collections: Array.isArray(p.collections) ? p.collections : [],
      revoked: p.revoked === true,
    };
  }

  private async writeRecord(record: GrantRecord, extra: Step[]): Promise<StepResult[]> {
    const [grants] = await this.run([get(`/collections/${GRANTS}`)]);
    const setup: Step[] =
      grants?.status === 200
        ? []
        : [{ op: "http", method: "PUT", path: `/collections/${GRANTS}`, body: { vectors: {} } }];
    return this.run([
      ...setup,
      KEYWORD("caller"),
      KEYWORD("nonce"),
      {
        op: "http",
        method: "PUT",
        path: `/collections/${GRANTS}/points?wait=true`,
        body: { points: [{ id: grantPointId(record.caller), vector: {}, payload: record }] },
      },
      ...extra,
    ]);
  }

  /**
   * Makes the collections that are missing, records them in the caller's grant (with the ones it had), and signs a token
   * for all of them. A new nonce only when there was none or `rotate` is set. A collection that exists and is not in
   * the caller's record, or exists with other vectors, is refused before anything is written.
   */
  async grant(id: string, wanted: CollectionSpec[], opts: { rotate?: boolean } = {}): Promise<QdrantGrant> {
    const before = await this.record(id);
    if (before?.revoked)
      throw new StorageError(
        `${id}'s Qdrant access is revoked. Purge it (./rei callers purge ${id}) before granting again.`,
      );
    const collections = [...(before?.collections ?? [])];
    for (const c of wanted) {
      const had = collections.find((x) => x.name === c.name);
      if (had && had.dims !== c.dims)
        throw new StorageError(
          `${c.name} is already ${id}'s as ${describeCollection(had)}; a new size needs a new name.`,
        );
      if (!had) collections.push(c);
    }
    if (collections.length === 0)
      throw new StorageError(
        `${id} has no Qdrant collections. Give it some: ./rei callers set ${id} --qdrant ${id}_<name>`,
      );

    const infos = await this.run(collections.map((c) => get(`/collections/${c.name}`)));
    const missing: CollectionSpec[] = [];
    collections.forEach((c, i) => {
      const r = infos[i];
      if (r?.status === 404) {
        missing.push(c);
        return;
      }
      const owned = before?.collections.some((x) => x.name === c.name);
      if (!owned) throw new StorageError(`${c.name} already exists and is not ${id}'s, so it cannot be granted.`);
      const vectors = (r?.body as CollectionInfo | null)?.result?.config?.params?.vectors;
      const size = typeof vectors?.size === "number" ? vectors.size : undefined;
      if (size !== c.dims)
        throw new StorageError(
          `${c.name} exists with ${size === undefined ? "no dense vectors" : `${size} dimensions`}, not as asked.`,
        );
    });

    const rotated = opts.rotate === true || !before?.nonce;
    const record: GrantRecord = {
      caller: id,
      nonce: rotated ? this.#nonce() : before!.nonce,
      collections,
      revoked: false,
    };
    const results = await this.writeRecord(record, [
      ...missing.map(
        (c): Step => ({
          op: "http",
          method: "PUT",
          path: `/collections/${c.name}`,
          body: { vectors: c.dims === undefined ? {} : { size: c.dims, distance: "Cosine" } },
        }),
      ),
      { op: "sign", claims: tokenClaims(record) },
    ]);
    const token = results.at(-1)?.token;
    if (!token) throw new StorageError("qdrant-admin did not return a token");
    return { collections, created: missing.map((c) => c.name), token, rotated };
  }

  /** A new nonce and token; every older token stops working. */
  async rotate(id: string): Promise<QdrantGrant> {
    const before = await this.record(id);
    if (!before)
      throw new StorageError(
        `${id} has no Qdrant collections. Give it some: ./rei callers set ${id} --qdrant ${id}_<name>`,
      );
    return this.grant(id, [], { rotate: true });
  }

  /** Clears the nonce, so no token of the caller's works. The collections stay. False when there was nothing to revoke. */
  async revoke(id: string): Promise<boolean> {
    const before = await this.record(id);
    if (!before || before.revoked) return false;
    await this.writeRecord({ ...before, nonce: "", revoked: true }, []);
    return true;
  }

  async info(id: string): Promise<QdrantInfo | undefined> {
    const record = await this.record(id);
    if (!record) return undefined;
    return { caller: id, revoked: record.revoked, collections: await this.counts(record.collections) };
  }

  private async counts(collections: CollectionSpec[]): Promise<QdrantInfo["collections"]> {
    if (collections.length === 0) return [];
    const infos = await this.run(collections.map((c) => get(`/collections/${c.name}`)));
    return collections.map((c, i) => ({
      ...c,
      points: infos[i]?.status === 200 ? (infos[i]?.body as CollectionInfo | null)?.result?.points_count : undefined,
    }));
  }

  /** Every grant record, by caller id. */
  async list(): Promise<QdrantInfo[]> {
    const [r] = await this.run([
      {
        op: "http",
        method: "POST",
        path: `/collections/${GRANTS}/points/scroll`,
        body: { limit: 1000, with_payload: true, with_vector: false },
        allow: [404],
      },
    ]);
    if (r?.status !== 200) return [];
    const points =
      (r.body as { result?: { points?: { payload?: Partial<GrantRecord> }[] } } | null)?.result?.points ?? [];
    const records = points
      .map((p) => p.payload)
      .filter((p): p is Partial<GrantRecord> & { caller: string } => typeof p?.caller === "string")
      .sort((a, b) => a.caller.localeCompare(b.caller));
    const out: QdrantInfo[] = [];
    for (const p of records)
      out.push({
        caller: p.caller,
        revoked: p.revoked === true,
        collections: await this.counts(Array.isArray(p.collections) ? p.collections : []),
      });
    return out;
  }

  /** Drops a revoked caller's collections and its grant record. */
  async purge(id: string): Promise<string[]> {
    const record = await this.record(id);
    if (!record) return [];
    if (!record.revoked) throw new StorageError(`${id} still has Qdrant access. Run ./rei callers revoke ${id} first.`);
    await this.run([
      ...record.collections.map(
        (c): Step => ({ op: "http", method: "DELETE", path: `/collections/${c.name}`, allow: [404] }),
      ),
      {
        op: "http",
        method: "POST",
        path: `/collections/${GRANTS}/points/delete?wait=true`,
        body: { points: [grantPointId(id)] },
      },
    ]);
    return record.collections.map((c) => c.name);
  }
}
