import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { nullLogger } from "@rei/logging";
import { afterEach, describe, expect, it } from "vitest";
import { saveCredential } from "../src/credential.ts";
import { envLender, PiEnvFrameSniffer, probeBubblewrap } from "../src/env.ts";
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

async function lendingService(options: { bubblewrap?: string; realProbe?: boolean } = {}) {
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
        binary: () => ({ path: fake, version: "1.10.0" }),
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
});
