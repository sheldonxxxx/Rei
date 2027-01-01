import type { ToolRegistration } from "@earendil-works/pi-durable";
import { describe, expect, it, vi } from "vitest";
import type { BrowserDriver, BrowserGeolocation, DriverEvent } from "../src/browser/driver.ts";
import { BrowserService } from "../src/browser/service.ts";
import { BROWSER_NOTE, createBrowserExtension, isSameSiteGeolocationRedirect } from "../src/browser/tools.ts";
import { initializeDatabase } from "../src/db/schema.ts";
import { createLocationExtension } from "../src/location/tools.ts";
import { openSqliteDb } from "../src/node/sqlite-db.ts";
import { ToolCatalog } from "../src/pi/policy-ext.ts";
import { BROWSER_SKILL_NAME, browserSkill } from "../src/skills/builtins.ts";
import { ApprovalStore } from "../src/store/approvals.ts";
import { EventLog } from "../src/store/events.ts";
import { AppStore } from "../src/store/store.ts";
import { TakeoverStore } from "../src/store/takeovers.ts";
import { nullLogger } from "../src/util/log.ts";
import { TestClock } from "./helpers/server.ts";

function fakeDriver(gotoImpl?: (key: string, url: string) => Promise<{ url: string; title: string }>) {
  let listener: ((event: DriverEvent) => void) | undefined;
  const calls: { key: string; location: BrowserGeolocation | null; origin?: string }[] = [];
  const gotoUrls: string[] = [];
  const driver: BrowserDriver = {
    onEvent(l) {
      listener = l;
      return () => {
        listener = undefined;
      };
    },
    openWindow: vi.fn(async () => ({ url: "about:blank", title: "" })),
    closeWindow: vi.fn(async () => undefined),
    hasWindow: vi.fn(() => true),
    pageInfo: vi.fn(async () => ({ url: gotoUrls.at(-1) ?? "https://a.example/", title: "A" })),
    viewport: vi.fn(async () => ({ width: 1280, height: 800 })),
    goto: vi.fn(async (k, url) => {
      gotoUrls.push(url);
      return gotoImpl ? gotoImpl(k, url) : { url, title: "" };
    }),
    snapshot: vi.fn(async () => ({ raw: "", generation: 1, prefixes: new Map() })),
    wait: vi.fn(async () => true),
    describe: vi.fn(async () => null),
    uploadTarget: vi.fn(async () => ({ windowId: "w", pageUrl: "", frameUrl: "", kind: "input" as const })),
    upload: vi.fn(async () => undefined),
    click: vi.fn(async () => undefined),
    type: vi.fn(async () => undefined),
    select: vi.fn(async () => undefined),
    scroll: vi.fn(async () => undefined),
    hover: vi.fn(async () => undefined),
    check: vi.fn(async () => true),
    press: vi.fn(async () => undefined),
    back: vi.fn(async () => false),
    screenshot: vi.fn(async () => ({ data: "", mimeType: "image/jpeg" as const })),
    setDialogMode: vi.fn(),
    armDownload: vi.fn(),
    captureDownload: vi.fn(async (_k, url) => ({
      name: "f",
      mediaType: "text/plain",
      bytes: new Uint8Array(),
      url,
    })),
    setNavigationGuard: vi.fn(),
    setGeolocation: vi.fn(async (key, location, origin) => {
      calls.push({ key, location, ...(origin ? { origin } : {}) });
    }),
    startScreencast: vi.fn(async () => async () => undefined),
    input: vi.fn(async () => undefined),
    navigate: vi.fn(async () => undefined),
    setSelectValues: vi.fn(async () => undefined),
    handleDialog: vi.fn(async () => undefined),
    elementAt: vi.fn(async () => null),
    focusedField: vi.fn(async () => null),
    startInspection: vi.fn(async () => async () => undefined),
    release: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
  };
  return { driver, calls, gotoUrls, emit: (e: DriverEvent) => listener?.(e) };
}

