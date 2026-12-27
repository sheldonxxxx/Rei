import { afterEach, describe, expect, it } from "vitest";
import { clockText, savedTimeZone, saveTimeZone } from "../src/pi/clock-context.ts";
import { formatDateTime, formatInputTimestamp, localTimestamp, stripInputTimestamp } from "../src/util/time.ts";
import { tool } from "./helpers/approvals.ts";
import { startSignedIn, TestClock, type TestServer } from "./helpers/server.ts";
import { chat, homeChat, say, settled, stepPayloads } from "./helpers/sessions.ts";
import { toolResults } from "./helpers/web.ts";

// 16:30 UTC on 7 November 2026: still the 7th in New York, already the 8th in Macau.
const instant = Date.UTC(2026, 10, 7, 16, 30);

let server: TestServer | undefined;
afterEach(async () => {
  await server?.destroy();
  server = undefined;
});

function offered(payload: string): Set<string> {
  const request = JSON.parse(payload) as {
    messages: { role: string; toolsAdded?: { name: string }[]; toolsRemoved?: { name: string }[] }[];
  };
  const names = new Set<string>();
  for (const m of request.messages) {
    if (m.role !== "system") continue;
    for (const t of m.toolsRemoved ?? []) names.delete(t.name);
    for (const t of m.toolsAdded ?? []) names.add(t.name);
  }
  return names;
}

const scriptOutput = (text: string): string => {
  expect(text).toMatch(/^Script completed/);
  return text.slice(text.indexOf("Output:\n") + "Output:\n".length).trim();
};

const memoryStore = () => {
  const meta = new Map<string, string>();
  return {
    metaGet: (key: string) => meta.get(key),
    metaSet: (key: string, value: string | null) => (value === null ? meta.delete(key) : meta.set(key, value)),
  };
};

describe("clock prompt section", () => {
  it("gives the calendar day in the user's zone, not in UTC", () => {
    expect(clockText(instant, "America/New_York", "America/New_York")).toMatch(
      /^Today is \w+, 2026-11-07 \(YYYY-MM-DD\)\./,
    );
    expect(clockText(instant, "Asia/Macau", "Asia/Macau")).toMatch(/^Today is \w+, 2026-11-08 \(YYYY-MM-DD\)\./);
  });

  it("names the user's time zone when it is saved", () => {
    expect(clockText(instant, "Asia/Macau", "Asia/Macau")).toContain("The user's time zone is Asia/Macau.");
  });

  it("says the zone is not set, and which zone the date is in, until the user's zone is saved", () => {
    const text = clockText(instant, "UTC", null);
    expect(text).toContain("in the server's time zone (UTC)");
    expect(text).toContain("The user's time zone is not set.");
  });

  it("explains how per-message local timestamps relate to current time and past summaries", () => {
    const text = clockText(instant, "Asia/Macau", "Asia/Macau");
    expect(text).toContain("Each user message, trigger, and report starts with its local timestamp");
    expect(text).toContain("treat the latest timestamp as the current time");
    expect(text).toContain("compacted summaries");
  });
});

