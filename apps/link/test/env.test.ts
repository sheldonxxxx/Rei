import { chmodSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { nullLogger } from "@rei/logging";
import { afterEach, describe, expect, it } from "vitest";
import { saveCredential } from "../src/credential.ts";
import { envLender, PiEnvFrameSniffer, probeBubblewrap } from "../src/env.ts";
import { piEnvBinary } from "../src/pi-env.ts";
import { resolveReal } from "../src/sandbox.ts";
import { LinkService } from "../src/service.ts";
import { DEFAULT_SETTINGS, saveSettings } from "../src/settings.ts";
import { cleanup, fakeLinkServer, onCleanup, tempPaths, until } from "./helpers.ts";

afterEach(cleanup);

/** One pi-env frame: length, type, id, JSON length, JSON. */
function frame(type: number, id: number, json: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(json));
  const out = Buffer.alloc(13 + body.length);
  out.writeUInt32BE(9 + body.length, 0);
  out[4] = type;
  out.writeUInt32BE(id, 5);
  out.writeUInt32BE(body.length, 9);
  body.copy(out, 13);
  return out;
}

describe("the pi-env frame reader", () => {
  it("knows which commands run, across split frames, and only after pi-env's marker", () => {
    const sniffer = new PiEnvFrameSniffer("ab12");
    const request = frame(1, 7, { op: "exec", cwd: "/w/app", command: "npm test" });
    sniffer.feedStdin(request.subarray(0, 5));
    expect(sniffer.activeCount).toBe(0);
    sniffer.feedStdin(request.subarray(5));
    sniffer.feedStdin(frame(1, 8, { op: "exec", cwd: "/w/app", argv: ["git", "status"] }));
    sniffer.feedStdin(frame(1, 9, { op: "read", path: "/w/app/x" }));
    expect(sniffer.activeCount).toBe(2);
    expect(sniffer.latest()).toEqual({ cwd: "/w/app", command: "git status" });
    // A result before the marker does not count.
    sniffer.feedStdout(frame(2, 8, {}));
    expect(sniffer.activeCount).toBe(2);
    sniffer.feedStdout(Buffer.concat([Buffer.from("noise PI-ENV ab12\n"), frame(2, 8, {})]));
    expect(sniffer.latest()).toEqual({ cwd: "/w/app", command: "npm test" });
    sniffer.feedStdout(frame(3, 7, {}));
    expect(sniffer.activeCount).toBe(0);
  });
});

const TOKEN = "tok_1234567890abcdefghij";
const STREAM = "0123456789abcdef0123456789abcdef";

async function lendingService(
  options: { bubblewrap?: string; realProbe?: boolean; realDaemon?: boolean; idleMs?: number } = {},
) {
  const paths = tempPaths();
  const folder = resolveReal(join(paths.home, "work/app"), paths.home);
  mkdirSync(folder, { recursive: true });
  // A stand-in for pi-env: says its marker, then echoes what it is sent.
  const fake = join(paths.home, "fake-pi-env");
  writeFileSync(fake, '#!/bin/sh\nprintf "PI-ENV %s\\n" "$3"\nexec cat\n');
  chmodSync(fake, 0o755);
  saveSettings(paths.settings, {
    ...DEFAULT_SETTINGS,
    folders: [{ key: "app", name: "app", path: folder, readOnly: false }],
  });
  const server = await fakeLinkServer();
  onCleanup(server.close);
  saveCredential(paths.credential, { origin: server.origin, token: TOKEN, deviceId: "dev_box", label: "box" });
  const service = new LinkService({
    paths,
    log: nullLogger,
    version: "9.9.9",
    lenders: (context) => [
      envLender(context, {
        probe: options.realProbe ? probeBubblewrap : () => options.bubblewrap,
        binary: options.realDaemon ? piEnvBinary : () => ({ path: fake, version: "1.10.0" }),
        ...(options.idleMs === undefined ? {} : { idleMs: options.idleMs }),
        shell: "/bin/sh",
      }),
    ],
    defaultTarget: () => "multi-user.target",
    backoff: () => 20,
  });
  await service.start();
  onCleanup(() => service.close());
  return { server, service, folder, paths };
}

describe("lending folders", () => {
  it("offers the folders with os linux and headless, and relays pi-env outside the sandbox", async () => {
    const { server, service, folder } = await lendingService();
    const hello = await server.next("hello");
    expect(hello.offers).toMatchObject({
      workspace: {
        folders: [{ key: "app", name: "app", path: folder, readOnly: false }],
        os: "linux",
        shell: "/bin/sh",
        envVersion: "1.10.0",
        headless: true,
        sandboxNetwork: false,
      },
    });
    await until(() => service.link.state === "lending");
    server.send({
      type: "call",
      id: "c1",
      channel: "env-outside",
      method: "open",
      params: { stream: STREAM, token: "ab12" },
      deadlineMs: 5000,
    });
    expect(await server.next("result")).toMatchObject({ id: "c1", result: {} });
    await until(() => Buffer.concat(server.binaries.map((b) => b.data)).includes("PI-ENV ab12\n"));
    server.sendStream(STREAM, Buffer.from("hello"));
    await until(() =>
      Buffer.concat(server.binaries.map((b) => b.data))
        .toString()
        .endsWith("hello"),
    );
    // Closing the stream ends the daemon.
    server.sendStream(STREAM, new Uint8Array());
    await until(() => (service.status().lenders.env as { activity: unknown[] }).activity.length === 0);
  });

  it("refuses bad requests, and lends nothing without a working sandbox", async () => {
    const { server, service } = await lendingService({ bubblewrap: "Folders not lent: bubblewrap is not installed." });
    const hello = await server.next("hello");
    expect((hello.offers as { workspace: unknown }).workspace).toBeNull();
    await until(() => service.link.state === "lending");
    expect(service.status().lenders.env).toMatchObject({ problem: expect.stringMatching(/bubblewrap/) });
    server.send({
      type: "call",
      id: "c2",
      channel: "env",
      method: "open",
      params: { stream: STREAM, token: "ab12" },
      deadlineMs: 5000,
    });
    expect(await server.next("error")).toMatchObject({ id: "c2", code: "unavailable" });
  });
});

