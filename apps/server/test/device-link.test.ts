import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { compile } from "@earendil-works/pi-schema";
import { serve } from "@hono/node-server";
import { nullLogger } from "@rei/logging";
import {
  DEVICE_LINK_PATH,
  DEVICE_LINK_PROTOCOL,
  type DeviceOffers,
  DeviceToServerSchema,
  decodeStreamFrame,
  encodeStreamFrame,
  LINK_CLOSE_REPLACED,
  LINK_CLOSE_REVOKED,
  LIVE_CLOSE_DENIED,
  NO_OFFERS,
  SESSION_COOKIE,
  ServerToDeviceSchema,
} from "@rei/protocol";
import fixtures from "@rei/protocol/fixtures/device-link.json" with { type: "json" };
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { totpCode } from "../src/auth/totp.ts";
import { type DeviceEvent, DeviceLinks, LinkCallError } from "../src/devices/links.ts";
import { deviceLinkUpgrade } from "../src/node/device-link.ts";
import { attachUpgrades } from "../src/node/upgrades.ts";
import { CONFIGLESS, updateBehavior } from "../src/pi/behavior-settings.ts";
import { collect } from "../src/storage/file-object-store.ts";
import { systemClock } from "../src/util/clock.ts";
import { PASSWORD, startSignedIn, type TestServer } from "./helpers/server.ts";

type Server = TestServer & { totpSecret: string };

let server: Server | undefined;
let http: ReturnType<typeof serve> | undefined;
let closeSockets: (() => void) | undefined;
const sockets: WebSocket[] = [];

afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.terminate();
  closeSockets?.();
  (http as { closeAllConnections?: () => void } | undefined)?.closeAllConnections?.();
  await new Promise<void>((r) => (http ? http.close(() => r()) : r()));
  http = closeSockets = undefined;
  await server?.destroy();
  server = undefined;
});

const OFFERS: DeviceOffers = {
  browser: null,
  workspace: {
    folders: [{ key: "site", name: "site", path: "/Users/me/site", readOnly: false }],
    os: "macos",
    shell: "/bin/zsh",
    home: "/Users/me",
    sandboxNetwork: false,
    envVersion: "1.8.0",
  },
  mcp: [],
};

async function boot(): Promise<{ s: Server; port: number }> {
  server = await startSignedIn();
  const s = server;
  http = serve({ fetch: s.host.plane.app.fetch, port: 0, hostname: "127.0.0.1" });
  await new Promise((r) => http!.once("listening", r));
  closeSockets = attachUpgrades(http as never, [
    deviceLinkUpgrade({ links: s.host.plane.deviceLinks, auth: s.host.plane.auth, log: s.host.log }),
  ]);
  return { s, port: (http!.address() as AddressInfo).port };
}

/** Signs in as a native app and answers its device id and bearer credential. */
async function nativeLogin(s: Server, kind = "macos"): Promise<{ deviceId: string; token: string }> {
  s.clock.advance(31_000);
  const res = await s.host.plane.app.request("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json", "x-rei-client": `${kind}/3` },
    body: JSON.stringify({ password: PASSWORD, totpCode: await totpCode(s.totpSecret, s.clock.now()) }),
  });
  const body = (await res.json()) as { deviceId: string; token: string };
  return { deviceId: body.deviceId, token: body.token };
}

interface Device {
  ws: WebSocket;
  /** The next text frame, parsed. */
  next(): Promise<Record<string, unknown>>;
  /** The next binary frame. */
  nextBinary(): Promise<Uint8Array>;
  closed: Promise<number>;
  send(frame: unknown): void;
}