describe("formatDateTime", () => {
  it("formats UTC, standard, DST, half-hour, 45-minute, and midnight instants accurately", () => {
    const fixed = Date.UTC(2026, 10, 7, 16, 30, 45);
    expect(formatDateTime(fixed, "UTC")).toEqual({
      iso: "2026-11-07T16:30:45+00:00",
      utc: "2026-11-07T16:30:45.000Z",
      date: "2026-11-07",
      time: "16:30:45",
      weekday: "Saturday",
      timeZone: "UTC",
      utcOffset: "+00:00",
      epochMs: fixed,
    });
    expect(formatDateTime(fixed, "America/New_York")).toEqual({
      iso: "2026-11-07T11:30:45-05:00",
      utc: "2026-11-07T16:30:45.000Z",
      date: "2026-11-07",
      time: "11:30:45",
      weekday: "Saturday",
      timeZone: "America/New_York",
      utcOffset: "-05:00",
      epochMs: fixed,
    });
    const summer = Date.UTC(2026, 6, 7, 16, 30, 45);
    expect(formatDateTime(summer, "America/New_York")).toMatchObject({
      iso: "2026-07-07T12:30:45-04:00",
      date: "2026-07-07",
      time: "12:30:45",
      weekday: "Tuesday",
      utcOffset: "-04:00",
    });
    expect(formatDateTime(fixed, "Asia/Macau")).toMatchObject({
      iso: "2026-11-08T00:30:45+08:00",
      date: "2026-11-08",
      time: "00:30:45",
      weekday: "Sunday",
      timeZone: "Asia/Macau",
      utcOffset: "+08:00",
    });
    // Preserves requested IANA alias (Asia/Kolkata instead of ICU's Asia/Calcutta).
    expect(formatDateTime(fixed, "Asia/Kolkata")).toMatchObject({
      iso: "2026-11-07T22:00:45+05:30",
      timeZone: "Asia/Kolkata",
      utcOffset: "+05:30",
    });
    expect(formatDateTime(fixed, "Pacific/Chatham")).toMatchObject({
      iso: "2026-11-08T06:15:45+13:45",
      timeZone: "Pacific/Chatham",
      utcOffset: "+13:45",
    });
    expect(formatDateTime(summer, "Pacific/Chatham")).toMatchObject({
      iso: "2026-07-08T05:15:45+12:45",
      timeZone: "Pacific/Chatham",
      utcOffset: "+12:45",
    });
    const midnight = Date.UTC(2026, 11, 22, 16, 0, 0);
    expect(formatDateTime(midnight, "Asia/Macau")).toMatchObject({
      iso: "2026-12-23T00:00:00+08:00",
      date: "2026-12-23",
      time: "00:00:00",
      weekday: "Wednesday",
      utcOffset: "+08:00",
    });
  });
});

describe("input timestamp helpers", () => {
  it("formats local timestamps with 24-hour clock including midnight 00:00 and zone conversion", () => {
    expect(localTimestamp(instant, "America/New_York")).toBe("2026-11-07 Sat 11:30");
    expect(localTimestamp(instant, "Asia/Macau")).toBe("2026-11-08 Sun 00:30");
    const midnight = Date.UTC(2026, 11, 22, 16, 0); // 2026-12-23 00:00 in Asia/Macau
    expect(localTimestamp(midnight, "Asia/Macau")).toBe("2026-12-23 Wed 00:00");
    expect(formatInputTimestamp(midnight, "Asia/Macau")).toBe("[2026-12-23 Wed 00:00]");
  });

  it("strips only a single leading input timestamp prefix", () => {
    expect(stripInputTimestamp("[2026-12-23 Wed 09:21]\nhello")).toBe("hello");
    expect(stripInputTimestamp('[2026-12-22 Tue 18:30] [Reminder already shown to user: "Show"] hi')).toBe(
      '[Reminder already shown to user: "Show"] hi',
    );
    expect(stripInputTimestamp("[2026-12-23 Wed 09:21]\n[2026-12-22 Tue 18:30] nested")).toBe(
      "[2026-12-22 Tue 18:30] nested",
    );
    expect(stripInputTimestamp("plain message")).toBe("plain message");
  });
});

describe("saved time zone", () => {
  it("round-trips a saved zone and ignores a stored value the runtime does not know", () => {
    const store = memoryStore();
    expect(savedTimeZone(store)).toBeNull();
    saveTimeZone(store, "Asia/Macau");
    expect(savedTimeZone(store)).toBe("Asia/Macau");
    store.metaSet("user_time_zone", "Not/AZone");
    expect(savedTimeZone(store)).toBeNull();
  });
});

