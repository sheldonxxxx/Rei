// The owner's browser on a linked device (ADR 0033) without a real Chromium: a fake device on a real link, whose
// browser is a fake driver, so the routing, the device approval, the private-data flag, downloads and losing the
// device run in every test run. test/browser-device.test.ts runs the same path over a real Chromium (opt in).
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { DEVICE_LINK_PATH, type DeviceOffers } from "@rei/protocol";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { totpCode } from "../src/auth/totp.ts";
import type { DeviceDownload } from "../src/browser/device-tab-source.ts";
import { deviceLinkUpgrade } from "../src/node/device-link.ts";
import { attachUpgrades } from "../src/node/upgrades.ts";
import { CONFIGLESS, updateBehavior } from "../src/pi/behavior-settings.ts";
import { approve, pending, setProfile, tool, waitPending } from "./helpers/approvals.ts";
import { type BrowserServer, FakeBrowser, startBrowserServer } from "./helpers/browser.ts";
import { until } from "./helpers/client.ts";
import { PASSWORD } from "./helpers/server.ts";
import { chat, detail, say } from "./helpers/sessions.ts";
import { callTool, toolResults } from "./helpers/web.ts";

const MAIL = "http://mail.example/";
const OFFERS: DeviceOffers = {
  browser: { name: "Chrome", version: "158", extension: "0.1.0" },
  workspace: null,
  mcp: [],
};

let server: (BrowserServer & { totpSecret: string }) | undefined;
let http: ReturnType<typeof serve> | undefined;
let closeSockets: (() => void) | undefined;
const sockets: WebSocket[] = [];

afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.terminate();
  closeSockets?.();
  (http as { closeAllConnections?: () => void } | undefined)?.closeAllConnections?.();
  await new Promise<void>((r) => (http ? http.close(() => r()) : r()));
  await server?.destroy();
  server = http = closeSockets = undefined;
});

/** A server whose container browser is a fake, and a Mac linked to it lending a browser that is another fake. */
async function boot() {
  const device = new FakeBrowser().page(MAIL, {
    title: "Inbox",
    snapshot: '- heading "Your inbox" [ref=e1]\n- paragraph: 3 unread messages',
  });
  const downloads = new Set<(key: string | undefined, download: DeviceDownload) => void>();
  let made = 0;
  let closed = 0;
  const s = (await startBrowserServer({
    deviceBrowser: () => {
      made++;
      return {
        driver: device,
        onDownload: (l) => {
          downloads.add(l);
          return () => downloads.delete(l);
        },
        close: async () => {
          closed++;
        },
      };
    },
  })) as BrowserServer & { totpSecret: string };
  server = s;
  http = serve({ fetch: s.host.plane.app.fetch, port: 0, hostname: "127.0.0.1" });
  await new Promise((r) => http!.once("listening", r));
  closeSockets = attachUpgrades(http as never, [
    deviceLinkUpgrade({ links: s.host.plane.deviceLinks, auth: s.host.plane.auth, log: s.host.log }),
  ]);
  s.clock.advance(31_000);
  const login = await s.host.plane.app.request("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json", "x-rei-client": "macos/1" },
    body: JSON.stringify({ password: PASSWORD, totpCode: await totpCode(s.totpSecret, s.clock.now()) }),
  });
  const { deviceId, token } = (await login.json()) as { deviceId: string; token: string };
  const ws = new WebSocket(`ws://127.0.0.1:${(http!.address() as AddressInfo).port}${DEVICE_LINK_PATH}`, {
    headers: { authorization: `Bearer ${token}` },
  });
  sockets.push(ws);
  await new Promise((r) => ws.once("open", r));
  const welcomed = new Promise((r) => ws.once("message", r));
  ws.send(JSON.stringify({ type: "hello", protocol: 1, client: { kind: "macos", version: "1.0" }, offers: OFFERS }));
  await welcomed;
  await until(() => s.host.plane.deviceLinks.online(deviceId), 5_000, "the device online");
  const label = s.host.plane.deviceLinks.list()[0]!.label;
  return {
    s,
    ws,
    device,
    deviceId,
    label,
    download: (key: string | undefined, d: DeviceDownload) => {
      for (const l of downloads) l(key, d);
    },
    made: () => made,
    closed: () => closed,
  };
}

