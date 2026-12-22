import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StepDetailResponse, StorageSettings } from "@rei/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FolderBlobStore } from "../src/node/blob-store.ts";
import { storageProbe } from "../src/node/storage-probe.ts";
import { utf8 } from "../src/util/encoding.ts";
import { startSignedIn, type TestServer } from "./helpers/server.ts";
import { chat, detail, restart, say, settled } from "./helpers/sessions.ts";

const GB = 1024 ** 3;
const DAY = 24 * 3_600_000;
let server: (TestServer & { totpSecret: string }) | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await server?.destroy();
  server = undefined;
});

const steps = (s: TestServer, sessionId: string) =>
  s.host.plane.store.db.all<{
    id: string;
    payload_blob: string | null;
    response_blob: string | null;
    input_tokens: number | null;
  }>(
    "SELECT id, payload_blob, response_blob, input_tokens FROM steps WHERE session_id = ? AND type = 'llm.call' ORDER BY id",
    sessionId,
  );
/** Makes a chat's steps `days` older, as if the time had passed. */
const age = (s: TestServer, sessionId: string, days: number) =>
  s.host.plane.store.db.run("UPDATE steps SET started_at = started_at - ? WHERE session_id = ?", days * DAY, sessionId);
const step = async (s: TestServer, id: string) => (await s.client.get(`/api/steps/${id}`)).body as StepDetailResponse;
const refs = (s: TestServer) => new FolderBlobStore(join(s.dir, "blobs")).refs();

describe("a trace that cannot be stored", () => {
  it("does not stop the reply, and the step says its request is missing", async () => {
    server = await startSignedIn();
    const id = await chat(server);
    vi.spyOn(FolderBlobStore.prototype, "putParts").mockRejectedValue(
      Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" }),
    );
    await say(server, id, "are you still there?");
    await settled(server, id);

    const { messages, runs } = await detail(server, id);
    expect(runs.map((run) => run.status)).toEqual(["completed"]);
    expect(messages.at(-1)).toMatchObject({ role: "assistant" });
    const [first] = steps(server, id);
    expect(first!.payload_blob).toBeNull();
    expect(server.logs.join("\n")).toContain("trace.request_not_stored");
  });
});

describe("files a crash left", () => {
  it("are removed at the next start, and the ones a step names stay", async () => {
    server = await startSignedIn();
    const id = await chat(server);
    await say(server, id, "keep this one");
    await settled(server, id);
    const blobs = new FolderBlobStore(join(server.dir, "blobs"));
    const lost = await blobs.putParts([utf8("x".repeat(2_000)), utf8("y".repeat(2_000))]);
    const kept = steps(server, id)[0]!;
    const again = await restart(server);
    server = Object.assign(again, { totpSecret: server.totpSecret });
    expect(await refs(again)).not.toContain(lost);
    expect((await step(again, kept.id)).llm?.request).toMatchObject({ messages: expect.any(Array) });
  });
});

