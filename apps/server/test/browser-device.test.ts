// The owner's browser on a linked device (ADR 0033, spec §4.5), end to end: the browser tools in a chat, the routing
// driver, a CDP relay per connection, and a fake device on a real link whose tabs are a real Chromium's (03's fixture),
// reached through a proxy so that pages on any host load from this test. Opt in with REI_BROWSER_CDP, the DevTools
// endpoint of a Chromium that can reach this machine's loopback.
import { createHash } from "node:crypto";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { DEVICE_LINK_PATH, type DeviceOffers, encodeStreamFrame } from "@rei/protocol";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { totpCode } from "../src/auth/totp.ts";
import { deviceLinkUpgrade } from "../src/node/device-link.ts";
import { attachUpgrades } from "../src/node/upgrades.ts";
import { CONFIGLESS, updateBehavior } from "../src/pi/behavior-settings.ts";
import { ChromiumTabSource } from "./fixtures/chromium-tab-source.ts";
import { approve, pending, setProfile, tool, waitPending } from "./helpers/approvals.ts";
import { type BrowserServer, savedDownload, startBrowserServer } from "./helpers/browser.ts";
import { until } from "./helpers/client.ts";
import { PASSWORD } from "./helpers/server.ts";
import { chat, detail, say } from "./helpers/sessions.ts";
import { callTool, toolResults } from "./helpers/web.ts";

const ENDPOINT = process.env.REI_BROWSER_CDP;

const PAGES: Record<string, string> = {
  "/": `<!doctype html><title>Inbox</title><h1>Your inbox</h1><p>3 unread messages</p><button style="position:fixed;left:0;top:0;width:200px;height:100px" onclick="document.title='clicked'">Archive</button>`,
  "/other": `<!doctype html><title>Other</title><p>another page</p>`,
  "/form": `<!doctype html><title>Actions</title>
<input aria-label="Name" oninput="document.title='typed:'+this.value" style="position:fixed;left:10px;top:10px;width:200px;height:30px">
<button style="position:fixed;left:10px;top:60px;width:120px;height:36px" onclick="document.title='clicked'">Go</button>
<button style="position:fixed;left:200px;top:60px;width:120px;height:36px" onclick="alert('hi');document.title='after alert'">Alert</button>
<a href="/other" style="position:fixed;left:360px;top:60px">Next</a>`,
  "/upload": `<!doctype html><title>Upload</title>
<input type="file" aria-label="Attachment" onchange="const f=this.files[0];f.text().then((t)=>document.title=f.name+'|'+t)">
<button id="open" onclick="pick()">Open drawing</button>
<script>
  async function pick() {
    try {
      const [handle] = await window.showOpenFilePicker({ types: [{ accept: { 'application/json': ['.json'] } }] });
      const file = await handle.getFile();
      document.title = file.name + '|' + (await file.text()) + '|native handle';
    } catch (error) {
      document.title = error.name;
    }
  }
</script>`,
  "/embed": `<!doctype html><title>App</title><h1>App</h1><iframe src="http://widget.example/frame"></iframe><a href="http://other.example/other">Leave</a><script>window.addEventListener("message", (event) => { document.title = String(event.data); });</script>`,
  "/frame": `<!doctype html><title>Widget</title><button>Verify widget</button><input aria-label="Widget field" oninput="window.parent.postMessage('frame:' + this.value, '*')">`,
  "/downloads": `<!doctype html><title>Downloads</title>
<a id="attachment" href="/attachment-file">Download attachment</a>
<a id="blob" download="blob.txt">Download blob</a>
<a id="data" href="data:text/plain;base64,aGVsbG8gZGF0YQ==" download="data.txt">Download data</a>
<a id="remote" href="http://mail.example/download-file" download="remote.txt">Download remote</a>
<script>
  const url = URL.createObjectURL(new Blob(['blob bytes'], { type: 'text/plain' }));
  document.querySelector('#blob').href = url;
</script>`,
  "/download-picker": `<!doctype html><title>Picker</title>
<button id="save" onclick="saveFile()">Save note</button>
<script>
  async function saveFile() {
    try {
      const handle = await window.showSaveFilePicker({ suggestedName: 'picker-note.txt' });
      const writable = await handle.createWritable();
      await writable.write('saved via picker');
      await writable.close();
      document.title = 'saved';
    } catch (error) {
      document.title = error.name + ':' + error.message;
    }
  }
</script>`,
};