function connect(port: number, headers: Record<string, string>): Device {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${DEVICE_LINK_PATH}`, { headers });
  sockets.push(ws);
  const texts: Record<string, unknown>[] = [];
  const binaries: Uint8Array[] = [];
  const waiters: (() => void)[] = [];
  ws.on("message", (data, binary) => {
    if (binary) binaries.push(new Uint8Array(data as Buffer));
    else texts.push(JSON.parse(data.toString()) as Record<string, unknown>);
    for (const wake of waiters.splice(0)) wake();
  });
  const wait = async <T>(queue: T[]): Promise<T> => {
    while (queue.length === 0) await new Promise<void>((r) => waiters.push(r));
    return queue.shift()!;
  };
  return {
    ws,
    next: () => wait(texts),
    nextBinary: () => wait(binaries),
    closed: new Promise((r) => ws.on("close", (code) => r(code))),
    send: (frame) => ws.send(JSON.stringify(frame)),
  };
}

/** A linked device: connected, said hello, got its welcome. */
async function link(port: number, token: string, offers: DeviceOffers = OFFERS): Promise<Device> {
  const device = connect(port, { authorization: `Bearer ${token}` });
  await new Promise((r) => device.ws.once("open", r));
  device.send({ type: "hello", protocol: 1, client: { kind: "macos", version: "1.0" }, offers });
  expect(await device.next()).toMatchObject({ type: "welcome", limits: { transferBytes: 100 * 1024 * 1024 } });
  return device;
}

const devices = async (s: Server, token: string) =>
  (
    (await (
      await s.host.plane.app.request("/api/devices", {
        headers: { authorization: `Bearer ${token}`, "x-rei-client": "macos/3" },
      })
    ).json()) as { devices: { id: string; kind: string; link: unknown }[] }
  ).devices;

const until = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
  expect(check()).toBe(true);
};

describe("device link fixtures", () => {
  // packages/protocol/fixtures/device-link.json is what native clients check their own encoders against.
  it("match the schemas and the stream frame layout", () => {
    const device = compile(DeviceToServerSchema);
    const server = compile(ServerToDeviceSchema);
    for (const frame of fixtures.deviceToServer) expect(device.errors(frame)).toEqual([]);
    for (const frame of fixtures.serverToDevice) expect(server.errors(frame)).toEqual([]);
    const types = (frames: { type: string }[]) => new Set(frames.map((f) => f.type));
    expect(types(fixtures.deviceToServer)).toEqual(new Set(["hello", "offers", "result", "error", "event"]));
    expect(types(fixtures.serverToDevice)).toEqual(new Set(["welcome", "call", "cancel"]));
    for (const { stream, data, frame } of fixtures.streamFrames) {
      const bytes = Buffer.from(data, "base64");
      expect(Buffer.from(encodeStreamFrame(stream, bytes)).toString("base64")).toBe(frame);
      const decoded = decodeStreamFrame(Buffer.from(frame, "base64"))!;
      expect(decoded.stream).toBe(stream);
      expect(Buffer.from(decoded.data).toString("base64")).toBe(data);
    }
  });
});

describe("device link", () => {
  it("accepts only a native device's bearer credential", async () => {
    const { s, port } = await boot();
    const { token } = await nativeLogin(s);
    const cookie = s.client.cookie;
    expect(await connect(port, {}).closed).toBe(LIVE_CLOSE_DENIED);
    expect(await connect(port, { authorization: "Bearer nope" }).closed).toBe(LIVE_CLOSE_DENIED);
    if (cookie) expect(await connect(port, { cookie: `${SESSION_COOKIE}=${cookie}` }).closed).toBe(LIVE_CLOSE_DENIED);
    const fromPage = connect(port, { authorization: `Bearer ${token}`, origin: "https://evil.example" });
    expect(await fromPage.closed).toBe(LIVE_CLOSE_DENIED);
  });

  it("lists what a linked device lends, follows changes, and forgets it when it goes", async () => {
    const { s, port } = await boot();
    const { deviceId, token } = await nativeLogin(s);
    const changes: string[] = [];
    s.host.plane.deviceLinks.onChange((id) => changes.push(id));
    expect((await devices(s, token)).find((d) => d.id === deviceId)?.link).toEqual({ online: false });
    expect((await devices(s, token)).find((d) => d.kind === "web")?.link).toBeNull();

    const device = await link(port, token);
    expect((await devices(s, token)).find((d) => d.id === deviceId)?.link).toMatchObject({
      online: true,
      offers: OFFERS,
    });
    device.send({ type: "offers", offers: { ...OFFERS, workspace: null } });
    await until(() => s.host.plane.deviceLinks.offers(deviceId)?.workspace === null);

    device.ws.close();
    await until(() => !s.host.plane.deviceLinks.online(deviceId));
    expect(changes).toEqual([deviceId, deviceId, deviceId]);
  });

  it("closes an older link when the device links again", async () => {
    const { s, port } = await boot();
    const { deviceId, token } = await nativeLogin(s);
    const first = await link(port, token);
    await link(port, token);
    expect(await first.closed).toBe(LINK_CLOSE_REPLACED);
    expect(s.host.plane.deviceLinks.online(deviceId)).toBe(true);
  });

  it("closes the link on an invalid frame, or anything but hello first", async () => {
    const { s, port } = await boot();
    const { token } = await nativeLogin(s);
    const early = connect(port, { authorization: `Bearer ${token}` });
    await new Promise((r) => early.ws.once("open", r));
    early.send({ type: "offers", offers: OFFERS });
    expect(await early.closed).toBe(1008);
    const device = await link(port, token);
    device.send({ type: "hello", protocol: 1, client: { kind: "macos", version: "1" }, offers: OFFERS });
    expect(await device.closed).toBe(1008);
    const garbled = await link(port, token);
    garbled.ws.send("{not json");
    expect(await garbled.closed).toBe(1008);
  });

  it("calls the device: results, refusals, deadlines, cancellation and going offline", async () => {
    const { s, port } = await boot();
    const { deviceId, token } = await nativeLogin(s);
    const links = s.host.plane.deviceLinks;
    const device = await link(port, token);

    const answered = links.call(deviceId, "env", "ping", { a: 1 }, { timeoutMs: 5_000 });
    const call = await device.next();
    expect(call).toMatchObject({ type: "call", channel: "env", method: "ping", params: { a: 1 }, deadlineMs: 5_000 });
    device.send({ type: "result", id: call.id, result: { pong: true } });
    expect(await answered).toEqual({ pong: true });

    const refused = links.call(deviceId, "env", "read", {}, { timeoutMs: 5_000 });
    device.send({
      type: "error",
      id: (await device.next()).id,
      code: "refused",
      message: "Outside the added folders.",
    });
    await expect(refused).rejects.toMatchObject({ code: "refused", message: "Outside the added folders." });

    const late = links.call(deviceId, "env", "slow", {}, { timeoutMs: 50 });
    const slow = await device.next();
    await expect(late).rejects.toMatchObject({ code: "timeout" });
    expect(await device.next()).toEqual({ type: "cancel", id: slow.id });

    const abort = new AbortController();
    const stopped = links.call(deviceId, "env", "long", {}, { timeoutMs: 5_000, signal: abort.signal });
    const long = await device.next();
    abort.abort();
    await expect(stopped).rejects.toMatchObject({ code: "cancelled" });
    expect(await device.next()).toEqual({ type: "cancel", id: long.id });

    const lost = links.call(deviceId, "env", "hang", {}, { timeoutMs: 5_000 });
    await device.next();
    device.ws.close();
    await expect(lost).rejects.toBeInstanceOf(LinkCallError);
    await expect(links.call(deviceId, "env", "x", {}, { timeoutMs: 100 })).rejects.toMatchObject({
      code: "unavailable",
    });
  });

  it("carries byte streams both ways, keeps them apart, and ends them with the link", async () => {
    const { s, port } = await boot();
    const { deviceId, token } = await nativeLogin(s);
    const links = s.host.plane.deviceLinks;
    const device = await link(port, token);

    const opening = links.openStream(deviceId, "env");
    const open = await device.next();
    expect(open).toMatchObject({ method: "open", channel: "env" });
    const id = (open.params as { stream: string }).stream;
    device.send({ type: "result", id: open.id, result: {} });
    const stream = await opening;
    expect(stream.id).toBe(id);

    const openingOther = links.openStream(deviceId, "mcp:fs");
    const openOther = await device.next();
    device.send({ type: "result", id: openOther.id, result: {} });
    const other = await openingOther;

    stream.write(new TextEncoder().encode("to the device"));
    const frame = decodeStreamFrame(await device.nextBinary())!;
    expect(frame.stream).toBe(id);
    expect(new TextDecoder().decode(frame.data)).toBe("to the device");

    const received: string[] = [];
    const otherReceived: string[] = [];
    device.ws.send(encodeStreamFrame(id, new TextEncoder().encode("one ")));
    device.ws.send(encodeStreamFrame(other.id, new TextEncoder().encode("elsewhere")));
    device.ws.send(encodeStreamFrame(id, new TextEncoder().encode("two")));
    stream.onData((bytes) => received.push(new TextDecoder().decode(bytes)));
    other.onData((bytes) => otherReceived.push(new TextDecoder().decode(bytes)));
    const ended = new Promise<string>((r) => stream.onEnd(r));
    await until(() => received.join("") === "one two" && otherReceived.join("") === "elsewhere");
    device.ws.send(encodeStreamFrame(id, new Uint8Array(0)));
    expect(await ended).toBe("closed");

    const otherEnded = new Promise<string>((r) => other.onEnd(r));
    device.ws.close();
    expect(await otherEnded).toBe("the device went offline");
  });

  it("delivers a file that follows an event, and refuses one that does not match", async () => {
    const { s, port } = await boot();
    const { deviceId, token } = await nativeLogin(s);
    const events: DeviceEvent[] = [];
    s.host.plane.deviceLinks.onEvent(deviceId, "browser", (e) => events.push(e));
    const device = await link(port, token);
    const file = new TextEncoder().encode("a downloaded file");
    const sha256 = createHash("sha256").update(file).digest("hex");
    const send = (stream: string, hash: string) => {
      device.send({
        type: "event",
        channel: "browser",
        event: { type: "download", name: "a.txt" },
        transfer: { stream, size: file.length, sha256: hash },
      });
      device.ws.send(encodeStreamFrame(stream, file.subarray(0, 5)));
      device.ws.send(encodeStreamFrame(stream, file.subarray(5)));
      device.ws.send(encodeStreamFrame(stream, new Uint8Array(0)));
    };
    send("0".repeat(32), sha256);
    send("1".repeat(32), "f".repeat(64));
    device.send({ type: "event", channel: "browser", event: { type: "tab.closed" } });
    await until(() => events.length === 3);
    expect(events[0]!.file).toBeUndefined();
    expect(events[0]!.staged).toBeDefined();
    expect(new TextDecoder().decode(await collect(events[0]!.staged!.stream()))).toBe("a downloaded file");
    await events[0]!.staged!.dispose();
    expect(events[1]).toMatchObject({ fileError: "The file did not match its checksum." });
    expect(events[2]).toEqual({ event: { type: "tab.closed" } });
  });

  it("reports early-ended and over-limit transfers and cleans up staged files", async () => {
    const { s, port } = await boot();
    const { deviceId, token } = await nativeLogin(s);
    const events: DeviceEvent[] = [];
    s.host.plane.deviceLinks.onEvent(deviceId, "browser", (e) => events.push(e));
    const device = await link(port, token);
    const short = new TextEncoder().encode("short");
    device.send({
      type: "event",
      channel: "browser",
      event: { type: "download", name: "early.txt" },
      transfer: { stream: "2".repeat(32), size: 20, sha256: "a".repeat(64) },
    });
    device.ws.send(encodeStreamFrame("2".repeat(32), short));
    device.ws.send(encodeStreamFrame("2".repeat(32), new Uint8Array(0)));
    await until(() => events.length === 1);
    expect(events[0]).toMatchObject({ fileError: "The file ended early." });
    expect(events[0]!.staged).toBeUndefined();

    updateBehavior(s.host.plane.store, CONFIGLESS, { devices: { downloadLimitMiB: 1 } });
    device.send({
      type: "event",
      channel: "browser",
      event: { type: "download", name: "huge.iso" },
      transfer: { stream: "3".repeat(32), size: 2 * 1024 * 1024, sha256: "b".repeat(64) },
    });
    device.ws.send(encodeStreamFrame("3".repeat(32), new Uint8Array(0)));
    await until(() => events.length === 2);
    expect(events[1]).toMatchObject({ fileError: "The file is larger than the server accepts." });
    expect(events[1]!.staged).toBeUndefined();
    expect(readdirSync(join(s.dir, "uploads"))).toEqual([]);
  });

  it("closes the link when the device is revoked", async () => {
    const { s, port } = await boot();
    const { deviceId, token } = await nativeLogin(s);
    const device = await link(port, token);
    expect((await s.client.call("DELETE", `/api/devices/${deviceId}`)).status).toBe(200);
    expect(await device.closed).toBe(LINK_CLOSE_REVOKED);
    expect(s.host.plane.deviceLinks.online(deviceId)).toBe(false);
  });

  it("closes a pre-hello link when the device is revoked before hello arrives", async () => {
    const { s, port } = await boot();
    const { deviceId, token } = await nativeLogin(s);
    const device = connect(port, { authorization: `Bearer ${token}` });
    await new Promise((r) => device.ws.once("open", r));
    await until(() => s.host.plane.deviceLinks.hasPending(deviceId));
    expect((await s.client.call("DELETE", `/api/devices/${deviceId}`)).status).toBe(200);
    expect(await device.closed).toBe(LINK_CLOSE_REVOKED);
    expect(s.host.plane.deviceLinks.online(deviceId)).toBe(false);
    expect(s.host.plane.deviceLinks.hasPending(deviceId)).toBe(false);
  });

  it("closes a connection that never says hello", () => {
    vi.useFakeTimers();
    try {
      const links = new DeviceLinks({ clock: systemClock, log: nullLogger });
      const closed: number[] = [];
      const socket = { sendText: () => {}, sendBinary: () => {}, close: (code: number) => closed.push(code) };
      links.attach({ id: "silent", label: "Silent" }, socket);
      links.attach({ id: "box", label: "Box" }, socket).text(
        JSON.stringify({
          type: "hello",
          protocol: DEVICE_LINK_PROTOCOL,
          client: { kind: "linux", version: "1" },
          offers: NO_OFFERS,
        }),
      );
      vi.advanceTimersByTime(60_000);
      expect(closed).toEqual([1008]);
      expect([links.hasPending("silent"), links.online("box")]).toEqual([false, true]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses upgrades on other paths", async () => {
    const { port } = await boot();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/elsewhere`);
    sockets.push(ws);
    await new Promise<void>((r) => ws.on("error", () => r()));
  });
});
