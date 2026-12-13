import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { callers } from "../src/commands/callers.ts";
import { StorageError } from "../src/storage/garage.ts";
import {
  GRANTS,
  grantPointId,
  parseCollection,
  QdrantAdmin,
  tokenClaims,
  validateQdrantId,
} from "../src/storage/qdrant.ts";
import { fakeQdrant, QDRANT_KEY, relayCore, verifyToken } from "./fake-qdrant.ts";
import type { Rig } from "./fakes.ts";
import { makeRig } from "./fakes.ts";

/**
 * The gateway side, as in the storage tests: `callers list` is scripted and other calls are recorded. Garage answers
 * as if no caller had storage.
 */
function fakeGateway(rig: Rig, gatewayList = "") {
  const gatewayCalls: string[][] = [];
  const run = rig.stack.run.bind(rig.stack);
  rig.stack.run = async (cmd, args, o) => {
    if (cmd === "docker" && args.includes("gateway") && args.includes("list"))
      return { code: 0, stdout: gatewayList, stderr: "" };
    const i = args.indexOf("json-api");
    if (cmd === "docker" && i > 0)
      return ["ListKeys", "ListBuckets"].includes(args[i + 1] ?? "")
        ? { code: 0, stdout: "[]", stderr: "" }
        : { code: 1, stdout: "", stderr: "Error: NoSuchBucket (404): not found\n" };
    return run(cmd, args, o);
  };
  const interactive = rig.stack.interactive.bind(rig.stack);
  rig.stack.interactive = async (cmd, args) => {
    if (args.includes("gateway") && args.includes("callers")) {
      gatewayCalls.push(args.slice(args.indexOf("callers") + 1));
      return 0;
    }
    return interactive(cmd, args);
  };
  return gatewayCalls;
}

function setup(gatewayList = "") {
  const rig = makeRig();
  const q = fakeQdrant(rig);
  const gatewayCalls = fakeGateway(rig, gatewayList);
  let n = 0;
  const admin = new QdrantAdmin(rig.ctx, () => `nonce-${++n}`);
  return { rig, q, gatewayCalls, admin };
}

const tokenOf = (text: string): string => /token {8}(\S+)/.exec(text)?.[1] ?? "";

describe("Qdrant names", () => {
  it.each([
    ["kb", undefined],
    ["my-app-2", undefined],
    ["rei", '"rei" is reserved'],
    ["dodai", '"dodai" is reserved'],
    ["a_b", expect.stringContaining("underscore")],
    ["Upper", expect.stringContaining("lower-case")],
  ])("id %s", (id, want) => {
    expect(validateQdrantId(id)).toEqual(want);
  });

  it("collections are <id>_<suffix>, optionally with dimensions", () => {
    expect(parseCollection("kb", "kb_docs_lexical_v1")).toEqual({ name: "kb_docs_lexical_v1" });
    expect(parseCollection("kb", "kb_docs_dense_v1:768")).toEqual({ name: "kb_docs_dense_v1", dims: 768 });
    for (const bad of [
      "docs_v1",
      "kb_",
      "kb_Mail",
      "kb_a-b",
      "kbx_a",
      `kb_${"a".repeat(49)}`,
      "kb_a:0",
      "kb_a:1.5",
      "kb_a:70000",
      "kb_a:12:3",
      "rei_history_lexical_v1",
    ])
      expect(typeof parseCollection("kb", bad), bad).toBe("string");
  });

  it("the grant point id is a stable UUID per caller", () => {
    expect(grantPointId("kb")).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(grantPointId("kb")).toBe(grantPointId("kb"));
    expect(grantPointId("kb")).not.toBe(grantPointId("media"));
  });
});

describe("the relay", () => {
  it("signs HS256 with the key", () => {
    const token = relayCore.signJwt({ access: "r" }, QDRANT_KEY, createHmac);
    expect(verifyToken(token)).toEqual({ access: "r" });
    expect(() => verifyToken(token, "another-key")).toThrow();
  });

  it("stops at the first answer that is not 2xx or allowed, and says which", async () => {
    const calls: string[] = [];
    const fetchFn = (async (url: string, init: RequestInit) => {
      calls.push(`${init.method} ${url}`);
      expect((init.headers as Record<string, string>)["api-key"]).toBe("k");
      return new Response(url.endsWith("/a") ? "" : '{"status":{"error":"nope"}}', {
        status: url.endsWith("/a") ? 404 : 403,
      });
    }) as unknown as typeof fetch;
    const out = await relayCore.relay(
      [
        { op: "http", method: "GET", path: "/a", allow: [404] },
        { op: "http", method: "PUT", path: "/b", body: {} },
        { op: "http", method: "GET", path: "/c" },
      ],
      "k",
      "http://q",
      fetchFn,
      () => "t",
    );
    expect(calls).toEqual(["GET http://q/a", "PUT http://q/b"]);
    expect(out.error).toBe("PUT /b answered 403");
    expect(out.results).toEqual([
      { status: 404, body: null },
      { status: 403, body: { status: { error: "nope" } } },
    ]);
  });
});

