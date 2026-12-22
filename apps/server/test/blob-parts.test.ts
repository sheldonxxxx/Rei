import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { blobRefFor, concatBytes } from "../src/blobs/blob-store.ts";
import { packStoredRequests } from "../src/blobs/pack-requests.ts";
import { requestParts } from "../src/blobs/request-parts.ts";
import { FolderBlobStore } from "../src/node/blob-store.ts";
import { fromUtf8, utf8 } from "../src/util/encoding.ts";
import { nullLogger } from "../src/util/log.ts";
import { sayAndSettle } from "./helpers/approvals.ts";
import { startSignedIn, type TestServer } from "./helpers/server.ts";
import { chat, detail, filesContaining } from "./helpers/sessions.ts";

const files = (root: string): string[] =>
  readdirSync(root, { recursive: true, encoding: "utf8" }).filter((name) => statSync(join(root, name)).isFile());
const size = (root: string) => files(root).reduce((n, name) => n + statSync(join(root, name)).size, 0);

/** A message big enough to be a part of its own, different for each number. */
const message = (n: number) => ({ role: "user", content: `message ${n} ${"é".repeat(400)}` });
const request = (from: number, to: number) => ({
  model: "m",
  input: Array.from({ length: to - from }, (_, i) => message(from + i)),
  stream: true,
});

describe("request parts", () => {
  it.each([
    ["a Responses request", request(0, 3)],
    ["a messages request", { system: "s", messages: [message(1)], max_tokens: 1 }],
    ["a Gemini request", { contents: [message(1), undefined, null], config: { a: undefined } }],
    ["an empty history", { input: [], tools: [] }],
    ["skipped values", { a: undefined, b: () => 1, c: "\ud800 \u2028" }],
    ["an empty object", {}],
    ["no object", ["a", 1]],
  ])("join to the JSON of %s", (_name, payload) => {
    expect(fromUtf8(concatBytes(requestParts(payload)))).toBe(JSON.stringify(payload));
  });
});

describe("blobs stored by parts", () => {
  let root: string;
  let blobs: FolderBlobStore;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "rei-parts-"));
    blobs = new FolderBlobStore(root);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const text = async (ref: string) => fromUtf8((await blobs.get(ref))!);
  const store = (payload: unknown) => blobs.putParts(requestParts(payload));

  it("has the ref and the bytes of the whole blob", async () => {
    const payload = request(0, 200);
    const ref = await store(payload);
    expect(ref).toBe(await blobRefFor(utf8(JSON.stringify(payload))));
    expect(await blobs.has(ref)).toBe(true);
    expect(await text(ref)).toBe(JSON.stringify(payload));
    expect(await store(payload)).toBe(ref);
  });

  it("keeps a growing history once", async () => {
    let asSent = 0;
    const refs: string[] = [];
    for (let turn = 1; turn <= 200; turn++) {
      const payload = request(0, turn);
      asSent += JSON.stringify(payload).length;
      refs.push(await store(payload));
    }
    // What is left over the one copy of each message is a list of a few KB per request.
    expect(size(root)).toBeLessThan(asSent / 10);
    expect(await text(refs[99]!)).toBe(JSON.stringify(request(0, 100)));
  });

  it("shares lists when the history loses its oldest messages", async () => {
    await store(request(0, 1000));
    const before = size(root);
    const trimmed = await store(request(100, 1000));
    // Far less than naming all 900 parts again.
    expect(size(root) - before).toBeLessThan(900 * 30);
    expect(await text(trimmed)).toBe(JSON.stringify(request(100, 1000)));
  });

  it("collects only the parts no other blob uses", async () => {
    const kept = await store(request(0, 100));
    const gone = await store({ input: [...request(0, 100).input, { secret: `LOST-${"x".repeat(500)}` }] });
    await blobs.delete(gone);
    await blobs.collect();
    expect(await blobs.get(gone)).toBeUndefined();
    expect(filesContaining(root, "LOST-")).toEqual([]);
    expect(await text(kept)).toBe(JSON.stringify(request(0, 100)));
    await blobs.delete(kept);
    await blobs.collect();
    expect(files(root)).toEqual([]);
  });

  it("collects after a restart what an earlier delete left", async () => {
    const ref = await store(request(0, 100));
    await blobs.delete(ref);
    expect(files(root).length).toBeGreaterThan(0);
    await new FolderBlobStore(root).collect();
    expect(files(root)).toEqual([]);
  });

  it("replaces a blob that was stored whole", async () => {
    const bytes = utf8(JSON.stringify(request(0, 5)));
    const ref = await blobs.put(bytes);
    expect(await blobs.putParts(requestParts(request(0, 5)))).toBe(ref);
    expect(files(root)).not.toContain(join(ref.slice(7, 9), ref.slice(7)));
    expect(await text(ref)).toBe(fromUtf8(bytes));
  });
});

describe("traced requests", () => {
  let server: TestServer | undefined;
  afterEach(async () => {
    await server?.destroy();
    server = undefined;
  });
  const long = (word: string) => `${word} ${"and more ".repeat(100)}`;

  it("are stored by parts and go with their chat", async () => {
    server = await startSignedIn();
    const id = await chat(server);
    await sayAndSettle(server, id, long("PARTSMARKER"));
    await sayAndSettle(server, id, long("second"));
    const root = join(server.dir, "blobs");
    const stored = files(root);
    expect(stored.some((name) => name.startsWith("parts"))).toBe(true);
    // Each long message is one file, however many requests repeat it.
    const holding = filesContaining(root, "PARTSMARKER").filter((path) => readFileSync(path).length < 2_000);
    expect(holding.length).toBeGreaterThan(0);
    const step = (await detail(server, id)).runs[0]!;
    expect(step).toBeDefined();
    expect((await server.client.call("DELETE", `/api/sessions/${id}`)).status).toBe(200);
    expect(filesContaining(root, "PARTSMARKER")).toEqual([]);
  });

  it("that an older release stored whole are changed once, keeping their ref and bytes", async () => {
    server = await startSignedIn();
    const { store: app } = server.host.plane;
    const root = join(server.dir, "blobs");
    const blobs = new FolderBlobStore(root);
    const whole = utf8(JSON.stringify(request(0, 40)));
    const spaced = utf8(JSON.stringify(request(0, 2), null, 1));
    const refs = [await blobs.put(whole), await blobs.put(spaced)];
    for (const [i, ref] of refs.entries())
      app.db.run(
        "INSERT INTO steps (id, type, status, started_at, side_effect, payload_blob) VALUES (?, 'llm.call', 'ok', 1, 0, ?)",
        `stp_old_${i}`,
        ref,
      );
    app.metaSet("trace_requests_packed", null);
    await packStoredRequests(app, blobs, nullLogger, () => false);
    const wholeFile = (ref: string) => join(ref.slice(7, 9), ref.slice(7));
    expect(files(root)).not.toContain(wholeFile(refs[0]!));
    expect(await blobs.get(refs[0]!)).toEqual(whole);
    // Bytes the parts cannot give back stay as they are.
    expect(files(root)).toContain(wholeFile(refs[1]!));
    expect(await blobs.get(refs[1]!)).toEqual(spaced);
    expect(app.metaGet("trace_requests_packed")).toBe("1");
  });
});
