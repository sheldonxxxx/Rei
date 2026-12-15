// The device's tabs as a TabSource over the `browser` channel (ADR 0033, spec §4.5 step 2).
import { describe, expect, it } from "vitest";
import { DeviceTabSource, OFFLINE_REASON } from "../src/browser/device-tab-source.ts";
import type { DeviceEvent, DeviceLinks } from "../src/devices/links.ts";

/** Just enough of DeviceLinks: calls are recorded and answered, events and link changes are pushed by the test. */
function fakeLinks() {
  const calls: { method: string; params: unknown; timeoutMs: number }[] = [];
  const events = new Set<(e: DeviceEvent) => void>();
  const changes = new Set<(id: string) => void>();
  let online = true;
  let adopt: unknown = { tabId: "lent-1", url: "http://docs.example/", title: "Doc" };
  const links = {
    call: async (_id: string, _channel: string, method: string, params: unknown, opts: { timeoutMs: number }) => {
      calls.push({ method, params, timeoutMs: opts.timeoutMs });
      if (method === "tab.open") return { tabId: `tab-${calls.length}`, url: "http://a.example/", title: "A" };
      if (method === "tab.send") return { ok: true };
      if (method === "tab.adopt") return adopt;
      return {};
    },
    onEvent: (_id: string, _channel: string, l: (e: DeviceEvent) => void) => {
      events.add(l);
      return () => events.delete(l);
    },
    onChange: (l: (id: string) => void) => {
      changes.add(l);
      return () => changes.delete(l);
    },
    online: () => online,
  } as unknown as DeviceLinks;
  return {
    links,
    calls,
    push: (event: unknown, extra: Omit<DeviceEvent, "event"> = {}) => {
      for (const l of events) l({ event, ...extra });
    },
    offline: () => {
      online = false;
      for (const l of changes) l("dev1");
    },
    listeners: () => events.size + changes.size,
    setAdopt: (v: unknown) => {
      adopt = v;
    },
  };
}