describe("QdrantAdmin", () => {
  it("grant makes the collections, the grant record and a token that names only them", async () => {
    const { q, admin } = setup();
    const g = await admin.grant("kb", [{ name: "kb_docs_lexical_v1" }, { name: "kb_docs_dense_v1", dims: 768 }]);

    expect(g.created).toEqual(["kb_docs_lexical_v1", "kb_docs_dense_v1"]);
    expect(g.rotated).toBe(true);
    expect(q.collections.get("kb_docs_lexical_v1")!.vectors).toEqual({});
    expect(q.collections.get("kb_docs_dense_v1")!.vectors).toEqual({ size: 768, distance: "Cosine" });
    const grants = q.collections.get(GRANTS)!;
    expect(grants.vectors).toEqual({});
    expect([...grants.indexes]).toEqual([
      ["caller", "keyword"],
      ["nonce", "keyword"],
    ]);
    expect(grants.points.get(grantPointId("kb"))!.payload).toEqual({
      caller: "kb",
      nonce: "nonce-1",
      collections: [{ name: "kb_docs_lexical_v1" }, { name: "kb_docs_dense_v1", dims: 768 }],
      revoked: false,
    });
    expect(verifyToken(g.token)).toEqual({
      access: [
        { collection: "kb_docs_lexical_v1", access: "rw" },
        { collection: "kb_docs_dense_v1", access: "rw" },
      ],
      value_exists: {
        collection: GRANTS,
        matches: [
          { key: "caller", value: "kb" },
          { key: "nonce", value: "nonce-1" },
        ],
      },
    });
    // Rei's collection is never named, created or touched.
    expect(q.requests.some((r) => r.path.includes("rei_history"))).toBe(false);
  });

  it("grant again keeps the nonce, adds new collections and signs for all of them", async () => {
    const { q, admin } = setup();
    await admin.grant("kb", [{ name: "kb_a" }]);
    const g = await admin.grant("kb", [{ name: "kb_a" }, { name: "kb_b", dims: 4 }]);

    expect(g.rotated).toBe(false);
    expect(g.created).toEqual(["kb_b"]);
    const claims = verifyToken(g.token);
    expect(claims.access).toEqual([
      { collection: "kb_a", access: "rw" },
      { collection: "kb_b", access: "rw" },
    ]);
    expect(JSON.stringify(claims.value_exists)).toContain("nonce-1");
    expect(q.requests.filter((r) => r.method === "PUT" && r.path === "/collections/kb_a")).toHaveLength(1);
  });

  it("refuses a collection that exists and is not the caller's, and a size that differs, before writing anything", async () => {
    const { q, admin } = setup();
    q.collections.set("kb_taken", { vectors: {}, points: new Map(), indexes: new Map() });
    await expect(admin.grant("kb", [{ name: "kb_taken" }])).rejects.toThrow(/already exists and is not kb's/);
    expect(q.collections.has(GRANTS)).toBe(false);

    await admin.grant("kb", [{ name: "kb_d", dims: 4 }]);
    await expect(admin.grant("kb", [{ name: "kb_d", dims: 8 }])).rejects.toThrow(/new size needs a new name/);
    q.collections.get("kb_d")!.vectors = { size: 3, distance: "Cosine" };
    await expect(admin.grant("kb", [])).rejects.toThrow(/exists with 3 dimensions/);
  });

  it("a grant interrupted after the record was written finishes when repeated", async () => {
    const { q, admin } = setup();
    await admin.grant("kb", [{ name: "kb_a" }]);
    q.collections.delete("kb_a");
    const g = await admin.grant("kb", [{ name: "kb_a" }]);
    expect(g.created).toEqual(["kb_a"]);
  });

  it("rotate writes a new nonce; revoke clears it and keeps the collections; purge drops them", async () => {
    const { q, admin } = setup();
    await expect(admin.rotate("kb")).rejects.toThrow(/no Qdrant collections/);
    await admin.grant("kb", [{ name: "kb_a" }]);
    const r = await admin.rotate("kb");
    expect(r.rotated).toBe(true);
    expect(JSON.stringify(verifyToken(r.token).value_exists)).toContain("nonce-2");

    await expect(admin.purge("kb")).rejects.toThrow(/revoke/);
    expect(await admin.revoke("kb")).toBe(true);
    expect(await admin.revoke("kb")).toBe(false);
    const record = (await admin.record("kb"))!;
    expect(record).toMatchObject({ nonce: "", revoked: true });
    expect(q.collections.has("kb_a")).toBe(true);
    await expect(admin.grant("kb", [{ name: "kb_b" }])).rejects.toThrow(/revoked/);
    await expect(admin.rotate("kb")).rejects.toThrow(/revoked/);

    expect(await admin.purge("kb")).toEqual(["kb_a"]);
    expect(q.collections.has("kb_a")).toBe(false);
    expect(await admin.record("kb")).toBeUndefined();
    expect(await admin.purge("kb")).toEqual([]);
  });

  it("lists every caller with its collections and point counts", async () => {
    const { q, admin } = setup();
    expect(await admin.list()).toEqual([]);
    await admin.grant("media", [{ name: "media_v", dims: 2 }]);
    await admin.grant("kb", [{ name: "kb_a" }]);
    q.collections.get("kb_a")!.points.set("p1", { payload: {} });
    await admin.revoke("media");
    expect(await admin.list()).toEqual([
      { caller: "kb", revoked: false, collections: [{ name: "kb_a", points: 1 }] },
      { caller: "media", revoked: true, collections: [{ name: "media_v", dims: 2, points: 0 }] },
    ]);
  });

  it("says so when Qdrant is down or Dodai has no qdrant-admin", async () => {
    const down = makeRig();
    fakeQdrant(down, { down: true });
    await expect(new QdrantAdmin(down.ctx).list()).rejects.toThrow(/not reachable/);
    const old = makeRig();
    fakeQdrant(old, { noService: true });
    await expect(new QdrantAdmin(old.ctx).list()).rejects.toBeInstanceOf(StorageError);
    await expect(new QdrantAdmin(old.ctx).list()).rejects.toThrow(/qdrant-admin/);
  });

  it("the claims list exact names only", () => {
    expect(tokenClaims({ caller: "x", nonce: "n", collections: [{ name: "x_a" }], revoked: false }).access).toEqual([
      { collection: "x_a", access: "rw" },
    ]);
  });
});

describe("rei callers --qdrant", () => {
  it("add: the gateway adds first without --qdrant, then the collections and token print once", async () => {
    const { rig, gatewayCalls } = setup();
    expect(await callers(rig.ctx, ["add", "kb", "--qdrant", "kb_lex", "--note", "x", "--qdrant=kb_dense:768"])).toBe(0);
    expect(gatewayCalls).toEqual([["add", "kb", "--note", "x"]]);
    const text = rig.out.text;
    expect(text).toContain("Qdrant for kb (network rei-storage-shared, external)");
    expect(text).toContain("URL          http://rei-qdrant:6333  header Authorization: Bearer <token>");
    expect(text).toContain("collection   kb_lex (no dense vectors)  (created)");
    expect(text).toContain("collection   kb_dense (768, cosine)  (created)");
    expect(verifyToken(tokenOf(text)).access).toHaveLength(2);
    expect(text).toContain("Older tokens of this caller no longer work.");
  });

  it("add with --storage and --qdrant gives both", async () => {
    const rig = makeRig();
    fakeQdrant(rig);
    fakeGateway(rig);
    // No Garage here: the storage step fails, says what to run, and Qdrant is not reached.
    rig.stack.run = (
      (run) => async (cmd: string, args: string[], o?: { input?: string }) =>
        args.includes("json-api") ? { code: 1, stdout: "", stderr: "Error: boom" } : run(cmd, args, o)
    )(rig.stack.run.bind(rig.stack));
    expect(await callers(rig.ctx, ["add", "kb", "--storage", "--qdrant", "kb_a"])).toBe(1);
    expect(rig.out.text).toContain("./rei callers set kb --storage --qdrant to finish");
    expect(rig.out.text).not.toContain("Qdrant for kb");
  });

  it("refuses bad ids, bad names and misplaced flags before anything is touched", async () => {
    const { rig, q, gatewayCalls } = setup();
    expect(await callers(rig.ctx, ["add", "a_b", "--qdrant", "a_b_x"])).toBe(1);
    expect(await callers(rig.ctx, ["add", "rei", "--qdrant", "rei_x"])).toBe(1);
    expect(await callers(rig.ctx, ["add", "kb", "--qdrant", "rei_history_lexical_v1"])).toBe(1);
    expect(await callers(rig.ctx, ["add", "kb", "--qdrant"])).toBe(1);
    expect(await callers(rig.ctx, ["add", "kb", "--qdrant", "--note"])).toBe(1);
    expect(await callers(rig.ctx, ["revoke", "kb", "--qdrant", "kb_a"])).toBe(1);
    expect(await callers(rig.ctx, ["rotate", "kb", "--qdrant=kb_a"])).toBe(1);
    expect(gatewayCalls).toEqual([]);
    expect(q.runs).toEqual([]);
    expect(rig.out.text).toContain("--qdrant goes with add, set and rotate.");
  });

  it("set --qdrant adds collections to an existing caller without touching the gateway", async () => {
    const { rig, gatewayCalls } = setup("kb  active  scopes models\n");
    expect(await callers(rig.ctx, ["set", "kb", "--qdrant", "kb_a"])).toBe(0);
    expect(await callers(rig.ctx, ["set", "kb", "--qdrant", "kb_b:4"])).toBe(0);
    expect(gatewayCalls).toEqual([]);
    expect(verifyToken(tokenOf(rig.out.text.split("Qdrant for kb").at(-1)!)).access).toEqual([
      { collection: "kb_a", access: "rw" },
      { collection: "kb_b", access: "rw" },
    ]);
    expect(rig.out.text).toContain("Tokens printed before still work");

    const missing = setup("");
    expect(await callers(missing.rig.ctx, ["set", "ghost", "--qdrant", "ghost_a"])).toBe(1);
    expect(missing.rig.out.text).toContain("not a caller");
    expect(missing.q.runs).toEqual([]);
  });

  it("rotate --qdrant gives a new token and leaves the gateway token", async () => {
    const { rig, gatewayCalls } = setup("kb  active  scopes models\n");
    await callers(rig.ctx, ["set", "kb", "--qdrant", "kb_a"]);
    const first = tokenOf(rig.out.text);
    expect(await callers(rig.ctx, ["rotate", "kb", "--qdrant"])).toBe(0);
    const second = tokenOf(rig.out.text.split("Qdrant for kb").at(-1)!);
    expect(second).not.toBe(first);
    expect(gatewayCalls).toEqual([]);
    expect(rig.out.text).toContain("The gateway token was not changed.");
  });

  it("revoke ends the tokens and keeps the collections; list shows them; purge drops them after the id is typed", async () => {
    const { rig, q, gatewayCalls } = setup("kb  revoked 2026-01-01  scopes models\n");
    await new QdrantAdmin(rig.ctx).grant("kb", [{ name: "kb_a" }]);

    expect(await callers(rig.ctx, ["revoke", "kb"])).toBe(0);
    expect(gatewayCalls).toEqual([["revoke", "kb"]]);
    expect(rig.out.text).toContain("Qdrant tokens of kb no longer work. Its collections are kept; purge drops them.");
    expect(q.collections.has("kb_a")).toBe(true);

    expect(await callers(rig.ctx, ["list"])).toBe(0);
    expect(rig.out.text).toContain("kb  qdrant revoked  kb_a (0 points)");

    rig.prompter.answers.push("nope");
    expect(await callers(rig.ctx, ["purge", "kb"])).toBe(1);
    expect(q.collections.has("kb_a")).toBe(true);
    expect(await callers(rig.ctx, ["purge", "kb", "--yes"])).toBe(0);
    expect(rig.out.text).toContain("Qdrant collections dropped: kb_a.");
    expect(q.collections.has("kb_a")).toBe(false);
  });

  it("purge refuses an active grant", async () => {
    const { rig, admin } = setup("kb  revoked 2026-01-01  scopes models\n");
    await admin.grant("kb", [{ name: "kb_a" }]);
    expect(await callers(rig.ctx, ["purge", "kb", "--yes"])).toBe(1);
    expect(rig.out.text).toContain("still has Qdrant access");
  });
});