describe("Settings > Storage", () => {
  it("keeps traces until their chat is deleted unless a limit is set, then forgets only what older steps sent and received", async () => {
    server = await startSignedIn();
    const usage = server.host.plane.storageUsage;
    const old = await chat(server);
    await say(server, old, "an old question");
    await settled(server, old);
    const before = steps(server, old)[0]!;
    age(server, old, 400);
    await usage.tick();
    expect(steps(server, old)[0]).toEqual(before);

    const recent = await chat(server);
    await say(server, recent, "a new question");
    await settled(server, recent);
    const response = await server.client.call("PUT", "/api/settings/storage", { body: { traceDays: 90 } });
    expect(response.status).toBe(200);
    expect((response.body as StorageSettings).traceDays).toBe(90);
    await usage.tick();

    const after = steps(server, old)[0]!;
    expect(after).toEqual({ ...before, payload_blob: null, response_blob: null });
    expect(await refs(server)).not.toContain(before.payload_blob);
    const forgotten = await step(server, before.id);
    expect(forgotten).toMatchObject({ notStored: true, step: { id: before.id } });
    expect((await detail(server, old)).messages.map((m) => m.role)).toEqual(["user", "assistant"]);

    const fresh = steps(server, recent)[0]!;
    expect(fresh.payload_blob).not.toBeNull();
    const shown = await step(server, fresh.id);
    expect(shown).not.toHaveProperty("notStored");
    expect(JSON.stringify(shown.llm?.request)).toContain("a new question");
  });

  it("keeps a file that a newer step also names", async () => {
    server = await startSignedIn();
    const { store, storageUsage } = server.host.plane;
    const id = await chat(server);
    await say(server, id, "hello");
    await settled(server, id);
    const [first] = steps(server, id);
    store.db.run(
      "INSERT INTO steps (id, session_id, type, status, started_at, side_effect, payload_blob) VALUES ('stp_newer', ?, 'llm.call', 'ok', ?, 0, ?)",
      id,
      server.clock.now() + 41 * DAY,
      first!.payload_blob,
    );
    age(server, id, 40);
    await storageUsage.update({ traceDays: 30 });
    await storageUsage.tick();
    expect(steps(server, id).map((row) => row.payload_blob)).toEqual([null, first!.payload_blob]);
    expect((await step(server, "stp_newer")).llm?.request).toMatchObject({ messages: expect.any(Array) });
  });

  it("refuses a limit under a week, and takes one off again", async () => {
    server = await startSignedIn();
    const put = (traceDays: number | null) =>
      server!.client.call("PUT", "/api/settings/storage", { body: { traceDays } });
    expect((await put(3)).status).toBe(400);
    expect((await put(30)).body.traceDays).toBe(30);
    expect((await put(null)).body.traceDays).toBeNull();
  });

  it("warns once when the disk is nearly full, and again only after there was room in between", async () => {
    let freeBytes = 20 * GB;
    server = await startSignedIn({
      storageProbe: {
        sizes: async () => ({ traces: 7, chats: 6, database: 5, backupCopy: 4, other: 3 }),
        disk: async () => ({ freeBytes, totalBytes: 100 * GB }),
      },
    });
    const { store, storageUsage } = server.host.plane;
    const warnings = () =>
      store.db
        .all<{ payload: string }>("SELECT payload FROM outbox WHERE kind = 'notify' ORDER BY rowid")
        .map((row) => (JSON.parse(row.payload) as { title: string; body: string }).body.split(".")[0]);
    await storageUsage.tick();
    expect(warnings()).toEqual([]);

    freeBytes = 4 * GB;
    await storageUsage.tick();
    freeBytes = 3 * GB;
    await storageUsage.tick();
    freeBytes = 5.5 * GB; // not clearly over yet
    await storageUsage.tick();
    freeBytes = 4 * GB;
    await storageUsage.tick();
    expect(warnings()).toHaveLength(1);
    const { body } = await server.client.get("/api/settings/storage");
    expect(body).toMatchObject({ traceDays: null, usage: { traces: 7, files: 0 }, disk: { low: true } });

    freeBytes = 20 * GB;
    await storageUsage.tick();
    server.clock.advance(60_000);
    freeBytes = GB;
    await storageUsage.tick();
    expect(warnings()).toHaveLength(2);
  });
});

describe("the storage probe", () => {
  it("adds up each kind of data and reads the disk", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rei-probe-"));
    try {
      const put = (path: string, bytes: number) => {
        mkdirSync(join(dir, path, ".."), { recursive: true });
        writeFileSync(join(dir, path), new Uint8Array(bytes));
      };
      put("data/blobs/ab/one", 100);
      put("data/blobs/parts/cd/two", 20);
      put("data/trees/t1/pi.sqlite", 30);
      put("data/app.sqlite", 40);
      put("data/app.sqlite-wal", 5);
      put("data/files/counted-by-the-ledger", 999);
      put("data/uploads/spool", 6);
      put("staging/bundle/db/app.sqlite", 70);
      const probe = storageProbe(join(dir, "data"), join(dir, "staging"));
      expect(await probe.sizes()).toEqual({ traces: 120, chats: 30, database: 45, other: 6, backupCopy: 70 });
      const disk = await probe.disk();
      expect(disk!.totalBytes).toBeGreaterThan(disk!.freeBytes);
      expect(await storageProbe(join(dir, "gone"), undefined).disk()).toBeUndefined();
      expect(existsSync(join(dir, "data")) && readdirSync(join(dir, "data")).length).toBe(6);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
