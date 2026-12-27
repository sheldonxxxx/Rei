import { describe, expect, it, vi } from "vitest";
import type { BrowserDriver, BrowserGeolocation, DriverEvent } from "../src/browser/driver.ts";
import { BrowserService } from "../src/browser/service.ts";
import { initializeDatabase } from "../src/db/schema.ts";
import { openSqliteDb } from "../src/node/sqlite-db.ts";
import { BROWSER_SKILL_NAME, browserSkill } from "../src/skills/builtins.ts";
import { ApprovalStore } from "../src/store/approvals.ts";
import { EventLog } from "../src/store/events.ts";
import { AppStore } from "../src/store/store.ts";
import { TakeoverStore } from "../src/store/takeovers.ts";
import { TestClock } from "./helpers/server.ts";

function fakeDriver() {
  let listener: ((event: DriverEvent) => void) | undefined;
  const calls: { key: string; location: BrowserGeolocation | null; origin?: string }[] = [];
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
    pageInfo: vi.fn(async () => ({ url: "https://a.example/", title: "A" })),
    viewport: vi.fn(async () => ({ width: 1280, height: 800 })),
    goto: vi.fn(async (_k, url) => ({ url, title: "" })),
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
  return { driver, calls, emit: (e: DriverEvent) => listener?.(e) };
}

describe("browser per-page geolocation override", () => {
  it("tracks origin per window and clears automatically on cross-origin navigation", async () => {
    const db = openSqliteDb(":memory:");
    initializeDatabase(db);
    const clock = new TestClock();
    const store = new AppStore(db, clock, new EventLog(clock));
    const approvals = new ApprovalStore(store);
    const takeovers = new TakeoverStore(store);
    const fake = fakeDriver();
    const service = new BrowserService({
      driver: fake.driver,
      store,
      approvals,
      takeovers,
      clock,
      log: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} } as never,
    });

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

  it("mentions geolocation override and get_location in the rei-browser skill without Google Maps instructions", () => {
    const skill = browserSkill();
    expect(skill.skill.name).toBe(BROWSER_SKILL_NAME);
    const md = skill.files.find((f) => f.path === "SKILL.md")?.content ?? "";
    expect(md).toContain("get_location");
    expect(md).toContain("geolocation");
    expect(md.toLowerCase()).not.toContain("google map");
  });
});
