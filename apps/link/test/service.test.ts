import { chmodSync, statSync } from "node:fs";
import { nullLogger } from "@rei/logging";
import { afterEach, describe, expect, it } from "vitest";
import { login, logout, setLending, status } from "../src/commands.ts";
import { askControl } from "../src/control.ts";
import { loadCredential, saveCredential } from "../src/credential.ts";
import { isHeadless } from "../src/headless.ts";
import { type Lender, LinkService } from "../src/service.ts";
import {
  DEFAULT_SETTINGS,
  loadSettings,
  mcpFingerprint,
  newKey,
  parseSettings,
  saveSettings,
} from "../src/settings.ts";
import { unitFile } from "../src/systemd.ts";
import { cleanup, fakeLinkServer, onCleanup, tempPaths, testCtx, testIo, until } from "./helpers.ts";

afterEach(cleanup);

const TOKEN = "tok_1234567890abcdefghij";

describe("settings", () => {
  it("reads leniently: bad entries cost only themselves", () => {
    const settings = parseSettings({
      lend: "yes",
      folders: [
        { key: "src", name: "src", path: "/home/me/src" },
        { key: "BAD KEY", name: "x", path: "/x" },
        { key: "rel", name: "x", path: "relative" },
        { key: "src", name: "dup", path: "/dup" },
      ],
      mcpServers: [{ key: "fs", name: "Files", command: "npx", environment: ["TOKEN", "bad-name"] }],
      headless: "maybe",
    });
    expect(settings.lend).toBe(true);
    expect(settings.folders).toEqual([{ key: "src", name: "src", path: "/home/me/src", readOnly: false }]);
    expect(settings.mcpServers[0]).toMatchObject({ arguments: [], environment: ["TOKEN"], enabled: true });
    expect(settings.headless).toBe("auto");
    expect(parseSettings(undefined)).toEqual(DEFAULT_SETTINGS);
  });

  it("makes keys from names and fingerprints MCP servers the way the Mac does", () => {
    expect(newKey("My Server!", [])).toMatch(/^my-server-[0-9a-f]{6}$/);
    expect(newKey("", [])).toMatch(/^item-[0-9a-f]{6}$/);
    // Same parts, same JSON with sorted keys as Swift's JSONEncoder (.sortedKeys, .withoutEscapingSlashes).
    const a = mcpFingerprint({ command: "/usr/bin/npx", arguments: ["-y", "x"], environment: ["B", "A", "B"] });
    const b = mcpFingerprint({
      command: "/usr/bin/npx",
      arguments: ["-y", "x"],
      environment: ["A", "B"],
      workingDirectory: "",
    });
    expect(a).toBe(b);
    expect(a).not.toBe(mcpFingerprint({ command: "/usr/bin/npx", arguments: ["-y", "y"], environment: ["A", "B"] }));
  });

  it("keeps settings private", () => {
    const paths = tempPaths();
    saveSettings(paths.settings, DEFAULT_SETTINGS);
    expect(statSync(paths.settings).mode & 0o777).toBe(0o600);
    expect(statSync(paths.config).mode & 0o777).toBe(0o700);
  });

  it("decides headless from the setting or the boot target", () => {
    expect(isHeadless("on", () => "graphical.target")).toBe(true);
    expect(isHeadless("off", () => "multi-user.target")).toBe(false);
    expect(isHeadless("auto", () => "graphical.target")).toBe(false);
    expect(isHeadless("auto", () => "multi-user.target")).toBe(true);
    expect(isHeadless("auto", () => undefined)).toBe(true);
  });

  it("writes a unit that runs serve and restarts on failure", () => {
    const unit = unitFile("/usr/bin/node", "/usr/lib/node_modules/rei-link/dist/rei-link.mjs");
    expect(unit).toContain("ExecStart=/usr/bin/node /usr/lib/node_modules/rei-link/dist/rei-link.mjs serve");
    expect(unit).toContain("Restart=on-failure");
    expect(unitFile("/opt/my node/node", "/x")).toContain('ExecStart="/opt/my node/node" /x serve');
  });
});