describe.runIf(process.platform === "linux" && probeBubblewrap() === undefined)("the env channel in bubblewrap", () => {
  it("runs pi-env inside the sandbox and relays it", async () => {
    const { server, service } = await lendingService({ realProbe: true });
    await server.next("hello");
    await until(() => service.link.state === "lending");
    server.send({
      type: "call",
      id: "c3",
      channel: "env",
      method: "open",
      params: { stream: STREAM, token: "cd34" },
      deadlineMs: 5000,
    });
    expect(await server.next("result")).toMatchObject({ id: "c3", result: {} });
    await until(() => Buffer.concat(server.binaries.map((b) => b.data)).includes("PI-ENV cd34\n"));
    server.sendStream(STREAM, Buffer.from("inside"));
    await until(() =>
      Buffer.concat(server.binaries.map((b) => b.data))
        .toString()
        .endsWith("inside"),
    );
  });

  /** A lent folder with the real daemon in both channels, and how to run a command in each. */
  async function commands(idleMs: number) {
    const { server, service, folder, paths } = await lendingService({ realProbe: true, realDaemon: true, idleMs });
    await server.next("hello");
    await until(() => service.link.state === "lending");
    let opened = 0;
    let requests = 1;
    const activity = () => (service.status().lenders.env as { activity: { command: string }[] }).activity;
    /** Whether the guard still has to scan: it keeps its state until its last scan is done. */
    const guarding = () => existsSync(join(paths.state, "git-guard.json"));
    const open = async (channel: "env" | "env-outside") => {
      const stream = String(++opened).padStart(32, "0");
      server.send({
        type: "call",
        id: `o${opened}`,
        channel,
        method: "open",
        params: { stream, token: "ab12" },
        deadlineMs: 5000,
      });
      expect(await server.next("result")).toMatchObject({ id: `o${opened}` });
      const output = () => Buffer.concat(server.binaries.filter((b) => b.stream === stream).map((b) => b.data));
      await until(() => output().includes("PI-ENV ab12\n"));
      server.sendStream(stream, frame(1, 1, { op: "hello", protocol: 1 }));
      return {
        /** The stream ended, so the daemon behind it is gone. */
        ended: () => server.binaries.some((b) => b.stream === stream && b.data.length === 0),
        start: (command: string) => {
          const id = ++requests;
          const env = { PATH: process.env.PATH ?? "" };
          server.sendStream(stream, frame(1, id, { op: "exec", command, cwd: folder, env, inheritEnv: true }));
          const result = Buffer.alloc(5);
          result[0] = 2;
          result.writeUInt32BE(id, 1);
          return () => output().includes(result);
        },
      };
    };
    return {
      folder,
      open,
      guarding,
      activity,
      status: () => service.status().lenders.env as { quarantined?: { from: string }[] },
    };
  }

  it("ends the sandbox once it has nothing to do, so a repository the owner makes then stays", async () => {
    const { folder, open, guarding } = await commands(500);
    const inside = await open("env");
    await until(inside.start("mkdir made && sleep 0.8"));
    expect(inside.ended()).toBe(false);
    await until(inside.ended);
    await until(() => !guarding());
    mkdirSync(join(folder, "mine/.git"), { recursive: true });
    const again = await open("env");
    // Known to the next sandbox, which can read it and not write to it.
    await until(again.start("echo x > mine/.git/config; ls mine/.git > seen"));
    expect(readdirSync(join(folder, "mine/.git"))).toEqual([]);
    expect(existsSync(join(folder, "seen"))).toBe(true);
  });

  it("keeps the sandbox while something a command left behind still runs", async () => {
    const { open } = await commands(300);
    const inside = await open("env");
    await until(inside.start("setsid sleep 2 >/dev/null 2>&1 & sleep 0.1"));
    await new Promise((resolve) => setTimeout(resolve, 900));
    expect(inside.ended()).toBe(false);
    await until(inside.ended);
  });

  it("ends an idle sandbox before a command outside it, whose new repository stays and is then read only", async () => {
    const { folder, open } = await commands(60_000);
    const inside = await open("env");
    await until(inside.start("mkdir -p planted/.git"));
    const outside = await open("env-outside");
    expect(inside.ended()).toBe(true);
    expect(readdirSync(join(folder, "planted"))).toEqual([".git.rei-quarantine"]);
    await until(outside.start("mkdir -p cloned/.git/hooks"));
    const again = await open("env");
    await until(again.start("echo x > cloned/.git/hooks/post-checkout; true"));
    expect(readdirSync(join(folder, "cloned/.git/hooks"))).toEqual([]);
  });

  it("goes on guarding while a command outside runs beside one in the sandbox", async () => {
    const { folder, open, activity, status } = await commands(60_000);
    const inside = await open("env");
    const outside = await open("env-outside");
    const working = await open("env");
    expect(inside.ended()).toBe(true);
    const done = working.start("sleep 0.3; mkdir -p planted/.git; sleep 0.5");
    await until(() => activity().length === 1);
    await until(outside.start("sleep 0.6"));
    expect(working.ended()).toBe(false);
    expect(readdirSync(join(folder, "planted"))).toEqual([".git.rei-quarantine"]);
    expect(status().quarantined?.map((q) => q.from)).toEqual([join(folder, "planted/.git")]);
    await until(done);
  });
});