describe("DeviceTabSource", () => {
  it("opens, sends to and closes tabs through calls on the browser channel", async () => {
    const f = fakeLinks();
    const source = new DeviceTabSource(f.links, "dev1");
    const tab = await source.open("http://a.example/", { width: 1280, height: 900 });
    expect(tab).toEqual({ tabId: "tab-1", url: "http://a.example/", title: "A" });
    expect(await source.send(tab.tabId, "Runtime.evaluate", { expression: "1" }, "child")).toEqual({ ok: true });
    await source.resize(tab.tabId, { width: 800, height: 600 });
    await source.setTakeover(tab.tabId, true, { agent: "Helper", reason: "Sign in" });
    await source.setTakeover(tab.tabId, false);
    await source.close(tab.tabId);
    expect(f.calls.map((c) => [c.method, c.params])).toEqual([
      ["tab.open", { url: "http://a.example/", width: 1280, height: 900 }],
      ["tab.send", { tabId: "tab-1", method: "Runtime.evaluate", params: { expression: "1" }, sessionId: "child" }],
      ["tab.resize", { tabId: "tab-1", width: 800, height: 600 }],
      ["tab.takeover", { tabId: "tab-1", active: true, agent: "Helper", reason: "Sign in" }],
      ["tab.takeover", { tabId: "tab-1", active: false }],
      ["tab.close", { tabId: "tab-1" }],
    ]);
    expect(f.calls[1]!.timeoutMs).toBeGreaterThan(f.calls[0]!.timeoutMs);
    source.dispose();
    expect(f.listeners()).toBe(0);
  });

  it("marks background commands so the extension does not show RUN for idle polling", async () => {
    const f = fakeLinks();
    const source = new DeviceTabSource(f.links, "dev1");
    const tab = await source.open("http://a.example/", { width: 1, height: 1 });
    await source.send(tab.tabId, "Accessibility.getFullAXTree", { frameId: "f", depth: 1 }, undefined, {
      background: true,
    });
    await source.send(tab.tabId, "Runtime.evaluate", { expression: "1" });
    expect(f.calls.slice(-2).map((c) => c.params)).toEqual([
      { tabId: "tab-1", method: "Accessibility.getFullAXTree", params: { frameId: "f", depth: 1 }, background: true },
      { tabId: "tab-1", method: "Runtime.evaluate", params: { expression: "1" } },
    ]);
    source.dispose();
  });

  it("takes the tab the owner lent, whose events then pass", async () => {
    const f = fakeLinks();
    const source = new DeviceTabSource(f.links, "dev1");
    const seen: string[] = [];
    source.onEvent((tabId, method) => seen.push(`${tabId} ${method}`));
    f.push({ type: "tab.event", tabId: "lent-1", method: "Page.loadEventFired" });
    expect(await source.adoptLent()).toEqual({ tabId: "lent-1", url: "http://docs.example/", title: "Doc" });
    f.push({ type: "tab.event", tabId: "lent-1", method: "Page.frameNavigated" });
    expect(seen).toEqual(["lent-1 Page.frameNavigated"]);
    f.setAdopt({ tabId: "lent-2" });
    expect(await source.adoptLent()).toEqual({ tabId: "lent-2", url: "", title: "" });
    f.setAdopt({});
    await expect(source.adoptLent()).rejects.toThrow("did not give a lent tab");
  });

  it("passes on events of its own tabs only, adopts tabs they open, and reports downloads", async () => {
    const f = fakeLinks();
    const source = new DeviceTabSource(f.links, "dev1");
    const seen: string[] = [];
    source.onEvent((tabId, method, _p, sessionId) => seen.push(`event ${tabId} ${method} ${sessionId ?? "-"}`));
    source.onOpened((tab, opener) => seen.push(`opened ${tab.tabId} by ${opener}`));
    source.onClosed((tabId, reason) => seen.push(`closed ${tabId} ${reason}`));
    source.onDownload((d) =>
      seen.push(
        `download ${d.tabId} ${d.downloadId ?? "-"} ${d.name} ${d.size} ${d.file ? "file" : (d.fileError ?? "")}`,
      ),
    );
    source.onDownloadStart((s) => seen.push(`start ${s.tabId} ${s.downloadId ?? "-"} ${s.name} ${s.totalBytes}`));
    source.onTakeoverContinue((tabId) => seen.push(`takeover ${tabId}`));
    const { tabId } = await source.open("http://a.example/", { width: 1, height: 1 });

    f.push({ type: "tab.event", tabId: "someone-elses", method: "Page.loadEventFired" });
    f.push({ type: "tab.event", tabId, method: "Page.loadEventFired" });
    f.push({ type: "tab.event", tabId, method: "Runtime.consoleAPICalled", sessionId: "s1" });
    f.push({ type: "tab.opened", tabId: "popup", url: "http://b.example/", title: "", openerTabId: tabId });
    f.push({ type: "tab.opened", tabId: "stray", url: "", title: "", openerTabId: "someone-elses" });
    f.push({ type: "tab.event", tabId: "popup", method: "Page.frameNavigated" });
    f.push({ type: "download.started", tabId, downloadId: 7, name: "a.txt", totalBytes: 3 });
    f.push({ type: "download.started", tabId: "someone-elses", downloadId: 8, name: "z.txt", totalBytes: 1 });
    f.push(
      { type: "download", tabId, downloadId: 7, name: "a.txt", size: 3, path: "/d/a.txt", state: "complete" },
      { file: new Uint8Array([1, 2, 3]) },
    );
    f.push(
      { type: "download", tabId, downloadId: 8, name: "b.iso", size: 9e9, state: "complete" },
      { fileError: "too large" },
    );
    f.push({ type: "download", tabId: "someone-elses", name: "c.txt" });
    f.push({ type: "tab.takeoverContinue", tabId });
    f.push({ type: "tab.takeoverContinue", tabId: "someone-elses" });
    f.push({ type: "tab.closed", tabId: "popup", reason: "closed" });
    f.push("not an object");

    expect(seen).toEqual([
      `event ${tabId} Page.loadEventFired -`,
      `event ${tabId} Runtime.consoleAPICalled s1`,
      `opened popup by ${tabId}`,
      "event popup Page.frameNavigated -",
      `start ${tabId} 7 a.txt 3`,
      `download ${tabId} 7 a.txt 3 file`,
      `download ${tabId} 8 b.iso 9000000000 too large`,
      `takeover ${tabId}`,
      "closed popup closed",
    ]);

    source.ackDownload("7", true);
    await Promise.resolve();
    expect(f.calls.at(-1)).toMatchObject({ method: "download.ack", params: { downloadId: "7", saved: true } });
  });

  it("closes every tab when the device goes offline", async () => {
    const f = fakeLinks();
    const source = new DeviceTabSource(f.links, "dev1");
    const closed: string[] = [];
    source.onClosed((tabId, reason) => closed.push(`${tabId}: ${reason}`));
    await source.open("http://a.example/", { width: 1, height: 1 });
    await source.open("http://a.example/", { width: 1, height: 1 });
    f.offline();
    expect(closed).toEqual([`tab-1: ${OFFLINE_REASON}`, `tab-2: ${OFFLINE_REASON}`]);
    f.push({ type: "tab.closed", tabId: "tab-1" });
    expect(closed).toHaveLength(2);
  });
});