function makeHarness(gotoImpl?: (key: string, url: string) => Promise<{ url: string; title: string }>) {
  const db = openSqliteDb(":memory:");
  initializeDatabase(db);
  const clock = new TestClock();
  const store = new AppStore(db, clock, new EventLog(clock));
  const { session } = store.seedDefaultAgent();
  const row = store.sessions.getSessionRow(session.id)!;
  const conversationId = row.pi_conversation_id ?? "c1";
  if (!row.pi_conversation_id) {
    store.db.run("UPDATE sessions SET pi_conversation_id = ? WHERE id = ?", conversationId, session.id);
  }
  const approvals = new ApprovalStore(store);
  const takeovers = new TakeoverStore(store);
  const fake = fakeDriver(gotoImpl);
  const service = new BrowserService({
    driver: fake.driver,
    store,
    approvals,
    takeovers,
    clock,
    log: nullLogger,
  });
  const ext = createBrowserExtension({
    treeId: row.tree_id,
    store,
    catalog: new ToolCatalog(),
    log: nullLogger,
    browser: service,
    takeovers: { openFor: () => undefined, park: () => undefined } as never,
  });
  return { store, session: row, conversationId, service, fake, ext };
}

describe("browser per-page geolocation override", () => {
  it("tracks origin per window and clears automatically on cross-origin navigation", async () => {
    const { service, fake } = makeHarness();

    await service.acquire("s1");
    await service.setGeolocation("s1", { latitude: 35.65, longitude: 139.7, accuracyMeters: 20 }, "https://a.example");
    expect(service.geolocationOrigin("s1")).toBe("https://a.example");
    expect(fake.calls.at(-1)).toEqual({
      key: "s1",
      location: { latitude: 35.65, longitude: 139.7, accuracyMeters: 20 },
      origin: "https://a.example",
    });

    // Same-origin navigation preserves override
    fake.emit({ type: "page", key: "s1", url: "https://a.example/search", title: "Search" });
    expect(service.geolocationOrigin("s1")).toBe("https://a.example");
    expect(fake.calls).toHaveLength(1);

    // Cross-origin navigation clears override automatically
    fake.emit({ type: "page", key: "s1", url: "https://b.example/", title: "Other" });
    expect(service.geolocationOrigin("s1")).toBeNull();
    expect(fake.calls.at(-1)).toEqual({ key: "s1", location: null });
  });

  it("keeps a location while the page before the one being opened changes its title, and drops it when it moves on", async () => {
    const { service, fake } = makeHarness();
    await service.acquire("s1");
    fake.emit({ type: "page", key: "s1", url: "https://mail.example/", title: "Inbox" });
    await service.setGeolocation("s1", { latitude: 35.65, longitude: 139.7 }, "https://maps.example");
    fake.emit({ type: "page", key: "s1", url: "https://mail.example/", title: "Inbox (1)" });
    fake.emit({ type: "page", key: "s1", url: "https://mail.example/thread", title: "Inbox (1)" });
    expect(service.geolocationOrigin("s1")).toBe("https://maps.example");
    fake.emit({ type: "page", key: "s1", url: "https://maps.example/", title: "Maps" });
    expect(service.geolocationOrigin("s1")).toBe("https://maps.example");
    fake.emit({ type: "page", key: "s1", url: "about:blank", title: "" });
    expect(service.geolocationOrigin("s1")).toBeNull();
    expect(fake.calls.at(-1)).toEqual({ key: "s1", location: null });
  });

  it("drops a location as soon as a read of the page finds another site", async () => {
    const { service, fake } = makeHarness();
    await service.acquire("s1");
    fake.emit({ type: "page", key: "s1", url: "https://maps.example/", title: "Maps" });
    await service.setGeolocation("s1", { latitude: 35.65, longitude: 139.7 }, "https://maps.example");
    await service.syncPage("s1"); // the fake's page is https://a.example/
    expect(service.geolocationOrigin("s1")).toBeNull();
    expect(fake.calls.at(-1)).toEqual({ key: "s1", location: null });
  });

  it("takes the location back when the site could not be opened", async () => {
    const { session, conversationId, service, fake, ext } = makeHarness(async () => {
      throw new Error("Could not load https://maps.example/");
    });
    const open = (ext.tools as ToolRegistration[]).find((t) => t.name === "browser_open")!;
    const result = await open.execute(
      { url: "https://maps.example/", geolocation: { latitude: 25.08, longitude: 121.24 } },
      { conversationId, memo: async () => ({}) } as never,
      { abortSignal: new AbortController().signal } as never,
    );
    expect(result.isError).toBe(true);
    expect(service.geolocationOrigin(session.id)).toBeNull();
    expect(fake.calls.at(-1)).toEqual({ key: session.id, location: null });
  });

  it("classifies same-site geolocation redirects conservatively", () => {
    const check = (from: string, to: string) => isSameSiteGeolocationRedirect(new URL(from), new URL(to));
    expect(check("https://maps.example.com/", "https://www.example.com/maps")).toBe(true);
    expect(check("https://example.com/maps", "https://www.example.com/maps")).toBe(true);
    expect(check("http://example.com/", "https://www.example.com/")).toBe(true);
    expect(check("https://example.com/", "http://www.example.com/")).toBe(false);
    expect(check("https://maps.example.co.jp/", "https://www.example.co.jp/maps")).toBe(true);
    expect(check("https://a.co.uk/", "https://b.co.uk/")).toBe(false);
    expect(check("https://maps.example.com/", "https://other.example/")).toBe(false);
    expect(check("https://www.example.com/a", "https://www.example.com/b")).toBe(false);
    expect(check("http://127.0.0.1/", "https://127.0.0.1/")).toBe(true);
    expect(check("https://127.0.0.1/", "https://127.0.0.2/")).toBe(false);
  });

  it("re-applies geolocation and reloads once on same-site redirect during browser_open", async () => {
    const { session, conversationId, service, fake, ext } = makeHarness(async (_k, url) => {
      if (url === "https://maps.example.com/") return { url: "https://www.example.com/maps", title: "Maps" };
      return { url, title: "Maps" };
    });
    const open = (ext.tools as ToolRegistration[]).find((t) => t.name === "browser_open")!;
    const result = await open.execute(
      { url: "https://maps.example.com/", geolocation: { latitude: 25.08, longitude: 121.24, accuracy_m: 100 } },
      { conversationId, memo: async () => ({}) } as never,
      { abortSignal: new AbortController().signal } as never,
    );

    expect(result.isError).not.toBe(true);
    expect(service.geolocationOrigin(session.id)).toBe("https://www.example.com");
    expect(fake.calls).toEqual([
      {
        key: session.id,
        location: { latitude: 25.08, longitude: 121.24, accuracyMeters: 100 },
        origin: "https://maps.example.com",
      },
      {
        key: session.id,
        location: { latitude: 25.08, longitude: 121.24, accuracyMeters: 100 },
        origin: "https://www.example.com",
      },
    ]);
    expect(fake.gotoUrls).toEqual(["https://maps.example.com/", "https://www.example.com/maps"]);
  });

  it("clears geolocation without reloading on cross-site redirect during browser_open", async () => {
    const { session, conversationId, service, fake, ext } = makeHarness(async (_k, url) => {
      if (url === "https://a.example/") return { url: "https://b.example/", title: "Other" };
      return { url, title: "Other" };
    });
    const open = (ext.tools as ToolRegistration[]).find((t) => t.name === "browser_open")!;
    const result = await open.execute(
      { url: "https://a.example/", geolocation: { latitude: 25.08, longitude: 121.24 } },
      { conversationId, memo: async () => ({}) } as never,
      { abortSignal: new AbortController().signal } as never,
    );

    expect(result.isError).not.toBe(true);
    expect(service.geolocationOrigin(session.id)).toBeNull();
    expect(fake.calls).toEqual([
      { key: session.id, location: { latitude: 25.08, longitude: 121.24 }, origin: "https://a.example" },
      { key: session.id, location: null },
    ]);
    expect(fake.gotoUrls).toEqual(["https://a.example/"]);
  });

  it("documents geolocation override across skill, browser note, get_location, and browser_open schema", () => {
    const skill = browserSkill();
    expect(skill.skill.name).toBe(BROWSER_SKILL_NAME);
    const md = skill.files.find((f) => f.path === "SKILL.md")?.content ?? "";
    expect(md).toContain("get_location");
    expect(md).toContain("geolocation");
    expect(md.toLowerCase()).not.toContain("google map");

    expect(BROWSER_NOTE).toContain("get_location");
    expect(BROWSER_NOTE).toContain("browser_open");
    expect(BROWSER_NOTE).toContain("geolocation");

    const { store, session, ext } = makeHarness();
    const locExt = createLocationExtension({
      treeId: session.tree_id,
      store,
      catalog: new ToolCatalog(),
      location: {} as never,
    });
    const getLoc = (locExt.tools as ToolRegistration[]).find((t) => t.name === "get_location")!;
    expect(getLoc.description).toContain("browser_open");
    expect(getLoc.description).toContain("geolocation");

    const open = (ext.tools as ToolRegistration[]).find((t) => t.name === "browser_open")!;
    const params = open.parameters as {
      properties?: { geolocation?: { anyOf?: { description?: string }[]; description?: string } };
    };
    const geoSchema = params.properties?.geolocation;
    const desc =
      geoSchema?.description ??
      geoSchema?.anyOf?.find((variant) => typeof variant.description === "string")?.description;
    expect(desc?.length ?? 0).toBeGreaterThan(0);
  });
});
