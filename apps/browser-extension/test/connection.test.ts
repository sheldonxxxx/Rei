import { describe, expect, it } from "vitest";
import { type ConnectionState, RelayConnection, SECRET_KEY, type SocketLike } from "../src/connection.ts";
import type { FromRelay } from "../src/wire.ts";

class FakeSocket implements SocketLike {
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  readyState = 0;
  readonly sent: Record<string, unknown>[] = [];
  closed = false;
  readonly url: string;
  constructor(url: string) {
    this.url = url;
  }
  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }
  close(): void {
    this.closed = true;
    this.readyState = 3;
  }
  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }
  answer(frame: FromRelay | string): void {
    this.onmessage?.({ data: typeof frame === "string" ? frame : JSON.stringify(frame) });
  }
  fail(): void {
    this.readyState = 3;
    this.onerror?.();
  }
  drop(): void {
    this.readyState = 3;
    this.onclose?.();
  }
}

function setup(stored: Record<string, unknown> = {}) {
  const store = new Map(Object.entries(stored));
  const sockets: FakeSocket[] = [];
  const timers: { fn: () => void; ms: number; cleared: boolean }[] = [];
  const states: ConnectionState["state"][] = [];
  const calls: string[] = [];
  const blocked: string[][] = [];
  const downloadDirs: (string | undefined)[] = [];
  const settings: { tabPlacement?: string }[] = [];
  let disconnects = 0;
  const connection = new RelayConnection({
    storage: {
      get: async (keys) => Object.fromEntries(keys.filter((k) => store.has(k)).map((k) => [k, store.get(k)])),
      set: async (items) => {
        for (const [k, v] of Object.entries(items)) store.set(k, v);
      },
      remove: async (keys) => {
        for (const k of keys) store.delete(k);
      },
    },
    browser: { name: "Chrome", version: "158", extension: "0.2.0" },
    extensionId: "abcdefghijklmnop",
    socket: (url) => {
      const s = new FakeSocket(url);
      sockets.push(s);
      return s;
    },
    onCall: async (method, params) => {
      calls.push(method);
      if (method === "boom") throw new Error("it broke");
      return { echoed: params };
    },
    onBlocked: (b) => blocked.push(b),
    onDownloadDir: (dir) => downloadDirs.push(dir),
    onSettings: (next) => settings.push(next),
    onDisconnect: () => {
      disconnects++;
    },
    onState: (s) => states.push(s.state),
    setTimeout: (fn, ms) => {
      const t = { fn, ms, cleared: false };
      timers.push(t);
      return t;
    },
    clearTimeout: (t) => {
      (t as { cleared: boolean }).cleared = true;
    },
  });
  const last = () => sockets.at(-1)!;
  /** Runs the pending timers with exactly `ms`. */
  const fire = (ms: number) => {
    for (const t of timers.filter((t) => !t.cleared && t.ms === ms)) {
      t.cleared = true;
      t.fn();
    }
  };
  return {
    connection,
    store,
    sockets,
    last,
    fire,
    timers,
    states,
    calls,
    blocked,
    downloadDirs,
    settings,
    disconnects: () => disconnects,
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("RelayConnection", () => {
  it("waits for a code when unpaired, then pairs, keeps the secret and serves calls", async () => {
    const t = setup();
    await t.connection.start();
    expect(t.connection.state).toEqual({ state: "unpaired" });
    t.connection.pair("12 34 5");
    expect(t.connection.state.state).toBe("refused");
    expect(t.sockets).toHaveLength(0);

    t.connection.pair(" 123 456 ");
    expect(t.last().url).toBe("ws://127.0.0.1:47610/extension");
    t.last().open();
    expect(t.last().sent[0]).toEqual({
      type: "pair",
      code: "123456",
      browser: { name: "Chrome", version: "158", extension: "0.2.0" },
      id: "abcdefghijklmnop",
    });
    t.last().answer({ type: "paired", secret: "s3cret" });
    t.last().answer({
      type: "ready",
      blocked: ["bank.example"],
      downloadDir: "/tmp/rei-downloads",
      settings: { tabPlacement: "window" },
    });
    await flush();
    expect(t.store.get(SECRET_KEY)).toBe("s3cret");
    expect(t.connection.state).toEqual({ state: "connected", port: 47610 });
    expect(t.blocked).toEqual([["bank.example"]]);
    expect(t.downloadDirs).toEqual(["/tmp/rei-downloads"]);
    expect(t.settings).toEqual([{ tabPlacement: "window" }]);

    t.last().answer({ type: "call", id: "c1", method: "tab.open", params: { url: "x" } });
    t.last().answer({ type: "call", id: "c2", method: "boom", params: {} });
    t.last().answer({ type: "blocked", blocked: [] });
    t.last().answer({ type: "settings", settings: { tabPlacement: "group" } });
    await flush();
    expect(t.last().sent.slice(1)).toEqual([
      { type: "result", id: "c1", result: { echoed: { url: "x" } } },
      { type: "error", id: "c2", message: "it broke" },
    ]);
    expect(t.blocked.at(-1)).toEqual([]);
    expect(t.settings).toEqual([{ tabPlacement: "window" }, { tabPlacement: "group" }]);
    t.connection.event({ type: "tab.closed", tabId: "1", reason: "closed" });
    expect(t.last().sent.at(-1)).toEqual({
      type: "event",
      event: { type: "tab.closed", tabId: "1", reason: "closed" },
    });

    // Keep-alive while connected.
    t.fire(20_000);
    expect(t.last().sent.at(-1)).toEqual({ type: "ping" });

    // The link goes: tabs are let go, and the next attempt says hello with the new secret.
    t.last().drop();
    expect(t.disconnects()).toBe(1);
    expect(t.connection.state.state).toBe("offline");
    t.fire(1_000);
    t.last().open();
    expect(t.last().sent[0]).toMatchObject({ type: "hello", secret: "s3cret" });
  });

  it("tries each port in turn, waits with backoff when none answers, and skips a port that says something else", async () => {
    const t = setup({ [SECRET_KEY]: "abc" });
    await t.connection.start();
    t.last().fail();
    expect(t.last().url).toContain(":47611/");
    t.last().open();
    t.last().answer("not json");
    expect(t.last().url).toContain(":47612/");
    t.last().open();
    t.last().answer({ type: "pong" });
    expect(t.last().url).toContain(":47613/");
    t.last().open();
    // No answer in time.
    t.fire(3_000);
    expect(t.last().url).toContain(":47614/");
    for (let i = 0; i < 6; i++) t.last().fail();
    expect(t.connection.state.state).toBe("offline");
    expect(t.sockets).toHaveLength(10);
    t.fire(1_000);
    expect(t.sockets).toHaveLength(11);
    for (let i = 0; i < 10; i++) t.last().fail();
    expect(t.timers.filter((x) => !x.cleared).at(-1)!.ms).toBe(2_000);
    t.fire(2_000);
    t.last().open();
    t.last().answer({ type: "ready", blocked: [] });
    expect(t.connection.state).toEqual({ state: "connected", port: 47610 });
  });

  it("forgets a refused secret and stops trying until paired again; unpair forgets it too", async () => {
    const t = setup({ [SECRET_KEY]: "old" });
    await t.connection.start();
    t.last().open();
    t.last().answer({ type: "refused", reason: "This browser is no longer paired." });
    await flush();
    expect(t.connection.state).toEqual({ state: "refused", reason: "This browser is no longer paired." });
    expect(t.store.has(SECRET_KEY)).toBe(false);
    expect(t.timers.filter((x) => !x.cleared)).toEqual([]);

    t.connection.pair("654321");
    t.last().open();
    t.last().answer({ type: "refused", reason: "Wrong code." });
    expect(t.connection.state.state).toBe("refused");

    t.store.set(SECRET_KEY, "kept");
    await t.connection.start();
    t.last().open();
    t.last().answer({ type: "ready", blocked: [] });
    await t.connection.unpair();
    expect(t.store.has(SECRET_KEY)).toBe(false);
    expect(t.last().closed).toBe(true);
    expect(t.connection.state).toEqual({ state: "unpaired" });
    // Nothing is sent once the socket is gone.
    t.connection.event({ type: "tab.closed", tabId: "1", reason: "x" });
    expect(t.last().sent.at(-1)).toEqual({ type: "hello", secret: "kept", browser: expect.any(Object) });
  });
});
