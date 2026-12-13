// A Qdrant behind the qdrant-admin container: `docker compose ... run --rm --no-deps -T qdrant-admin` is answered by
// the real relay (RELAY_CORE) with a fetch that talks to an in-memory Qdrant, so the requests the CLI sends, the key
// header and the signing are all exercised.
import { createHmac } from "node:crypto";
import { expect } from "vitest";
import { RELAY, RELAY_CORE } from "../src/storage/qdrant.ts";
import type { Rig } from "./fakes.ts";
import { SHARED } from "./fakes.ts";

export const QDRANT_KEY = "qdrant-master-key-for-tests";

interface Collection {
  vectors: { size?: number; distance?: string };
  points: Map<string, { payload: Record<string, unknown> }>;
  indexes: Map<string, unknown>;
}

type Relay = (
  steps: unknown[],
  key: string,
  base: string,
  fetchFn: typeof fetch,
  sign: (claims: unknown) => string,
) => Promise<{ results: unknown[]; error?: string }>;
type Sign = (claims: unknown, key: string, hmac: typeof createHmac) => string;

export const relayCore = new Function(`${RELAY_CORE}; return { relay, signJwt };`)() as {
  relay: Relay;
  signJwt: Sign;
};

/** The claims of a token, after checking its signature with the key. */
export function verifyToken(token: string, key = QDRANT_KEY): Record<string, unknown> {
  const [h, p, s] = token.split(".");
  expect(createHmac("sha256", key).update(`${h}.${p}`).digest("base64url")).toBe(s);
  expect(JSON.parse(Buffer.from(h!, "base64url").toString())).toEqual({ alg: "HS256", typ: "JWT" });
  return JSON.parse(Buffer.from(p!, "base64url").toString()) as Record<string, unknown>;
}

export function fakeQdrant(rig: Rig, opts: { down?: boolean; noService?: boolean } = {}) {
  const collections = new Map<string, Collection>();
  collections.set("rei_history_lexical_v1", { vectors: {}, points: new Map(), indexes: new Map() });
  const requests: { method: string; path: string; body: unknown }[] = [];
  const runs: string[][] = [];

  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const missing = (name: string) =>
    json(404, { status: { error: `Not found: Collection \`${name}\` doesn't exist!` } });

  const fakeFetch = (async (url: string, init: RequestInit) => {
    if (opts.down) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    expect((init.headers as Record<string, string>)["api-key"]).toBe(QDRANT_KEY);
    const path = new URL(url).pathname;
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ method, path, body });
    const m = path.match(/^\/collections\/([^/]+)(\/.*)?$/);
    if (!m) return json(404, {});
    const name = m[1]!;
    const rest = m[2] ?? "";
    const c = collections.get(name);
    if (rest === "") {
      if (method === "GET")
        return c
          ? json(200, { result: { points_count: c.points.size, config: { params: { vectors: c.vectors } } } })
          : missing(name);
      if (method === "PUT") {
        if (c) return json(409, { status: { error: `Collection \`${name}\` already exists!` } });
        collections.set(name, { vectors: body.vectors, points: new Map(), indexes: new Map() });
        return json(200, { result: true });
      }
      if (method === "DELETE") {
        if (!c) return missing(name);
        collections.delete(name);
        return json(200, { result: true });
      }
    }
    if (!c) return missing(name);
    if (rest === "/index") {
      c.indexes.set(body.field_name, body.field_schema);
      return json(200, { result: { status: "completed" } });
    }
    if (rest === "/points" && method === "PUT") {
      for (const p of body.points) c.points.set(String(p.id), { payload: p.payload });
      return json(200, { result: { status: "completed" } });
    }
    if (rest === "/points/delete") {
      for (const id of body.points) c.points.delete(String(id));
      return json(200, { result: { status: "completed" } });
    }
    if (rest === "/points/scroll")
      return json(200, { result: { points: [...c.points].map(([id, p]) => ({ id, payload: p.payload })) } });
    const point = rest.match(/^\/points\/(.+)$/);
    if (point && method === "GET") {
      const p = c.points.get(point[1]!);
      return p
        ? json(200, { result: { id: point[1], payload: p.payload } })
        : json(404, { status: { error: "Not found" } });
    }
    return json(400, { status: { error: `unexpected ${method} ${path}` } });
  }) as unknown as typeof fetch;

  const original = rig.stack.run.bind(rig.stack);
  rig.stack.run = async (cmd, args, o) => {
    const i = args.indexOf("qdrant-admin");
    if (cmd === "docker" && args.includes(SHARED) && i > 0) {
      runs.push(args.slice(args.lastIndexOf("-f") + 2));
      expect(args.slice(i - 4, i)).toEqual(["run", "--rm", "--no-deps", "-T"]);
      expect(args.slice(i + 1)).toEqual(["--input-type=module", "-e", RELAY]);
      if (opts.noService) return { code: 1, stdout: "", stderr: "no such service: qdrant-admin\n" };
      const out = await relayCore.relay(
        JSON.parse(String(o?.input)),
        QDRANT_KEY,
        "http://rei-qdrant:6333",
        fakeFetch,
        (claims) => relayCore.signJwt(claims, QDRANT_KEY, createHmac),
      );
      return { code: 0, stdout: JSON.stringify(out), stderr: "" };
    }
    return original(cmd, args, o);
  };
  return { collections, requests, runs };
}