/** An HTTP proxy that answers every request itself: the device's browser loads http://<any host>/ from here. */
async function pageProxy(): Promise<{ address: string; server: HttpServer }> {
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (path === "/attachment-file") {
      res.writeHead(200, {
        "content-type": "text/plain",
        "content-disposition": 'attachment; filename="attachment.txt"',
      });
      res.end("attachment bytes");
      return;
    }
    if (path === "/download-file") {
      res.writeHead(200, {
        "content-type": "text/plain",
        "content-disposition": 'attachment; filename="remote.txt"',
      });
      res.end("remote bytes");
      return;
    }
    const body = PAGES[path];
    res.writeHead(body ? 200 : 404, { "content-type": "text/html; charset=utf-8" });
    res.end(body ?? "not found");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  return { address: `127.0.0.1:${(server.address() as AddressInfo).port}`, server };
}

const OFFERS: DeviceOffers = {
  browser: { name: "Chrome", version: "158", extension: "0.1.0" },
  workspace: null,
  mcp: [],
};

/** The device side of the link: answers the `browser` channel from a real Chromium, as Rei Link and the extension do. */
class FakeDevice {
  readonly ws: WebSocket;
  readonly source: ChromiumTabSource;
  readonly tabs: string[] = [];
  readonly calls: string[] = [];
  /** Every tab-level CDP command sent to the device browser channel. */
  readonly cdpTrace: { tabId: string; method: string; sessionId?: string }[] = [];
  readonly acks: Record<string, unknown>[] = [];
  readonly takeovers: { tabId: string; active: boolean; agent?: string; reason?: string }[] = [];
  /** Tabs the owner lent (the extension's "Lend this tab to Rei"), oldest first. */
  readonly lent: { tabId: string; url: string; title: string }[] = [];
  #next = 0;

  constructor(ws: WebSocket, source: ChromiumTabSource) {
    this.ws = ws;
    this.source = source;
    source.onEvent((tabId, method, params, sessionId) =>
      this.#send({ type: "event", channel: "browser", event: { type: "tab.event", tabId, method, params, sessionId } }),
    );
    source.onClosed((tabId, reason) =>
      this.#send({ type: "event", channel: "browser", event: { type: "tab.closed", tabId, reason } }),
    );
    source.onOpened((tab, openerTabId) =>
      this.#send({ type: "event", channel: "browser", event: { type: "tab.opened", ...tab, openerTabId } }),
    );
    ws.on("message", (data, binary) => {
      if (binary) return;
      const frame = JSON.parse(data.toString()) as {
        type: string;
        id?: string;
        channel?: string;
        method?: string;
        params?: Record<string, unknown>;
      };
      if (frame.type === "call" && frame.channel === "browser")
        void this.#call(frame.id!, frame.method!, frame.params!);
    });
  }

  async #call(id: string, method: string, p: Record<string, unknown>): Promise<void> {
    this.calls.push(method);
    try {
      let result: unknown = {};
      const size = { width: Number(p.width), height: Number(p.height) };
      if (method === "tab.open") {
        result = await this.source.open(String(p.url), size);
        this.tabs.push((result as { tabId: string }).tabId);
      } else if (method === "tab.adopt") {
        const tab = this.lent.pop();
        if (!tab) throw new Error("No tab is lent to Rei.");
        result = tab;
      } else if (method === "tab.close") await this.source.close(String(p.tabId));
      else if (method === "tab.resize") await this.source.resize(String(p.tabId), size);
      else if (method === "tab.send") {
        this.cdpTrace.push({
          tabId: String(p.tabId),
          method: String(p.method),
          ...(typeof p.sessionId === "string" ? { sessionId: p.sessionId } : {}),
        });
        result = await this.source.send(
          String(p.tabId),
          String(p.method),
          p.params as object | undefined,
          p.sessionId as string | undefined,
        );
      } else if (method === "tab.takeover") {
        this.takeovers.push({
          tabId: String(p.tabId),
          active: p.active === true,
          ...(typeof p.agent === "string" ? { agent: p.agent } : {}),
          ...(typeof p.reason === "string" ? { reason: p.reason } : {}),
        });
      } else if (method === "download.ack") this.acks.push(p);
      else throw new Error(`unknown method ${method}`);
      this.#send({ type: "result", id, result: result ?? {} });
    } catch (error) {
      this.#send({ type: "error", id, code: "failed", message: error instanceof Error ? error.message : "failed" });
    }
  }

  /** A file the owner's browser downloaded from `tabId`; `file` absent: only announced (larger than the limit). */
  download(tabId: string, name: string, file: Uint8Array | undefined, size = file?.length ?? 0): void {
    const downloadId = ++this.#next;
    const event = {
      type: "download",
      tabId,
      downloadId,
      name,
      size,
      state: "complete",
      mediaType: "text/plain",
      path: `/Users/me/Downloads/${name}`,
    };
    this.#send({
      type: "event",
      channel: "browser",
      event: { type: "download.started", tabId, downloadId, name, totalBytes: size },
    });
    if (!file) {
      this.#send({ type: "event", channel: "browser", event });
      return;
    }
    const stream = (this.#next++).toString(16).padStart(32, "0");
    const sha256 = createHash("sha256").update(file).digest("hex");
    this.#send({ type: "event", channel: "browser", event, transfer: { stream, size: file.length, sha256 } });
    this.ws.send(encodeStreamFrame(stream, file));
    this.ws.send(encodeStreamFrame(stream, new Uint8Array(0)));
  }

  /** An event from the device on the browser channel, as the extension would send it. */
  event(event: Record<string, unknown>): void {
    this.#send({ type: "event", channel: "browser", event });
  }

  #send(frame: unknown): void {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(frame));
  }
}

