import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Storage } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hasRoom, waitForRoom } from "../src/node/wait-for-room.ts";
import type { PiStorageOpener } from "../src/pi/types.ts";
import { isDiskFull, surviveDiskFull } from "../src/util/disk-full.ts";
import { createLogger, nullLogger } from "../src/util/log.ts";
import { until } from "./helpers/client.ts";
import { startSignedIn, type TestServer } from "./helpers/server.ts";
import { chat, detail, say, settled } from "./helpers/sessions.ts";

const disk = vi.hoisted(() => ({ full: false }));

/** What node:sqlite throws when a write finds no room. */
const noRoom = () => Object.assign(new Error("database or disk is full"), { code: "ERR_SQLITE_ERROR", errcode: 13 });

// The chats' own databases: a commit fails while the disk is full, as SQLite's would.
vi.mock("../src/node/pi-storage.ts", async (original) => {
  const { openPiStorage } = await original<{ openPiStorage: PiStorageOpener }>();
  return {
    openPiStorage: async (path: string) =>
      new Proxy(await openPiStorage(path), {
        get(target, key: keyof Storage) {
          const value = target[key] as unknown;
          if (typeof value !== "function") return value;
          return (...args: unknown[]) => {
            if (key === "commit" && disk.full) throw noRoom();
            return value.apply(target, args) as unknown;
          };
        },
      }),
  };
});

let server: TestServer | undefined;
afterEach(async () => {
  disk.full = false;
  vi.restoreAllMocks();
  await server?.destroy();
  server = undefined;
});

/** Makes every write of the app's database fail, as on a full disk; reads go on. */
function fillDisk(s: TestServer): () => void {
  disk.full = true;
  const { db } = s.host.plane.store;
  const run = vi.spyOn(db, "run").mockImplementation(() => {
    throw noRoom();
  });
  return () => {
    disk.full = false;
    run.mockRestore();
  };
}

const logged = (s: TestServer, event: string) => s.logs.filter((line) => line.includes(`"${event}"`)).length;

it("recognizes a full disk through whatever wrapped it", () => {
  expect(isDiskFull(noRoom())).toBe(true);
  expect(isDiskFull(new Error("SessionFailed", { cause: new Error("commit", { cause: noRoom() }) }))).toBe(true);
  // Pi's store: the write, and the rollback SQLite had already done.
  const both = new AggregateError([noRoom(), new Error("cannot rollback - no transaction is active")], "rollback");
  expect(isDiskFull(new Error("SessionFailed", { cause: both }))).toBe(true);
  expect(isDiskFull(new AggregateError([new Error("one"), new Error("two")], "other"))).toBe(false);
  expect(isDiskFull(Object.assign(new Error("write"), { code: "ENOSPC" }))).toBe(true);
  expect(isDiskFull(Object.assign(new Error("locked"), { errcode: 5 }))).toBe(false);
  expect(isDiskFull(undefined)).toBe(false);
});

it("survives a full disk in work nobody waits for, and nothing else", () => {
  const target = new EventEmitter();
  const logs: string[] = [];
  const stop = surviveDiskFull(
    target as unknown as NodeJS.Process,
    createLogger((line) => logs.push(line)),
  );
  for (let i = 0; i < 5; i++) target.emit("unhandledRejection", noRoom());
  target.emit("uncaughtException", noRoom());
  expect(logs).toHaveLength(1);
  const bug = new TypeError("a bug");
  expect(() => target.emit("uncaughtException", bug)).toThrow(bug);
  expect(() => target.emit("unhandledRejection", bug)).toThrow(bug);
  stop();
  expect(target.listenerCount("uncaughtException")).toBe(0);
});

