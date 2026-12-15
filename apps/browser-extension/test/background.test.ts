import { describe, expect, it } from "vitest";
import { browserInfo, IDLE_ALARM, startExtension } from "../src/background.ts";
import { SECRET_KEY } from "../src/connection.ts";
import { authHmac, randomNonce } from "../src/pairing.ts";
import { popupStatus } from "../src/popup-protocol.ts";
import { IDLE_TAB_MS, TABS_KEY } from "../src/relay.ts";
import { RELAY_PATH } from "../src/wire.ts";
import { FakeChrome } from "./fake-chrome.ts";

class WorkerSocket {
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  readyState = 0;
  readonly sent: Record<string, unknown>[] = [];
  readonly url: string;
  constructor(url: string) {
    this.url = url;
  }
  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close(): void {
    this.readyState = 3;
  }
  drop(): void {
    this.readyState = 3;
    this.onclose?.();
  }
  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }
  answer(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

describe("the service worker", () => {
  it("names the browser from its brands", () => {
    expect(
      browserInfo(
        {
          userAgent: "",
          userAgentData: {
            brands: [
              { brand: "Not)A;Brand", version: "8" },
              { brand: "Chromium", version: "158" },
              { brand: "Google Chrome", version: "158" },
            ],
          },
        },
        "0.2.0",
      ),
    ).toEqual({ name: "Chrome", version: "158", extension: "0.2.0" });
    expect(
      browserInfo({ userAgent: "", userAgentData: { brands: [{ brand: "Brave", version: "1" }] } }, "x").name,
    ).toBe("Brave");
    expect(browserInfo({ userAgent: "Mozilla/5.0 Chrome/157.0.1 Safari" }, "x")).toEqual({
      name: "Chrome",
      version: "157",
      extension: "x",
    });
  });

  it("answers the popup: lending needs Rei connected, and taking back works on the current tab", async () => {
    const chrome = new FakeChrome();
    let listener: ((m: unknown, s: unknown, reply: (a: unknown) => void) => boolean | undefined) | undefined;
    const runtime = {
      id: "abcdefghijklmnop",
      getManifest: () => ({ version: "0.2.0" }),
      onMessage: { addListener: (l: typeof listener) => (listener = l) },
      onStartup: { addListener: () => undefined },
    };
    const sockets: { url: string }[] = [];
    const ext = startExtension(chrome.api, runtime as never, { name: "Chrome", version: "158", extension: "0.2.0" }, ((
      url: string,
    ) => {
      const s = { url, send: () => undefined, close: () => undefined, readyState: 0 };
      sockets.push(s);
      return s;
    }) as never);
    await new Promise((r) => setTimeout(r, 0));
    chrome.ownerTab("https://docs.example/", "Doc");
    expect((await ext.answer({ type: "status" })).state).toBe("unpaired");
    const lend = await ext.answer({ type: "lend" });
    expect(lend.error).toContain("Rei is not connected");
    expect(lend.tab).toBeNull();
    const reply = await new Promise((r) => listener!({ type: "status" }, {}, r));
    expect(reply).toMatchObject({ state: "unpaired", tab: null });
    expect((await ext.answer({ type: "takeBack" })).error).toBeNull();
    // The popup names its tab; Rei is not connected, so lending it fails the same way.
    expect((await ext.answer({ type: "lend", tabId: 12345 })).error).toContain("Rei is not connected");
    expect((await ext.answer({ type: "pair", code: "123456" })).state).toBe("refused");
    expect((await ext.answer({ type: "pair", code: "7K3M-9Q2X" })).state).toBe("connecting");
    expect(sockets[0]!.url).toBe("ws://127.0.0.1:47610/extension");
    expect((await ext.answer({ type: "unpair" })).state).toBe("unpaired");
  });

  it("words each state for the popup", () => {
    expect(popupStatus({ state: "connected", port: 1 }, "lent").text).toContain("Connected");
    expect(popupStatus({ state: "offline" }, undefined).text).toContain("not lending");
    expect(popupStatus({ state: "connecting" }, undefined).text).toContain("Connecting");
    expect(popupStatus({ state: "refused", reason: "Wrong code." }, undefined, "x")).toEqual({
      state: "refused",
      text: "Rei refused: Wrong code.",
      tab: null,
      error: "x",
      takeover: null,
    });
    expect(
      popupStatus({ state: "connected", port: 1 }, "opened", undefined, { agent: "Helper", reason: "Sign in" }),
    ).toMatchObject({
      takeover: { agent: "Helper", reason: "Sign in" },
    });
  });

  it("renders ON/RUN/WAIT toolbar badges, forwards the in-Chrome Continue click and handles settings", async () => {
    const chrome = new FakeChrome();
    chrome.store.set(SECRET_KEY, "secret");
    let listener: ((m: unknown, s: unknown, reply: (a: unknown) => void) => boolean | undefined) | undefined;
    const runtime = {
      id: "abcdefghijklmnop",
      getManifest: () => ({ version: "0.2.0" }),
      getURL: (path: string) => `chrome-extension://fake/${path}`,
      onMessage: { addListener: (l: typeof listener) => (listener = l) },
      onStartup: { addListener: () => undefined },
    };
    const sockets: WorkerSocket[] = [];
    const ext = startExtension(
      chrome.api,
      runtime as never,
      { name: "Chrome", version: "158", extension: "0.2.0" },
      (url) => {
        const socket = new WorkerSocket(url);
        sockets.push(socket);
        return socket as never;
      },
    );
    const until = async (check: () => boolean, timeoutMs = 3_000) => {
      const end = Date.now() + timeoutMs;
      while (Date.now() < end) {
        if (check()) return;
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      throw new Error("condition not reached");
    };
    await until(() => sockets.length > 0);
    const socket = sockets[0]!;
    socket.open();
    expect(socket.sent[0]).toMatchObject({ type: "hello", extensionId: "abcdefghijklmnop" });
    expect(socket.sent[0]).not.toHaveProperty("secret");
    const hello = socket.sent[0]!;
    const serverNonce = randomNonce();
    socket.answer({
      type: "challenge",
      serverNonce,
      hmac: await authHmac("secret", "server", 47610, RELAY_PATH, hello.clientNonce as string, serverNonce),
    });
    await until(() => socket.sent.some((frame) => frame.type === "auth"));
    expect(socket.sent[1]).toHaveProperty("hmac");
    expect(socket.sent[1]).not.toHaveProperty("secret");
    socket.answer({ type: "ready", blocked: [], settings: { tabPlacement: "window" } });
    await until(() => chrome.badgeText === "ON");
    expect(ext.relay.tabPlacement).toBe("window");

    socket.answer({ type: "call", id: "c1", method: "tab.open", params: { url: "https://mail.example/" } });
    await until(() => socket.sent.some((frame) => frame.type === "result" && frame.id === "c1"));
    const opened = socket.sent.find((frame) => frame.type === "result" && frame.id === "c1") as {
      result: { tabId: string };
    };
    const tabId = Number(opened.result.tabId);
    expect(chrome.badgeText).toBe("RUN");

    chrome.heldCommands.add(`${tabId}:Page.getLayoutMetrics`);
    socket.answer({
      type: "call",
      id: "c2",
      method: "tab.send",
      params: { tabId: String(tabId), method: "Page.getLayoutMetrics" },
    });
    await until(() => chrome.badgeText === "RUN");
    chrome.releaseHeld();
    await until(() => chrome.badgeText === "ON");

    socket.answer({
      type: "call",
      id: "c3",
      method: "tab.takeover",
      params: { tabId: String(tabId), active: true, agent: "Helper", reason: "Sign in" },
    });
    await until(() => chrome.badgeText === "WAIT");
    await until(() => chrome.notificationCalls.length > 0);
    expect(chrome.notificationCalls.at(-1)).toMatchObject({
      id: `rei-takeover-${tabId}`,
      options: { title: "Helper needs you on mail.example", message: "Sign in" },
    });
    expect(await ext.answer({ type: "status", tabId })).toMatchObject({
      state: "connected",
      tab: "opened",
      takeover: { agent: "Helper", reason: "Sign in" },
    });
    expect(await ext.answer({ type: "continueTakeover", tabId })).toMatchObject({
      error: null,
      takeover: { agent: "Helper", reason: "Sign in" },
    });
    await until(() =>
      socket.sent.some(
        (frame) =>
          frame.type === "event" && (frame.event as { type?: string } | undefined)?.type === "tab.takeoverContinue",
      ),
    );
    expect(socket.sent.at(-1)).toEqual({
      type: "event",
      event: { type: "tab.takeoverContinue", tabId: String(tabId) },
    });
    socket.answer({ type: "call", id: "c4", method: "tab.takeover", params: { tabId: String(tabId), active: false } });
    await until(() => chrome.badgeText === "ON");
    expect(await ext.answer({ type: "status", tabId })).toMatchObject({
      state: "connected",
      tab: "opened",
      takeover: null,
    });
    expect(await ext.answer({ type: "continueTakeover", tabId })).toMatchObject({
      error: "This tab is not waiting for takeover.",
      takeover: null,
    });
    expect(chrome.alarmCalls.map((entry) => entry.name)).toContain(IDLE_ALARM);
    expect(chrome.alarmCalls).toHaveLength(1);

    // Losing the link clears ON instead of showing a stale connected badge.
    socket.drop();
    await until(() => chrome.badgeText === "");
    await ext.connection.unpair().catch(() => undefined);
    ext.stop();
  });

  it("holds RUN across closely spaced calls instead of flickering back to ON", async () => {
    const chrome = new FakeChrome();
    chrome.store.set(SECRET_KEY, "secret");
    const runtime = {
      id: "abcdefghijklmnop",
      getManifest: () => ({ version: "0.2.0" }),
      getURL: (path: string) => `chrome-extension://fake/${path}`,
      onMessage: { addListener: () => undefined },
      onStartup: { addListener: () => undefined },
    };
    const sockets: WorkerSocket[] = [];
    const ext = startExtension(
      chrome.api,
      runtime as never,
      { name: "Chrome", version: "158", extension: "0.2.0" },
      (url) => {
        const socket = new WorkerSocket(url);
        sockets.push(socket);
        return socket as never;
      },
    );
    const until = async (check: () => boolean, timeoutMs = 3_000) => {
      const end = Date.now() + timeoutMs;
      while (Date.now() < end) {
        if (check()) return;
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      throw new Error("condition not reached");
    };
    await until(() => sockets.length > 0);
    const socket = sockets[0]!;
    socket.open();
    const hello = socket.sent[0]!;
    const serverNonce = randomNonce();
    socket.answer({
      type: "challenge",
      serverNonce,
      hmac: await authHmac("secret", "server", 47610, RELAY_PATH, hello.clientNonce as string, serverNonce),
    });
    await until(() => socket.sent.some((frame) => frame.type === "auth"));
    socket.answer({ type: "ready", blocked: [], settings: { tabPlacement: "group" } });
    await until(() => chrome.badgeText === "ON" && chrome.badgeColor === "#2563eb");

    socket.answer({ type: "call", id: "open", method: "tab.open", params: { url: "https://one.example/" } });
    await until(() => socket.sent.some((frame) => frame.type === "result" && frame.id === "open"));
    const opened = socket.sent.find((frame) => frame.type === "result" && frame.id === "open") as {
      result: { tabId: string };
    };
    const tabId = Number(opened.result.tabId);

    chrome.heldCommands.add(`${tabId}:Page.getLayoutMetrics`);
    socket.answer({
      type: "call",
      id: "first",
      method: "tab.send",
      params: { tabId: String(tabId), method: "Page.getLayoutMetrics" },
    });
    await until(() => chrome.badgeText === "RUN" && chrome.badgeColor === "#d97706");
    chrome.releaseHeld();
    await until(() => socket.sent.some((frame) => frame.type === "result" && frame.id === "first"));

    // A second call arrives immediately after the first returns; the badge must stay RUN rather than flashing ON.
    chrome.heldCommands.add(`${tabId}:DOM.getDocument`);
    socket.answer({
      type: "call",
      id: "second",
      method: "tab.send",
      params: { tabId: String(tabId), method: "DOM.getDocument" },
    });
    await until(() => chrome.pendingCommands.length > 0);
    expect(chrome.badgeText).toBe("RUN");
    expect(chrome.badgeColor).toBe("#d97706");
    expect(chrome.badgeTexts.filter((entry) => entry.text === "ON")).toHaveLength(1);

    chrome.releaseHeld();
    await until(() => socket.sent.some((frame) => frame.type === "result" && frame.id === "second"));
    await until(() => chrome.badgeText === "ON" && chrome.badgeColor === "#2563eb");
    expect(chrome.badgeTexts.filter((entry) => entry.text === "ON")).toHaveLength(2);

    // Idle title polling from the server is background work and must not flash RUN.
    socket.answer({
      type: "call",
      id: "poll",
      method: "tab.send",
      params: {
        tabId: String(tabId),
        method: "Accessibility.getFullAXTree",
        params: { frameId: "frame", depth: 1 },
        background: true,
      },
    });
    await until(() => socket.sent.some((frame) => frame.type === "result" && frame.id === "poll"));
    expect(chrome.badgeText).toBe("ON");
    expect(chrome.badgeColor).toBe("#2563eb");
    expect(chrome.badgeTexts.filter((entry) => entry.text === "ON")).toHaveLength(2);
    ext.stop();
  });

  it("does not recreate an existing idle alarm when the worker wakes", async () => {
    const chrome = new FakeChrome();
    chrome.alarms.set(IDLE_ALARM, { name: IDLE_ALARM, periodInMinutes: 5 });
    let listener: ((m: unknown, s: unknown, reply: (a: unknown) => void) => boolean | undefined) | undefined;
    const runtime = {
      id: "abcdefghijklmnop",
      getManifest: () => ({ version: "0.2.0" }),
      onMessage: { addListener: (l: typeof listener) => (listener = l) },
      onStartup: { addListener: () => undefined },
    };
    const ext = startExtension(
      chrome.api,
      runtime as never,
      { name: "Chrome", version: "158", extension: "0.2.0" },
      () => new WorkerSocket("ws://127.0.0.1:47610/extension") as never,
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(chrome.alarmCalls).toEqual([]);
    ext.stop();
  });

  it("reaps an already-expired stored tab when the worker starts", async () => {
    const chrome = new FakeChrome();
    const tab = chrome.ownerTab("https://old.example/");
    const tabId = tab.id!;
    const groupId = await chrome.api.tabs.group({ tabIds: tabId, createProperties: { windowId: 1 } });
    await chrome.api.tabGroups.update(groupId, { title: "Rei", color: "blue", collapsed: true });
    chrome.store.set(TABS_KEY, [
      {
        tabId,
        opened: true,
        lent: false,
        lastUsedAt: Date.now() - IDLE_TAB_MS - 1,
        groupId,
        placement: "group",
      },
    ]);
    let listener: ((m: unknown, s: unknown, reply: (a: unknown) => void) => boolean | undefined) | undefined;
    const runtime = {
      id: "abcdefghijklmnop",
      getManifest: () => ({ version: "0.2.0" }),
      onMessage: { addListener: (l: typeof listener) => (listener = l) },
      onStartup: { addListener: () => undefined },
    };
    const ext = startExtension(
      chrome.api,
      runtime as never,
      { name: "Chrome", version: "158", extension: "0.2.0" },
      () => new WorkerSocket("ws://127.0.0.1:47610/extension") as never,
    );
    const end = Date.now() + 2_000;
    while (chrome.tabsById.has(tabId) && Date.now() < end) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(chrome.tabsById.has(tabId)).toBe(false);
    expect(chrome.store.get(TABS_KEY)).toEqual([]);
    ext.stop();
  });
});