const taintOf = (s: BrowserServer, id: string): string[] => JSON.parse(s.host.plane.store.getSessionRow(id)!.taint);

describe("a device's browser in a chat", () => {
  it("asks once per chat in Standard, routes each chat to its browser, and marks reads as private", async () => {
    const { s, device, deviceId, label } = await boot();
    const a = await chat(s);
    const b = await chat(s);
    await say(s, a, tool("browser_open", { url: MAIL, on: label }));
    const [card] = await waitPending(s, a);
    expect(card).toMatchObject({ connector: "browser", operation: "device", destination: deviceId });
    expect(card!.lengths).toEqual(["once", "session"]);
    expect(card!.summary).toBe(`Open ${MAIL} in Chrome on ${label}`);
    expect(device.hasWindow(a)).toBe(false);
    await approve(s, a, { length: "session" });
    expect(device.hasWindow(a)).toBe(true);
    expect(toolResults(s, a).at(-1)!.text).toContain("3 unread messages");
    expect(taintOf(s, a)).toContain("private");
    expect((await detail(s, a)).session.browser).toMatchObject({ url: MAIL, device: label });

    // For this chat: no second card, by id as well as by name.
    const again = await callTool(s, a, "browser_open", { url: MAIL, on: deviceId.toUpperCase() });
    expect(again.last!.isError).toBe(false);
    expect(await pending(s)).toEqual([]);

    // Without on: Rei's own browser, for this chat and the other.
    await callTool(s, b, "browser_open", { url: "https://shop.example/" });
    expect(s.fake.hasWindow(b)).toBe(true);
    expect(device.hasWindow(b)).toBe(false);
    expect(taintOf(s, b)).not.toContain("private");
    await callTool(s, a, "browser_open", { url: "https://shop.example/" });
    expect(device.hasWindow(a)).toBe(false);
    expect(s.fake.hasWindow(a)).toBe(true);
    expect((await detail(s, a)).session.browser?.device).toBeUndefined();
  });

  it("never asks in YOLO, refuses a trigger's run and an unknown device, and shows the browsers in the index", async () => {
    const { s, device, label } = await boot();
    const id = await chat(s);
    await setProfile(s, id, "yolo");
    expect((await callTool(s, id, "browser_open", { url: MAIL, on: label })).last!.isError).toBe(false);
    expect(await pending(s)).toEqual([]);
    expect(device.hasWindow(id)).toBe(true);
    expect(s.host.plane.browser!.service.deviceBrowsers()).toEqual([
      { deviceId: expect.any(String), label, browser: "Chrome" },
    ]);

    const unknown = await callTool(s, id, "browser_open", { url: MAIL, on: "Laptop" });
    expect(unknown.last!.isError).toBe(true);
    expect(unknown.last!.text).toContain(`Online: Chrome on ${JSON.stringify(label)}`);

    const run = await chat(s);
    await setProfile(s, run, "yolo");
    s.host.plane.store.db.run("UPDATE sessions SET origin = 'trigger' WHERE id = ?", run);
    const refused = await callTool(s, run, "browser_open", { url: MAIL, on: label });
    expect(refused.last!.isError).toBe(true);
    expect(refused.last!.text).toContain("trigger's run cannot use the owner's browser");
    expect(device.hasWindow(run)).toBe(false);
  });

  it("keeps device windows apart from the container's limit, at most three per device", async () => {
    const { s, device, label } = await boot();
    const chats = await Promise.all([0, 1, 2, 3, 4, 5].map(() => chat(s)));
    for (const id of chats) await setProfile(s, id, "yolo");
    for (const id of chats.slice(0, 3)) await callTool(s, id, "browser_open", { url: "https://shop.example/" });
    for (const id of chats.slice(3)) await callTool(s, id, "browser_open", { url: MAIL, on: label });
    expect(chats.slice(0, 3).every((id) => s.fake.hasWindow(id))).toBe(true);
    expect(chats.slice(3).every((id) => device.hasWindow(id))).toBe(true);
    // A fourth device window takes the place of an idle one there, not of a container window.
    const fourth = await chat(s);
    await setProfile(s, fourth, "yolo");
    await callTool(s, fourth, "browser_open", { url: MAIL, on: label });
    expect(device.hasWindow(fourth)).toBe(true);
    expect(chats.slice(3).filter((id) => device.hasWindow(id))).toHaveLength(2);
    expect(chats.slice(0, 3).every((id) => s.fake.hasWindow(id))).toBe(true);
  });

  it("saves a download as a Library file with a notice, and says when a larger one stays on the device", async () => {
    const { s, label, download } = await boot();
    const id = await chat(s);
    await setProfile(s, id, "yolo");
    await callTool(s, id, "browser_open", { url: MAIL, on: label });
    const bytes = new TextEncoder().encode("the report");
    const file = {
      tabId: "t1",
      name: "report.txt",
      size: bytes.length,
      mediaType: "text/plain",
      path: "/Users/me/Downloads/report.txt",
    };
    download(id, { ...file, file: bytes });
    await until(
      () => s.host.plane.store.db.get("SELECT id FROM attachments WHERE name = 'report.txt'") !== undefined,
      5_000,
      "the saved download",
    );
    const next = await callTool(s, id, "browser_snapshot", { view: "text" });
    expect(next.last!.text).toMatch(
      new RegExp(
        `Downloaded "report\\.txt" \\(Library file \\S+\\), also saved on ${label} at /Users/me/Downloads/report\\.txt\\.`,
      ),
    );

    updateBehavior(s.host.plane.store, CONFIGLESS, { devices: { downloadLimitMiB: 1 } });
    download(id, { ...file, name: "big.iso", size: 2 * 1024 * 1024 });
    await new Promise((r) => setTimeout(r, 50));
    const after = await callTool(s, id, "browser_snapshot", { view: "text" });
    expect(after.last!.text).toContain(`Downloaded "big.iso" on ${label}`);
    expect(after.last!.text).toContain(`kept on ${label} only (larger than 1 MiB)`);
  });

  it("closes the device's windows with the reason when it goes offline or stops lending its browser", async () => {
    const booted = await boot();
    const { s, ws, label } = booted;
    const id = await chat(s);
    await setProfile(s, id, "yolo");
    await callTool(s, id, "browser_open", { url: MAIL, on: label });
    ws.send(JSON.stringify({ type: "offers", offers: { ...OFFERS, browser: null } }));
    await until(() => !s.host.plane.browser!.service.hasWindow(id), 5_000, "the window gone");
    const withdrawn = await callTool(s, id, "browser_snapshot", {});
    expect(withdrawn.last!.text).toContain("The device stopped lending its browser");
    expect(booted.closed()).toBe(1);

    ws.send(JSON.stringify({ type: "offers", offers: OFFERS }));
    await until(() => s.host.plane.browser!.service.deviceBrowsers().length === 1, 5_000, "lending again");
    await callTool(s, id, "browser_open", { url: MAIL, on: label });
    expect(booted.made()).toBe(2);
    ws.close();
    await until(() => !s.host.plane.browser!.service.hasWindow(id), 5_000, "the window gone");
    const offline = await callTool(s, id, "browser_snapshot", {});
    expect(offline.last!.text).toContain("The device went offline");
    expect(booted.closed()).toBe(2);
  });
});