describe("starting on a full disk", () => {
  it("measures room by writing, and leaves nothing behind", () => {
    const dir = mkdtempSync(join(tmpdir(), "rei-room-"));
    try {
      expect(hasRoom(dir, 64 * 1024)).toBe(true);
      expect(existsSync(join(dir, ".room-check"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("explains at Rei's address until there is room, then gives the address back", async () => {
    const probe = createServer().listen(0, "127.0.0.1");
    await new Promise((resolve) => probe.once("listening", resolve));
    const { port } = probe.address() as AddressInfo;
    await new Promise((resolve) => probe.close(resolve));

    let room = false;
    const waiting = waitForRoom({
      dataDir: "/unused",
      host: "127.0.0.1",
      port,
      log: nullLogger,
      check: () => room,
      pollMs: 20,
    });
    const get = (path: string) => fetch(`http://127.0.0.1:${port}${path}`).catch(() => undefined);
    const health = await until(() => get("/api/health"), 5_000, "the waiting server to answer");
    expect(health.status).toBe(503);
    expect(((await health.json()) as { error: { code: string; message: string } }).error).toMatchObject({
      code: "disk_full",
      message: expect.stringContaining("Free some space"),
    });
    expect(await (await get("/"))!.text()).toContain("The disk is full");

    room = true;
    await waiting;
    expect(await get("/api/health")).toBeUndefined();
  });

  it("starts at once when there is room", async () => {
    await waitForRoom({ dataDir: "/unused", host: "127.0.0.1", port: 1, log: nullLogger, check: () => true });
  });
});

describe("a disk that fills up while Rei runs", () => {
  it("keeps the background worker going and finishes its task once there is room", async () => {
    server = await startSignedIn();
    const { background, store } = server.host.plane;
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    background.register("probe", async () => {
      await held;
      return { status: "succeeded" };
    });
    const sessionId = await chat(server);
    const agentId = store.sessions.getSessionRow(sessionId)!.agent_id;
    const id = background.enqueue({ kind: "probe", dedupe: "probe", sessionId, agentId, payload: {} });
    await until(() => background.active.has(id) || undefined, 5_000, "the task to start");

    const free = fillDisk(server);
    // The timer renews the running task's lease four times a second: uncaught, one failure would end the process.
    await until(() => logged(server!, "background.tick_failed") || undefined, 5_000, "a tick to fail");
    release();
    await until(() => !background.active.has(id) || undefined, 5_000, "the task to end");
    expect(logged(server, "background.outcome_failed")).toBe(1);
    expect(logged(server, "background.tick_failed")).toBe(1);

    free();
    server.clock.advance(121_000);
    const status = () =>
      store.db.get<{ status: string }>("SELECT status FROM background_jobs WHERE id = ?", id)!.status;
    await until(() => status() === "succeeded" || undefined, 5_000, "the task to run again");
  });

  it("still lets a signed-in user read, and says why a change was refused", async () => {
    server = await startSignedIn();
    const id = await chat(server);
    await say(server, id, "Hello");
    await settled(server, id);
    // Past the minute after which a request notes that the device was seen.
    server.clock.advance(120_000);
    const free = fillDisk(server);

    expect((await server.client.get("/api/sessions")).status).toBe(200);
    expect((await server.client.get("/api/settings/storage")).status).toBe(200);
    expect((await detail(server, id)).messages.length).toBeGreaterThan(1);
    const refused = await server.client.post("/api/sessions", {});
    expect(refused.status).toBe(507);
    expect(refused.body.error).toMatchObject({ code: "disk_full", message: expect.stringContaining("disk") });

    free();
    expect((await server.client.post("/api/sessions", {})).status).toBe(200);
  });

  it("brings a chat back that was replying when the disk filled up, without a restart", async () => {
    server = await startSignedIn({
      config: {
        fauxTokensPerSecond: 40,
        retry: { enabled: true, maxRetries: 3, baseDelayMs: 50, maxAgentDelayMs: 100 },
      },
    });
    const id = await chat(server);
    await say(server, id, `Repeat this: ${"one two three four five ".repeat(20)}`);
    await until(async () => (await detail(server!, id)).runs[0]?.status === "running" || undefined, 5_000, "the reply");

    const free = fillDisk(server);
    await until(() => logged(server!, "tree.failed") || undefined, 10_000, "the chat's store to fail");
    const during = await server.client.get(`/api/sessions/${id}`);
    expect(during.status).toBe(507);
    expect(during.body.error.code).toBe("disk_full");

    free();
    expect((await settled(server, id)).runs[0]?.status).toBe("completed");
    await say(server, id, "Still there?");
    expect((await settled(server, id, 2)).runs.every((run) => run.status === "completed")).toBe(true);
  });
});
