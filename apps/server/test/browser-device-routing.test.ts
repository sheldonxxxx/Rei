// The owner's browser on a linked device (ADR 0033) without a real Chromium: a fake device on a real link, whose
// browser is a fake driver, so the routing, the device approval, the private-data flag, downloads and losing the
// device run in every test run. test/browser-device.test.ts runs the same path over a real Chromium (opt in).
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import type { ProfileName, Trigger } from "@rei/protocol";
import { DEVICE_LINK_PATH, type DeviceOffers } from "@rei/protocol";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { totpCode } from "../src/auth/totp.ts";
import type { DeviceDownload, DeviceDownloadStart } from "../src/browser/device-tab-source.ts";
import { deviceLinkUpgrade } from "../src/node/device-link.ts";
import { attachUpgrades } from "../src/node/upgrades.ts";
import { CONFIGLESS, updateBehavior } from "../src/pi/behavior-settings.ts";
import type { TriggerFields } from "../src/triggers/spec.ts";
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
async function boot(browser: { takeoverIdleMs?: number; takeoverDeviceIdleMs?: number } = {}) {
  const device = new FakeBrowser().page(MAIL, {
    title: "Inbox",
    snapshot: '- heading "Your inbox" [ref=e1]\n- paragraph: 3 unread messages',
  });
  const downloads = new Set<(key: string | undefined, download: DeviceDownload) => void>();
  const downloadStarts = new Set<(key: string | undefined, start: DeviceDownloadStart) => void>();
  const takeoverContinues = new Set<(key: string) => void>();
  const acks: { downloadId: string | number; saved: boolean }[] = [];
  let made = 0;
  let closed = 0;
  const s = (await startBrowserServer({
    ...(Object.keys(browser).length > 0
      ? { config: { browser: { mode: "cdp", cdpUrl: "http://fake:9223", ...browser } } }
      : {}),
    deviceBrowser: () => {
      made++;
      return {
        driver: device,
        onDownload: (l) => {
          downloads.add(l);
          return () => downloads.delete(l);
        },
        onDownloadStart: (l) => {
          downloadStarts.add(l);
          return () => downloadStarts.delete(l);
        },
        onTakeoverContinue: (l) => {
          takeoverContinues.add(l);
          return () => takeoverContinues.delete(l);
        },
        ackDownload: (downloadId, saved) => {
          acks.push({ downloadId, saved });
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
    headers: { "content-type": "application/json", "x-rei-client": "macos/3" },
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
    downloadStart: (key: string | undefined, start: DeviceDownloadStart) => {
      for (const l of downloadStarts) l(key, start);
    },
    takeoverContinue: (key: string) => {
      for (const l of takeoverContinues) l(key);
    },
    acks,
    made: () => made,
    closed: () => closed,
  };
}

const taintOf = (s: BrowserServer, id: string): string[] =>
  JSON.parse(s.host.plane.store.sessions.getSessionRow(id)!.taint);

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

  it("never asks in YOLO (including trigger runs), refuses an unknown device, and shows the browsers in the index", async () => {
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
    const triggerResult = await callTool(s, run, "browser_open", { url: MAIL, on: label });
    expect(triggerResult.last!.isError).toBe(false);
    expect(await pending(s)).toEqual([]);
    expect(device.hasWindow(run)).toBe(true);
    expect(taintOf(s, run)).toContain("private");
  });

  it("lets a trigger allow a device browser, keeps destinationless allows from bypassing it, and keeps Strict site checks", async () => {
    const { s, device, deviceId, label } = await boot();
    const agentId = s.host.plane.store.agents.defaultAgentId()!;
    const triggers = s.host.plane.triggers.store;
    const makeTrigger = (over: Partial<TriggerFields> = {}): Trigger =>
      triggers.create({
        agentId,
        createdBySessionId: null,
        fields: {
          name: "Browser check",
          start: { kind: "schedule", schedule: { kind: "daily", times: ["09:00"], timeZone: "UTC" } },
          action: { kind: "prompt", prompt: tool("browser_open", { url: MAIL, on: label }) },
          landing: "new",
          report: "on_change",
          hideInList: true,
          latenessMinutes: 120,
          catchUp: "once",
          overlap: "skip",
          profile: "standard",
          allow: [],
          ...over,
        },
      });
    const runNow = async (t: Trigger) => {
      const before = triggers.runsOfTrigger(t.id).length;
      expect((await s.client.post(`/api/triggers/${t.id}/run`, {})).status).toBe(200);
      return until(
        () => {
          const runs = triggers.runsOfTrigger(t.id);
          return runs.length > before ? (runs.at(-1)?.session_id ?? undefined) : undefined;
        },
        20_000,
        "the trigger run's session",
      );
    };
    const finished = (t: Trigger) =>
      until(
        () => {
          const run = triggers.get(t.id)!.lastRun;
          return run && run.status !== "running" && run.status !== "waiting" ? run : undefined;
        },
        20_000,
        "the trigger run to finish",
      );
    const makeRunSession = async (t: Trigger, profile: ProfileName) =>
      (
        await s.host.plane.store.createTriggerSession({
          agentId,
          triggerId: t.id,
          title: t.name,
          profile,
        })
      ).session.id;

    // Standard trigger: first run asks with "trigger" offered; approving saves the deviceId and finishes the run.
    const std = makeTrigger();
    const firstRun = await runNow(std);
    const [deviceCard] = await waitPending(s, firstRun);
    expect(deviceCard).toMatchObject({ connector: "browser", operation: "device", destination: deviceId });
    expect(deviceCard!.lengths).toEqual(["once", "session", "trigger"]);
    expect(device.hasWindow(firstRun)).toBe(false);
    await approve(s, firstRun, { length: "trigger" });
    expect((await finished(std)).status).toBe("succeeded");
    expect(device.hasWindow(firstRun)).toBe(true);
    expect(taintOf(s, firstRun)).toContain("private");
    expect(triggers.allow(triggers.row(std.id)!)).toEqual([{ tool: "browser_open", destination: deviceId }]);

    // Second run (fresh session) opens on that device automatically without asking, including after private taint.
    const secondRun = await makeRunSession(std, "standard");
    s.host.plane.store.sessions.addTaint(secondRun, ["private"]);
    const secondOpen = await callTool(s, secondRun, "browser_open", { url: MAIL, on: label });
    expect(secondOpen.last!.isError).toBe(false);
    expect(await pending(s)).toEqual([]);
    expect(device.hasWindow(secondRun)).toBe(true);

    // Destinationless browser_open allow entry must NOT authorize a device browser.
    const wildcard = makeTrigger({ allow: [{ tool: "browser_open" }] });
    const wildcardRun = await makeRunSession(wildcard, "standard");
    await say(s, wildcardRun, tool("browser_open", { url: MAIL, on: label }));
    const [wildcardCard] = await waitPending(s, wildcardRun);
    expect(wildcardCard).toMatchObject({ connector: "browser", operation: "device", destination: deviceId });
    expect(wildcardCard!.lengths).toEqual(["once", "session", "trigger"]);
    expect(device.hasWindow(wildcardRun)).toBe(false);

    // Strict trigger with device allow skips the device card and still asks for the site.
    const strict = makeTrigger({ profile: "strict", allow: [{ tool: "browser_open", destination: deviceId }] });
    const strictRun = await makeRunSession(strict, "strict");
    await say(s, strictRun, tool("browser_open", { url: MAIL, on: label }));
    const [siteCard] = await waitPending(s, strictRun);
    expect(siteCard).toMatchObject({ connector: "browser", operation: "open", destination: "mail.example" });
    expect(device.hasWindow(strictRun)).toBe(false);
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

  it("saves a download as a Library file with a notice, acks Library persistence, and says when a larger one stays on the device", async () => {
    const { s, label, device, download, downloadStart, acks } = await boot();
    const id = await chat(s);
    await setProfile(s, id, "yolo");
    await callTool(s, id, "browser_open", { url: MAIL, on: label });
    expect(device.downloadLimit?.()).toBe(100 * 1024 * 1024);
    const bytes = new TextEncoder().encode("the report");
    const file = {
      tabId: "t1",
      downloadId: "7",
      name: "report.txt",
      size: bytes.length,
      mediaType: "text/plain",
      path: "/Users/me/Downloads/report.txt",
    };
    downloadStart(id, { tabId: "t1", downloadId: "7", name: "report.txt", totalBytes: bytes.length });
    download(id, { ...file, file: bytes });
    await until(
      () => s.host.plane.store.db.get("SELECT id FROM attachments WHERE name = 'report.txt'") !== undefined,
      5_000,
      "the saved download",
    );
    await until(() => acks.length === 1, 5_000, "the download ack");
    expect(acks[0]).toEqual({ downloadId: "7", saved: true });
    const next = await callTool(s, id, "browser_snapshot", { view: "text" });
    expect(next.last!.text).toMatch(
      new RegExp(
        `Downloaded "report\\.txt" \\(Library file \\S+\\), also saved on ${label} at /Users/me/Downloads/report\\.txt\\.`,
      ),
    );

    updateBehavior(s.host.plane.store, CONFIGLESS, { devices: { downloadLimitMiB: 1 } });
    expect(device.downloadLimit?.()).toBe(1024 * 1024);
    download(id, { ...file, downloadId: "8", name: "big.iso", size: 2 * 1024 * 1024 });
    await until(() => acks.length === 2, 5_000, "the retained download ack");
    expect(acks[1]).toEqual({ downloadId: "8", saved: false });
    await new Promise((r) => setTimeout(r, 50));
    const after = await callTool(s, id, "browser_snapshot", { view: "text" });
    expect(after.last!.text).toContain(`Downloaded "big.iso" on ${label}`);
    expect(after.last!.text).toContain(`kept on ${label} only (larger than 1 MiB)`);
  });

  it("marks the chat private when browser_wait(download=true) or browser_download reads a device download", async () => {
    const { s, device, deviceId } = await boot();
    const waitChat = await chat(s);
    await setProfile(s, waitChat, "yolo");
    await s.host.plane.browser!.service.acquire(waitChat, undefined, deviceId);
    expect(taintOf(s, waitChat)).not.toContain("private");
    const waited = (await callTool(s, waitChat, "browser_wait", { download: true, timeout_s: 0.01 })).last!;
    expect(waited.isError).toBe(true);
    expect(taintOf(s, waitChat)).toContain("private");

    const downloadChat = await chat(s);
    await setProfile(s, downloadChat, "yolo");
    const service = s.host.plane.browser!.service;
    await service.acquire(downloadChat, undefined, deviceId);
    service.allowHost(downloadChat, "mail.example");
    device.captures.set("http://mail.example/report.txt", {
      name: "report.txt",
      mediaType: "text/plain",
      bytes: new TextEncoder().encode("report") as Uint8Array<ArrayBuffer>,
      url: "http://mail.example/report.txt",
    });
    expect(taintOf(s, downloadChat)).not.toContain("private");
    const result = (await callTool(s, downloadChat, "browser_download", { url: "http://mail.example/report.txt" }))
      .last!;
    expect(result.isError).toBe(false);
    expect(taintOf(s, downloadChat)).toContain("private");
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

  it("shows the device handoff for a pending request, completes it from Continue, and clears it on cancel or expiry", async () => {
    const { s, device, label, takeoverContinue } = await boot();
    const continued = await chat(s);
    await setProfile(s, continued, "yolo");
    await callTool(s, continued, "browser_open", { url: MAIL, on: label });
    const asked = await callTool(s, continued, "browser_takeover", { reason: "Sign in to the bank" });
    expect(asked.last!.isError).toBe(false);
    const pending = (await s.client.get(`/api/sessions/${continued}/browser`)).body.takeover;
    expect(pending.status).toBe("pending");
    // The device tab gets the handoff immediately while the database row stays pending.
    await until(
      () => device.takeovers.find((entry) => entry.key === continued && entry.active) || undefined,
      5_000,
      "the pending handoff to the extension",
    );
    expect(device.takeovers.find((entry) => entry.key === continued && entry.active)).toMatchObject({
      key: continued,
      active: true,
      reason: "Sign in to the bank",
      agent: expect.any(String),
    });
    expect(device.wins.get(continued)!.dialogMode).toBe("ask");
    expect(device.wins.get(continued)!.guard).toBeNull();
    // Agent browser calls park while the device takeover is pending too.
    const tk = s.host.plane.browser!.takeovers;
    expect(tk.park(continued, "tree", "task")).toBe(pending.id);
    let unblocked = false;
    const waiting = s.host.plane.browser!.service.waitForControl(continued).then(() => {
      unblocked = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(unblocked).toBe(false);

    // Continue starts the pending request and finishes it without POST /browser/takeover.
    takeoverContinue(continued);
    await waiting;
    expect(unblocked).toBe(true);
    await until(
      async () =>
        (await s.client.get(`/api/sessions/${continued}/browser`)).body.takeover === null ? true : undefined,
      5_000,
      "the takeover to finish from Continue",
    );
    const row = s.host.plane.store.db.get<{ status: string; note: string | null }>(
      "SELECT status, note FROM takeovers WHERE id = ?",
      pending.id,
    )!;
    expect(row).toMatchObject({ status: "done", note: null });
    expect(JSON.parse(s.host.plane.store.sessions.getSessionRow(continued)!.taint)).toContain("external");
    expect(device.takeovers.at(-1)).toMatchObject({ key: continued, active: false });
    expect(device.wins.get(continued)!.dialogMode).toBe("auto");
    expect(device.wins.get(continued)!.guard).not.toBeNull();
    expect(tk.park(continued, "tree", "task")).toBeUndefined();

    // Cancelling a pending device takeover also clears the chrome handoff.
    const cancelledChat = await chat(s);
    await setProfile(s, cancelledChat, "yolo");
    await callTool(s, cancelledChat, "browser_open", { url: MAIL, on: label });
    await callTool(s, cancelledChat, "browser_takeover", { reason: "Sign in again" });
    const pendingCancel = (await s.client.get(`/api/sessions/${cancelledChat}/browser`)).body.takeover;
    await until(
      () => device.takeovers.find((entry) => entry.key === cancelledChat && entry.active) || undefined,
      5_000,
      "the pending handoff",
    );
    expect((await s.client.post(`/api/takeovers/${pendingCancel.id}/end`, { action: "cancel" })).status).toBe(200);
    expect(device.takeovers.at(-1)).toMatchObject({ key: cancelledChat, active: false });
    expect(device.wins.get(cancelledChat)!.dialogMode).toBe("auto");
    expect(device.wins.get(cancelledChat)!.guard).not.toBeNull();

    // An expired pending device takeover clears the handoff as well.
    const expiredChat = await chat(s);
    await setProfile(s, expiredChat, "yolo");
    await callTool(s, expiredChat, "browser_open", { url: MAIL, on: label });
    await callTool(s, expiredChat, "browser_takeover", { reason: "Expire me" });
    const pendingExpire = (await s.client.get(`/api/sessions/${expiredChat}/browser`)).body.takeover;
    await until(
      () => device.takeovers.find((entry) => entry.key === expiredChat && entry.active) || undefined,
      5_000,
      "the pending handoff",
    );
    s.clock.advance(25 * 3_600_000);
    await tk.sweep();
    expect(
      s.host.plane.store.db.get<{ status: string; note: string | null }>(
        "SELECT status, note FROM takeovers WHERE id = ?",
        pendingExpire.id,
      ),
    ).toMatchObject({ status: "cancelled", note: "The request expired." });
    expect(device.takeovers.at(-1)).toMatchObject({ key: expiredChat, active: false });
    expect(device.wins.get(expiredChat)!.dialogMode).toBe("auto");

    // Deleting the session also clears a pending device takeover.
    const deletedChat = await chat(s);
    await setProfile(s, deletedChat, "yolo");
    await callTool(s, deletedChat, "browser_open", { url: MAIL, on: label });
    await callTool(s, deletedChat, "browser_takeover", { reason: "Session will go" });
    await until(
      () => device.takeovers.find((entry) => entry.key === deletedChat && entry.active) || undefined,
      5_000,
      "the pending handoff",
    );
    expect((await s.client.call("DELETE", `/api/sessions/${deletedChat}`)).status).toBe(200);
    expect(device.takeovers.at(-1)).toMatchObject({ key: deletedChat, active: false });
  });

  it("leaves you longer in your own browser, where your input does not show, and longer again with each new page", async () => {
    const { s, device, label } = await boot({ takeoverIdleMs: 50, takeoverDeviceIdleMs: 700 });
    const id = await chat(s);
    await setProfile(s, id, "yolo");
    await callTool(s, id, "browser_open", { url: MAIL, on: label });
    const started = await s.client.post(`/api/sessions/${id}/browser/takeover`, {});
    expect(started.status).toBe(200);
    const row = () =>
      s.host.plane.store.db.get<{ status: string; note: string | null }>(
        "SELECT status, note FROM takeovers WHERE session_id = ?",
        id,
      )!;
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    await wait(400);
    expect(row().status).toBe("active");
    device.emit({ type: "page", key: id, url: `${MAIL}sign-in`, title: "Sign in" });
    await wait(450);
    expect(row().status).toBe("active");
    // A title that counts by itself is not you.
    device.emit({ type: "page", key: id, url: `${MAIL}sign-in`, title: "Sign in (1)" });
    await wait(400);
    expect(row()).toEqual({ status: "cancelled", note: "Timed out: no input or new page for an hour." });
  });

  it("reopens a pending device takeover on that device after restart instead of Rei's browser", async () => {
    const { s, device, deviceId, label } = await boot();
    const id = await chat(s);
    await setProfile(s, id, "yolo");
    await callTool(s, id, "browser_open", { url: MAIL, on: label });
    await callTool(s, id, "browser_takeover", { reason: "Complete MFA" });
    const row = s.host.plane.store.db.get<{ id: string; device_id: string | null }>(
      "SELECT id, device_id FROM takeovers WHERE session_id = ?",
      id,
    );
    expect(row?.device_id).toBe(deviceId);

    // Simulate server restart losing in-memory windows while the pending DB takeover survives.
    device.wins.clear();
    await s.host.plane.browser!.service.closeSession(id);
    // Clear the cancellation caused by closeSession to mimic an ungraceful process restart.
    s.host.plane.store.db.run(
      "UPDATE takeovers SET status = 'pending', ended_at = NULL, note = NULL WHERE id = ?",
      row!.id,
    );
    const res = await s.client.post(`/api/sessions/${id}/browser/takeover`, {});
    expect(res.status).toBe(200);
    expect(device.hasWindow(id)).toBe(true);
    expect(s.fake.hasWindow(id)).toBe(false);
  });
});