describe("current_datetime tool", () => {
  it("is offered by default in home and worker chats, respects time zone precedence, validates zones, and runs under strict", async () => {
    const fixed = Date.UTC(2026, 10, 7, 16, 30, 45);
    const clock = new TestClock();
    clock.now = () => fixed;
    server = await startSignedIn({ clock });

    const home = homeChat(server);
    await say(server, home, "hello");
    await settled(server, home, 1);
    expect(offered(stepPayloads(server, home).at(-1)!).has("current_datetime")).toBe(true);

    const id = await chat(server);
    await server.client.call("PATCH", `/api/sessions/${id}`, { body: { profile: "strict" } });
    await say(server, id, tool("current_datetime", {}));
    await settled(server, id, 1);
    expect(offered(stepPayloads(server, id).at(-1)!).has("current_datetime")).toBe(true);
    const serverRes = toolResults(server, id).at(-1)!;
    expect(serverRes.isError).toBe(false);
    const fromServer = JSON.parse(serverRes.text);
    expect(fromServer).toMatchObject({
      timeZoneSource: "server",
      utc: "2026-11-07T16:30:45.000Z",
      epochMs: fixed,
    });

    const save = await server.client.call("PUT", "/api/settings/time-zone", { body: { timeZone: "Asia/Macau" } });
    expect(save.status).toBe(200);
    await say(server, id, tool("current_datetime", {}));
    await settled(server, id, 2);
    const fromUser = JSON.parse(toolResults(server, id).at(-1)!.text);
    expect(fromUser).toEqual({
      iso: "2026-11-08T00:30:45+08:00",
      utc: "2026-11-07T16:30:45.000Z",
      date: "2026-11-08",
      time: "00:30:45",
      weekday: "Sunday",
      timeZone: "Asia/Macau",
      utcOffset: "+08:00",
      timeZoneSource: "user",
      epochMs: fixed,
    });

    await say(server, id, tool("current_datetime", { timeZone: "America/New_York" }));
    await settled(server, id, 3);
    const requested = JSON.parse(toolResults(server, id).at(-1)!.text);
    expect(requested).toEqual({
      iso: "2026-11-07T11:30:45-05:00",
      utc: "2026-11-07T16:30:45.000Z",
      date: "2026-11-07",
      time: "11:30:45",
      weekday: "Saturday",
      timeZone: "America/New_York",
      utcOffset: "-05:00",
      timeZoneSource: "requested",
      epochMs: fixed,
    });

    await say(server, id, tool("current_datetime", { timeZone: "Not/AZone" }));
    await settled(server, id, 4);
    const bad = toolResults(server, id).at(-1)!;
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain("IANA time zone");
  });

  it("returns structured objects to codemode scripts and exposes the clock namespace via api()", async () => {
    const fixed = Date.UTC(2026, 10, 7, 16, 30, 45);
    const clock = new TestClock();
    clock.now = () => fixed;
    server = await startSignedIn({ clock });
    const id = await chat(server);
    await say(
      server,
      id,
      tool("codemode", {
        code: `const clockApi = String(await api("clock"));
const direct = await tools.current_datetime({});
const zoned = await tools.current_datetime({ timeZone: "UTC" });
return JSON.stringify({ hasApi: clockApi.includes("tools.current_datetime"), directType: typeof direct, zonedType: typeof zoned, zoned });`,
      }),
    );
    await settled(server, id, 1);
    const out = JSON.parse(scriptOutput(toolResults(server, id).at(-1)!.text));
    expect(out).toEqual({
      hasApi: true,
      directType: "object",
      zonedType: "object",
      zoned: {
        iso: "2026-11-07T16:30:45+00:00",
        utc: "2026-11-07T16:30:45.000Z",
        date: "2026-11-07",
        time: "16:30:45",
        weekday: "Saturday",
        timeZone: "UTC",
        utcOffset: "+00:00",
        timeZoneSource: "requested",
        epochMs: fixed,
      },
    });
  });
});