function fakeLender(): Lender & { applied: boolean[]; stopped: number } {
  const lender = {
    channels: ["env"] as const,
    applied: [] as boolean[],
    stopped: 0,
    apply(_s: unknown, lending: boolean) {
      lender.applied.push(lending);
    },
    offers: () => ({ mcp: [{ key: "m", name: "M", fingerprint: "0".repeat(64) }] }),
    call: async () => ({ ok: true }),
    status: () => ({ fine: true }),
    ops: { "fake.op": () => ({ ok: true as const, did: "it" }) },
    stop() {
      lender.stopped++;
    },
  };
  return lender;
}

async function startService(paths = tempPaths(), keepAliveMs?: number, fetcher?: typeof fetch) {
  const lender = fakeLender();
  const service = new LinkService({
    paths,
    log: nullLogger,
    version: "9.9.9",
    lenders: () => [lender],
    defaultTarget: () => "multi-user.target",
    backoff: () => 20,
    ...(keepAliveMs ? { keepAliveMs } : {}),
    ...(fetcher ? { fetcher } : {}),
  });
  await service.start();
  onCleanup(() => service.close());
  return { service, lender, paths };
}

describe("service", () => {
  it("links with the saved credential, answers the control socket and stops lending at once", async () => {
    const server = await fakeLinkServer();
    onCleanup(server.close);
    const paths = tempPaths();
    saveCredential(paths.credential, { origin: server.origin, token: TOKEN, deviceId: "dev_box", label: "box" });
    const { service, lender } = await startService(paths);
    expect((await server.next("hello")).offers).toMatchObject({ mcp: [{ key: "m" }] });
    await until(() => service.link.state === "lending");

    const answer = await askControl(paths.control, { op: "status" });
    expect(answer).toMatchObject({
      ok: true,
      status: { state: "lending", label: "box", headless: true, lending: true },
    });
    expect(await askControl(paths.control, { op: "fake.op" })).toEqual({ ok: true, did: "it" });

    const ctx = testCtx(paths);
    await status(ctx, false);
    expect(ctx.io.lines.join("\n")).toMatch(/Link: lending to .* as "box"/);
    await setLending(ctx, false);
    expect(lender.stopped).toBeGreaterThan(0);
    expect(service.link.state).toBe("off");
    expect(loadSettings(paths.settings).lend).toBe(false);
    await setLending(ctx, true);
    await until(() => service.link.state === "lending");
  });

  it("signs out when the server revokes the device, and refuses a credential others can read", async () => {
    const server = await fakeLinkServer({ accept: () => 4410 });
    onCleanup(server.close);
    const paths = tempPaths();
    saveCredential(paths.credential, { origin: server.origin, token: TOKEN, deviceId: "dev_box", label: "box" });
    const { service } = await startService(paths);
    await until(() => service.status().state === "signed_out");
    expect(loadCredential(paths.credential)).toBeUndefined();

    saveCredential(paths.credential, { origin: server.origin, token: TOKEN, deviceId: "dev_box", label: "box" });
    chmodSync(paths.credential, 0o644);
    service.reload();
    expect(service.status()).toMatchObject({ state: "signed_out", problem: expect.stringContaining("chmod 600") });
  });

  it("keeps the credential alive and notices when it stops working", async () => {
    const server = await fakeLinkServer({ welcome: false });
    onCleanup(server.close);
    const paths = tempPaths();
    saveCredential(paths.credential, { origin: server.origin, token: TOKEN, deviceId: "dev_box", label: "box" });
    let signedIn = true;
    const seen: string[] = [];
    const fetcher = (async (url: string, init: RequestInit) => {
      seen.push(`${url} ${(init.headers as Record<string, string>).authorization}`);
      return new Response(JSON.stringify({ setupRequired: false, signedIn, totpEnabled: false }));
    }) as unknown as typeof fetch;
    const { service } = await startService(paths, 30, fetcher);
    await until(() => seen.length > 0);
    expect(seen[0]).toBe(`${server.origin}/api/auth/state Bearer ${TOKEN}`);
    signedIn = false;
    await until(() => service.status().state === "signed_out");
  });
});