describe.skipIf(!ENDPOINT)("a device's browser in a chat (real Chromium)", () => {
  let server: (BrowserServer & { totpSecret: string }) | undefined;
  let http: ReturnType<typeof serve> | undefined;
  let closeSockets: (() => void) | undefined;
  let proxy: HttpServer | undefined;
  const devices: FakeDevice[] = [];

  afterEach(async () => {
    for (const d of devices.splice(0)) {
      d.ws.terminate();
      await d.source.dispose();
    }
    closeSockets?.();
    (http as { closeAllConnections?: () => void } | undefined)?.closeAllConnections?.();
    await new Promise<void>((r) => (http ? http.close(() => r()) : r()));
    await new Promise<void>((r) => (proxy ? proxy.close(() => r()) : r()));
    await server?.destroy();
    server = http = closeSockets = proxy = undefined;
  });

  /** A server with a fake container browser, and a Mac linked to it that lends its Chrome. */
  async function boot() {
    const s = (await startBrowserServer()) as BrowserServer & { totpSecret: string };
    server = s;
    http = serve({ fetch: s.host.plane.app.fetch, port: 0, hostname: "127.0.0.1" });
    await new Promise((r) => http!.once("listening", r));
    closeSockets = attachUpgrades(http as never, [
      deviceLinkUpgrade({ links: s.host.plane.deviceLinks, auth: s.host.plane.auth, log: s.host.log }),
    ]);
    const port = (http!.address() as AddressInfo).port;
    const pages = await pageProxy();
    proxy = pages.server;
    s.clock.advance(31_000);
    const login = await s.host.plane.app.request("/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json", "x-rei-client": "macos/3" },
      body: JSON.stringify({ password: PASSWORD, totpCode: await totpCode(s.totpSecret, s.clock.now()) }),
    });
    const { deviceId, token } = (await login.json()) as { deviceId: string; token: string };
    const ws = new WebSocket(`ws://127.0.0.1:${port}${DEVICE_LINK_PATH}`, {
      headers: { authorization: `Bearer ${token}` },
      maxPayload: 64 * 1024 * 1024,
    });
    await new Promise((r) => ws.once("open", r));
    const device = new FakeDevice(
      ws,
      new ChromiumTabSource(ENDPOINT!, { proxy: pages.address, rejectDownloadBehavior: true }),
    );
    devices.push(device);
    const welcomed = new Promise((r) => ws.once("message", r));
    ws.send(JSON.stringify({ type: "hello", protocol: 1, client: { kind: "macos", version: "1.0" }, offers: OFFERS }));
    await welcomed;
    await until(() => s.host.plane.deviceLinks.online(deviceId), 5_000, "the device online");
    const label = s.host.plane.deviceLinks.list()[0]!.label;
    return { s, device, deviceId, label, secureOrigin: "http://localhost" };
  }

  const taintOf = (s: BrowserServer, id: string): string[] =>
    JSON.parse(s.host.plane.store.sessions.getSessionRow(id)!.taint);

  it("opens on the device after one approval per chat, keeps chats apart, and marks reads as private", async () => {
    const { s, device, deviceId, label } = await boot();
    const a = await chat(s);
    const b = await chat(s);
    const open = tool("browser_open", { url: "http://mail.example/", on: label });

    // Standard: the first open on the device asks, naming the device and its browser.
    await say(s, a, open);
    const [card] = await waitPending(s, a);
    expect(card).toMatchObject({ connector: "browser", operation: "device", destination: deviceId });
    expect(card!.lengths).toEqual(["once", "session"]);
    expect(card!.summary).toBe(`Open http://mail.example/ in Chrome on ${label}`);
    await approve(s, a, { length: "session" });
    expect(toolResults(s, a).at(-1)!.text).toContain("3 unread messages");
    expect(device.calls).toContain("tab.open");
    expect(s.host.plane.browser!.service.deviceOf(a)).toBe(deviceId);
    expect((await detail(s, a)).session.browser).toMatchObject({ url: "http://mail.example/", device: label });

    // The page text came back, and the chat now holds private data.
    const look = await callTool(s, a, "browser_snapshot", { view: "text" });
    expect(look.last!.isError).toBe(false);
    expect(look.last!.text).toContain("3 unread messages");
    expect(taintOf(s, a)).toContain("private");

    // "For this chat": the next open on the device does not ask.
    const again = await callTool(s, a, "browser_open", { url: "http://mail.example/other", on: deviceId });
    expect(again.last!.text).toContain("another page");
    expect(await pending(s)).toEqual([]);

    // Another chat without `on` uses Rei's own browser; the device's window stays with its chat.
    await callTool(s, b, "browser_open", { url: "https://shop.example/" });
    expect(s.fake.hasWindow(b)).toBe(true);
    expect(s.fake.hasWindow(a)).toBe(false);
    expect(s.host.plane.browser!.service.deviceOf(b)).toBeUndefined();
    expect(device.tabs).toHaveLength(1);

    // Switching chat A to Rei's own browser closes its device window.
    await callTool(s, a, "browser_open", { url: "https://shop.example/" });
    expect(s.fake.hasWindow(a)).toBe(true);
    await until(() => device.calls.includes("tab.close"), 5_000, "the device tab closed");
  });

  it("uploads a Library file into a device's page after its own approval outside YOLO", async () => {
    const { s, label } = await boot();
    const id = await chat(s);
    await say(s, id, tool("browser_open", { url: "http://files.example/upload", on: label }));
    await approve(s, id, { length: "session" });
    const form = new FormData();
    form.append("file", new File(["hello"], "report.txt", { type: "text/plain" }));
    const res = await s.client.fetcher("/api/files", {
      method: "POST",
      body: form,
      headers: { cookie: `rei_session=${s.client.cookie}`, "x-rei": "1" },
    });
    const file = ((await res.json()) as { file: { id: string; current: { versionId: string } } }).file;
    const look = await callTool(s, id, "browser_snapshot", { view: "interactive" });
    const ref = /\[ref=(p\w+)\]/.exec(look.last!.text)![1]!;
    await say(
      s,
      id,
      tool("browser_upload", { ref, source: { type: "library", fileId: file.id, versionId: file.current.versionId } }),
    );
    const [card] = await waitPending(s, id);
    expect(card).toMatchObject({ actionClass: "send", lengths: ["once"] });
    await approve(s, id, { length: "once" });
    const driver = s.host.plane.browser!.service.driver;
    await until(async () => (await driver.pageInfo(id)).title === "report.txt|hello", 10_000, "the uploaded file");
  });

  const createLibraryFile = async (s: BrowserServer, name: string, contents: string, mediaType = "text/plain") => {
    const form = new FormData();
    form.append("file", new File([contents], name, { type: mediaType }));
    const res = await s.client.fetcher("/api/files", {
      method: "POST",
      body: form,
      headers: { cookie: `rei_session=${s.client.cookie}`, "x-rei": "1" },
    });
    return ((await res.json()) as { file: { id: string; current: { versionId: string } } }).file;
  };

  it("uploads a Library file through showOpenFilePicker on a secure device page", async () => {
    const { s, label, secureOrigin } = await boot();
    const id = await chat(s);
    await setProfile(s, id, "yolo");
    const file = await createLibraryFile(s, "drawing.json", "{}", "application/json");
    await callTool(s, id, "browser_open", { url: `${secureOrigin}/upload`, on: label });
    const snap = (await callTool(s, id, "browser_snapshot", { view: "interactive" })).last!.text;
    const line = snap.split("\n").find((text) => text.includes('"Open drawing"'));
    const ref = /\[ref=(p\w+)\]/.exec(line ?? "")![1]!;
    const uploaded = await callTool(s, id, "browser_upload", {
      ref,
      source: { type: "library", fileId: file.id, versionId: file.current.versionId },
    });
    expect(uploaded.last!.isError).toBe(false);
    const driver = s.host.plane.browser!.service.driver;
    await until(
      async () => (await driver.pageInfo(id)).title === "drawing.json|{}|native handle",
      10_000,
      "native handle upload",
    );
  });

  it("rejects refs from earlier documents across navigations, including refs inside cross-origin iframes", async () => {
    const { s, label } = await boot();
    const id = await chat(s);
    await setProfile(s, id, "yolo");
    await callTool(s, id, "browser_open", { url: "http://mail.example/form", on: label });
    const snap = (await callTool(s, id, "browser_snapshot", { view: "interactive" })).last!.text;
    const goRef = /\[ref=(p\w+)\]/.exec(snap.split("\n").find((line) => line.includes('button "Go"')) ?? "")![1]!;
    await callTool(s, id, "browser_open", { url: "http://mail.example/other", on: label });
    const clicked = await callTool(s, id, "browser_click", { ref: goRef, element: "Go" });
    expect(clicked.last!.isError).toBe(true);
    expect(clicked.last!.text).toContain("earlier page");

    await callTool(s, id, "browser_open", { url: "http://app.example/embed", on: label });
    await until(
      async () =>
        (await callTool(s, id, "browser_snapshot", { view: "interactive" })).last?.text.includes("Verify widget") ||
        false,
      10_000,
      "cross-origin iframe content",
    );
    const embed = (await callTool(s, id, "browser_snapshot", { view: "interactive" })).last!.text;
    const frameLine = embed.split("\n").find((line) => line.includes('button "Verify widget"'));
    const frameRef = /\[ref=(p\d+f\d+e\d+)\]/.exec(frameLine ?? "")?.[1];
    expect(frameRef).toBeDefined();
    const fieldRef = /\[ref=(p\w+)\]/.exec(
      embed.split("\n").find((line) => line.includes('textbox "Widget field"')) ?? "",
    )?.[1];
    expect(fieldRef).toBeDefined();
    const typedInFrame = await callTool(s, id, "browser_type", { ref: fieldRef!, text: "Ada" });
    expect(typedInFrame.last, typedInFrame.last?.text).toMatchObject({ isError: false });
    await until(
      async () => (await s.host.plane.browser!.service.driver.pageInfo(id)).title === "frame:Ada",
      5_000,
      "typing inside cross-origin iframe",
    );
    await callTool(s, id, "browser_open", { url: "http://mail.example/other", on: label });
    const oldFrame = await callTool(s, id, "browser_click", { ref: frameRef!, element: "Verify widget" });
    expect(oldFrame.last!.isError).toBe(true);
    expect(oldFrame.last!.text).toContain("earlier page");
  });

  it("emits zero Runtime.enable commands on the device browser channel across open, snapshot, click, type, upload, download and takeover flows", async () => {
    const { s, device, label, secureOrigin } = await boot();
    const id = await chat(s);
    await setProfile(s, id, "yolo");
    const file = await createLibraryFile(s, "report.txt", "hello");
    const refOf = (text: string, needle: string) =>
      /\[ref=(p\w+)\]/.exec(text.split("\n").find((line) => line.includes(needle)) ?? "")![1]!;

    // Open, snapshot, type, click.
    await callTool(s, id, "browser_open", { url: "http://mail.example/form", on: label });
    let snap = (await callTool(s, id, "browser_snapshot", { view: "interactive" })).last!.text;
    const typed = await callTool(s, id, "browser_type", {
      ref: refOf(snap, 'textbox "Name"'),
      text: "Ada",
    });
    expect(typed.last, typed.last?.text).toMatchObject({ isError: false });
    await until(
      async () => (await s.host.plane.browser!.service.driver.pageInfo(id)).title === "typed:Ada",
      5_000,
      "typed",
    );
    await callTool(s, id, "browser_click", { ref: refOf(snap, 'button "Go"'), element: "Go" });
    await until(
      async () => (await s.host.plane.browser!.service.driver.pageInfo(id)).title === "clicked",
      5_000,
      "clicked",
    );

    // Upload through a file input and through showOpenFilePicker.
    await callTool(s, id, "browser_open", { url: `${secureOrigin}/upload`, on: label });
    snap = (await callTool(s, id, "browser_snapshot", { view: "interactive" })).last!.text;
    const source = { type: "library", fileId: file.id, versionId: file.current.versionId };
    expect(
      (await callTool(s, id, "browser_upload", { ref: refOf(snap, 'button "Attachment"'), source })).last!.isError,
    ).toBe(false);
    await until(
      async () => (await s.host.plane.browser!.service.driver.pageInfo(id)).title === "report.txt|hello",
      10_000,
      "input upload",
    );
    expect(
      (await callTool(s, id, "browser_upload", { ref: refOf(snap, 'button "Open drawing"'), source })).last!.isError,
    ).toBe(false);
    await until(
      async () => (await s.host.plane.browser!.service.driver.pageInfo(id)).title === "report.txt|hello|native handle",
      10_000,
      "picker upload",
    );

    // Download an attachment and a save-picker file to Library.
    await callTool(s, id, "browser_open", { url: "http://mail.example/downloads", on: label });
    snap = (await callTool(s, id, "browser_snapshot", { view: "interactive" })).last!.text;
    const attachment = await callTool(s, id, "browser_download", {
      ref: refOf(snap, '"Download attachment"'),
      element: "Download attachment",
    });
    expect(attachment.last).toMatchObject({ isError: false });
    await callTool(s, id, "browser_open", { url: `${secureOrigin}/download-picker`, on: label });
    snap = (await callTool(s, id, "browser_snapshot", { view: "interactive" })).last!.text;
    const picker = await callTool(s, id, "browser_download", {
      ref: refOf(snap, '"Save note"'),
      element: "Save note",
    });
    expect(picker.last).toMatchObject({ isError: false });

    // Takeover: live frames, pointer input, a paused dialog and a reload.
    const driver = s.host.plane.browser!.service.driver;
    await callTool(s, id, "browser_open", { url: "http://mail.example/form", on: label });
    const frames: Uint8Array[] = [];
    const stop = await driver.startScreencast(id, (jpeg) => frames.push(jpeg));
    await until(() => frames.length > 0, 10_000, "a live frame");
    await stop();
    for (const action of ["down", "up"] as const) {
      await driver.input(id, { type: "mouse", action, x: 70, y: 78, button: "left", clickCount: 1 });
    }
    await until(async () => (await driver.pageInfo(id)).title === "clicked", 5_000, "takeover click");
    driver.setDialogMode(id, "ask");
    for (const action of ["down", "up"] as const) {
      await driver.input(id, { type: "mouse", action, x: 260, y: 78, button: "left", clickCount: 1 });
    }
    await driver.handleDialog(id, true);
    await until(async () => (await driver.pageInfo(id)).title === "after alert", 5_000, "dialog answered");
    driver.setDialogMode(id, "auto");
    await driver.navigate(id, "reload");

    expect(device.cdpTrace.filter((call) => call.method === "Runtime.enable")).toEqual([]);
    expect(device.cdpTrace.some((call) => call.method === "Accessibility.getFullAXTree")).toBe(true);
    expect(device.cdpTrace.some((call) => call.method === "Page.createIsolatedWorld")).toBe(true);
    expect(device.cdpTrace.some((call) => call.method === "Page.getFrameTree")).toBe(true);
    expect(device.cdpTrace.some((call) => call.method.toLowerCase().includes("setdownloadbehavior"))).toBe(false);
  });

  it("takes the tab the owner lent, on its page, and says when none is lent", async () => {
    const { s, device, label } = await boot();
    const id = await chat(s);
    await setProfile(s, id, "yolo");
    const none = await callTool(s, id, "browser_open", { on: label });
    expect(none.last!.isError).toBe(true);
    expect(none.last!.text).toContain("No tab is lent to Rei");
    const noUrl = await callTool(s, id, "browser_open", {});
    expect(noUrl.last!.isError).toBe(true);
    expect(noUrl.last!.text).toContain("Give a url");

    // The owner's own tab, already on a page, then lent.
    const owner = await device.source.open("http://mail.example/", { width: 1000, height: 700 });
    await until(
      async () =>
        (
          (await device.source.send(owner.tabId, "Runtime.evaluate", {
            expression: "document.title",
            returnByValue: true,
          })) as {
            result: { value: string };
          }
        ).result.value === "Inbox",
      5_000,
      "the owner's page",
    );
    device.lent.push({ tabId: owner.tabId, url: "http://mail.example/", title: "Inbox" });
    const taken = await callTool(s, id, "browser_open", { on: label });
    expect(taken.last!.isError).toBe(false);
    expect(taken.last!.text).toContain("Inbox");
    // No navigation: the page the owner had stays.
    expect(device.calls).toContain("tab.adopt");
    expect(device.calls).not.toContain("tab.open");
    expect(s.host.plane.browser!.service.deviceOf(id)).toBeDefined();
    // Its site is the window's: a link on it may be followed.
    const look = await callTool(s, id, "browser_snapshot", { view: "text" });
    expect(look.last!.text).toContain("mail.example");

    // The owner takes it back: the agent is told why the page is gone, and the tab stays open.
    device.event({ type: "tab.closed", tabId: owner.tabId, reason: "The owner took the tab back." });
    await until(() => s.host.plane.browser!.service.deviceOf(id) === undefined, 5_000, "the window to close");
    const gone = await callTool(s, id, "browser_snapshot", { view: "text" });
    expect(gone.last!.isError).toBe(true);
    expect(gone.last!.text).toContain("The owner took the tab back.");
  });

  it("never asks in YOLO (including trigger runs), and lists the online devices for an unknown name", async () => {
    const { s, label } = await boot();
    const yolo = await chat(s);
    await setProfile(s, yolo, "yolo");
    const result = await callTool(s, yolo, "browser_open", { url: "http://mail.example/", on: label });
    expect(result.last!.isError).toBe(false);
    expect(await pending(s)).toEqual([]);

    const unknown = await callTool(s, yolo, "browser_open", { url: "http://mail.example/", on: "Laptop" });
    expect(unknown.last!.isError).toBe(true);
    expect(unknown.last!.text).toContain(`Chrome on ${JSON.stringify(label)}`);

    const run = await chat(s);
    await setProfile(s, run, "yolo");
    s.host.plane.store.db.run("UPDATE sessions SET origin = 'trigger' WHERE id = ?", run);
    const triggerResult = await callTool(s, run, "browser_open", { url: "http://mail.example/", on: label });
    expect(triggerResult.last!.isError).toBe(false);
    expect(await pending(s)).toEqual([]);
    expect(s.host.plane.browser!.service.deviceOf(run)).toBeDefined();
  });

  it("saves a download as a Library file and tells the agent; a larger one stays on the device", async () => {
    const { s, device, label } = await boot();
    const id = await chat(s);
    await setProfile(s, id, "yolo");
    await callTool(s, id, "browser_open", { url: "http://mail.example/", on: label });
    const tabId = device.tabs[0]!;

    device.download(tabId, "report.txt", new TextEncoder().encode("the report"));
    await until(
      () =>
        s.host.plane.store.db.get("SELECT id FROM attachments WHERE session_id = ? AND name = 'report.txt'", id) !==
        undefined,
      5_000,
      "the download saved",
    );
    const next = await callTool(s, id, "browser_snapshot", { view: "text" });
    expect(next.last!.text).toMatch(/Downloaded "report\.txt" \(Library file \S+\), also saved on .+ at \/Users\/me/);

    updateBehavior(s.host.plane.store, CONFIGLESS, { devices: { downloadLimitMiB: 1 } });
    const service = s.host.plane.browser!.service;
    const notes: string[] = [];
    const note = service.note.bind(service);
    service.note = (sessionId, text) => {
      notes.push(text);
      note(sessionId, text);
    };
    device.download(tabId, "big.iso", undefined, 2 * 1024 * 1024);
    await until(() => notes.length > 0, 5_000, "the kept-on-device note");
    const after = await callTool(s, id, "browser_snapshot", { view: "text" });
    expect(after.last!.text).toContain('Downloaded "big.iso" on');
    expect(after.last!.text).toContain("kept on");
    expect(after.last!.text).toContain("larger than 1 MiB");
  });

  it("delivers attachment, blob, data and save-picker downloads directly to Library when the debugger rejects download behavior", async () => {
    const { s, device, label, secureOrigin } = await boot();
    const id = await chat(s);
    await setProfile(s, id, "yolo");
    await callTool(s, id, "browser_open", { url: "http://mail.example/downloads", on: label });
    const linkRef = async (name: string) => {
      const snap = (await callTool(s, id, "browser_snapshot", { view: "interactive" })).last!.text;
      const line = snap.split("\n").find((text) => text.includes(`"${name}"`));
      return /\[ref=(p\w+)\]/.exec(line ?? "")![1]!;
    };
    for (const [labelName, fileName, bytes] of [
      ["Download attachment", "attachment.txt", "attachment bytes"],
      ["Download blob", "blob.txt", "blob bytes"],
      ["Download data", "data.txt", "hello data"],
      ["Download remote", "remote.txt", "remote bytes"],
    ] as const) {
      const result = await callTool(s, id, "browser_download", {
        ref: await linkRef(labelName),
        element: labelName,
      });
      expect(result.last, labelName).toMatchObject({ isError: false });
      expect(savedDownload(result.last!.text)).toMatchObject({ name: fileName, size: bytes.length });
    }

    // showSaveFilePicker exists only in a secure context; localhost is one even through the test proxy.
    await callTool(s, id, "browser_open", { url: `${secureOrigin}/download-picker`, on: label });
    const picker = await callTool(s, id, "browser_download", {
      ref: await linkRef("Save note"),
      element: "Save note",
    });
    expect(picker.last!.isError).toBe(false);
    expect(savedDownload(picker.last!.text)).toMatchObject({
      name: "picker-note.txt",
      size: "saved via picker".length,
    });
    const names = s.host.plane.store.db
      .all<{ name: string }>("SELECT name FROM attachments WHERE session_id = ? ORDER BY name", id)
      .map((row) => row.name);
    expect(names).toEqual(["attachment.txt", "blob.txt", "data.txt", "picker-note.txt", "remote.txt"]);
    expect(device.cdpTrace.some((call) => call.method.toLowerCase().includes("setdownloadbehavior"))).toBe(false);
    expect(device.cdpTrace.filter((call) => call.method === "Runtime.enable")).toEqual([]);
  });

  it("leaves the offline reason when the link drops, and live frames and input work on a device window", async () => {
    const { s, device, label } = await boot();
    const id = await chat(s);
    await setProfile(s, id, "yolo");
    await callTool(s, id, "browser_open", { url: "http://mail.example/", on: label });

    // Takeover's path: a screencast and input on the device window.
    const driver = s.host.plane.browser!.service.driver;
    const frames: Uint8Array[] = [];
    const stop = await driver.startScreencast(id, (jpeg) => frames.push(jpeg));
    await until(() => frames.length > 0, 10_000, "a live frame");
    await stop();
    // A click through the takeover's input path lands on the page in the owner's browser.
    const snapshot = (await driver.snapshot(id)).raw;
    expect(snapshot).toContain("Archive");
    const at = { x: 100, y: 50 };
    for (const action of ["down", "up"] as const)
      await driver.input(id, { type: "mouse", action, ...at, button: "left", clickCount: 1 });
    await until(async () => (await driver.pageInfo(id)).title === "clicked", 5_000, "the click");

    device.ws.close();
    await until(() => !s.host.plane.browser!.service.hasWindow(id), 5_000, "the window lost");
    const after = await callTool(s, id, "browser_snapshot", {});
    expect(after.last!.isError).toBe(true);
    expect(after.last!.text).toContain("The device went offline");
  });

  it("lets cross-origin embedded iframes load on a private page while still blocking top-level navigation to another site", async () => {
    const { s, label } = await boot();
    const id = await chat(s);
    await setProfile(s, id, "yolo");
    await callTool(s, id, "browser_open", { url: "http://app.example/embed", on: label });
    await until(
      async () => (await callTool(s, id, "browser_snapshot", {})).last?.text.includes("Verify widget") || false,
      10_000,
      "cross-origin iframe content",
    );
    const snap = await callTool(s, id, "browser_snapshot", {});
    expect(snap.last!.isError).toBe(false);
    expect(snap.last!.text).toContain("Verify widget");
    expect(snap.last!.text).not.toContain("Navigation to widget.example was blocked");

    // Clicking a link to an unapproved site stays blocked at top-level navigation.
    const leaveRef = /link "Leave"[^\n]*\[ref=(p\w+)\]/.exec(snap.last!.text)?.[1];
    expect(leaveRef).toBeDefined();
    const clicked = await callTool(s, id, "browser_click", { ref: leaveRef!, element: "Leave" });
    expect(clicked.last!.text).toContain("Navigation to other.example was blocked");
    expect((await s.host.plane.browser!.service.driver.pageInfo(id)).url).not.toContain("other.example");
  });

  it("notifies the device extension of takeover start/end and completes takeover on Continue", async () => {
    const { s, device, label } = await boot();
    const id = await chat(s);
    await setProfile(s, id, "yolo");
    await callTool(s, id, "browser_open", { url: "http://mail.example/", on: label });
    const asked = await callTool(s, id, "browser_takeover", { reason: "Sign in" });
    expect(asked.last!.isError).toBe(false);
    const pending = (await s.client.get(`/api/sessions/${id}/browser`)).body.takeover;
    expect(pending.status).toBe("pending");
    await until(() => device.takeovers.some((entry) => entry.active) || undefined, 5_000, "tab.takeover start");
    expect(device.takeovers.find((entry) => entry.active)).toMatchObject({
      active: true,
      reason: "Sign in",
      agent: expect.any(String),
    });
    device.event({ type: "tab.takeoverContinue", tabId: device.tabs[0]! });
    await until(
      async () => ((await s.client.get(`/api/sessions/${id}/browser`)).body.takeover === null ? true : undefined),
      5_000,
      "takeover completion",
    );
    const row = s.host.plane.store.db.get<{ status: string }>("SELECT status FROM takeovers WHERE id = ?", pending.id)!;
    expect(row.status).toBe("done");
    await until(() => device.takeovers.some((entry) => !entry.active) || undefined, 5_000, "tab.takeover end");
  });
});