/** A fake server API for sign-in: health, auth state, device codes and password login. */
function fakeApi(options: { protocol?: number; approveAfter?: number; deny?: boolean } = {}) {
  const calls: { path: string; body?: unknown; headers: Record<string, string> }[] = [];
  let polls = 0;
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  const fetcher = (async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ path, body, headers: init.headers as Record<string, string> });
    switch (path) {
      case "/api/health":
        return json(200, { ok: true, protocolVersion: options.protocol ?? 2, minClientProtocol: 1 });
      case "/api/auth/state":
        return json(200, { setupRequired: false, signedIn: false, totpEnabled: true });
      case "/api/auth/device-codes":
        return json(200, { deviceCode: "dc", userCode: "ABCD-EFGH", expiresIn: 600, interval: 5 });
      case "/api/auth/device-codes/token":
        polls++;
        if (options.deny) return json(403, { error: { code: "denied", message: "Refused." } });
        if (polls === 1) return json(400, { error: { code: "slow_down", message: "Slow." } });
        if (polls < (options.approveAfter ?? 3))
          return json(400, { error: { code: "authorization_pending", message: "Wait." } });
        return json(200, { ok: true, deviceId: "dev_new", token: "tok_newnewnewnewnewnewnew" });
      case "/api/auth/login":
        return json(200, { ok: true, deviceId: "dev_pw", token: "tok_pwpwpwpwpwpwpwpwpwpw" });
      case "/api/auth/logout":
        return json(200, { ok: true });
    }
    return json(404, { error: { code: "not_found", message: "No." } });
  }) as unknown as typeof fetch;
  return { fetcher, calls };
}

describe("login", () => {
  it("signs in by code, slowing down when asked, and saves a private credential", async () => {
    const api = fakeApi();
    const ctx = testCtx();
    ctx.io.fetcher = api.fetcher;
    const slept: number[] = [];
    ctx.io.sleep = async (ms) => void slept.push(ms);
    await login(ctx, { server: "http://127.0.0.1:1", password: false, name: "box" });
    expect(ctx.io.lines.join("\n")).toContain("ABCD-EFGH");
    // slow_down adds five seconds to every later wait.
    expect(slept).toEqual([5000, 10000, 10000]);
    expect(api.calls.find((c) => c.path === "/api/auth/device-codes")).toMatchObject({
      body: { deviceLabel: "box" },
      headers: { "x-rei-client": "linux/2" },
    });
    expect(loadCredential(ctx.paths.credential)).toEqual({
      origin: "http://127.0.0.1:1",
      token: "tok_newnewnewnewnewnewnew",
      deviceId: "dev_new",
      label: "box",
    });
    expect(statSync(ctx.paths.credential).mode & 0o777).toBe(0o600);

    // Signing in again replaces the device: the old one is signed out.
    await login(ctx, { password: true, name: "box" });
    expect(api.calls.filter((c) => c.path === "/api/auth/logout")).toHaveLength(1);
    expect(loadCredential(ctx.paths.credential)?.deviceId).toBe("dev_pw");
  });

  it("asks for the password and authenticator code", async () => {
    const api = fakeApi();
    const ctx = testCtx(tempPaths(), testIo(["hunter2hunter2", "123456"]));
    ctx.io.fetcher = api.fetcher;
    await login(ctx, { server: "https://rei.example", password: true });
    expect(api.calls.find((c) => c.path === "/api/auth/login")?.body).toMatchObject({
      password: "hunter2hunter2",
      totpCode: "123456",
    });
  });

  it("refuses plain http to another host, an old server, and a refused code", async () => {
    const ctx = testCtx();
    await expect(login(ctx, { server: "http://rei.example", password: false })).rejects.toThrow(/https/);
    ctx.io.fetcher = fakeApi({ protocol: 1 }).fetcher;
    await expect(login(ctx, { server: "https://rei.example", password: false })).rejects.toThrow(/protocol 1/);
    ctx.io.fetcher = fakeApi({ deny: true }).fetcher;
    await expect(login(ctx, { server: "https://rei.example", password: false })).rejects.toThrow(/refused/);
    expect(loadCredential(ctx.paths.credential)).toBeUndefined();
  });

  it("signs out and forgets the credential", async () => {
    const api = fakeApi();
    const ctx = testCtx();
    ctx.io.fetcher = api.fetcher;
    saveCredential(ctx.paths.credential, { origin: "https://rei.example", token: TOKEN, deviceId: "d", label: "box" });
    await logout(ctx);
    expect(api.calls.find((c) => c.path === "/api/auth/logout")?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(loadCredential(ctx.paths.credential)).toBeUndefined();
  });
});
