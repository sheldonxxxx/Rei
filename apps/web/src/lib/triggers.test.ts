import type { Schedule } from "@rei/protocol";
import { describe, expect, it } from "vitest";
import { trigger, triggerRun } from "../test/fixtures.ts";
import {
  countTriggerStatuses,
  draftFromSchedule,
  filterTriggers,
  formatDuration,
  formatNextRun,
  groupTriggersByStatus,
  matchesTriggerQuery,
  needsAttention,
  runStatusText,
  scheduleFromDraft,
  sortTriggers,
  statusChip,
} from "./triggers.ts";

const roundTrip = (s: Schedule) => {
  const r = scheduleFromDraft(draftFromSchedule(s));
  if ("error" in r) throw new Error(r.error);
  return r.schedule;
};

describe("schedule draft", () => {
  it("round-trips each of the four kinds", () => {
    const all: Schedule[] = [
      { kind: "once", at: "2030-01-05T09:30", timeZone: "Asia/Macau" },
      { kind: "daily", times: ["08:30", "18:00"], days: ["mon", "wed", "fri"], timeZone: "Europe/London" },
      { kind: "daily", times: ["09:00"], timeZone: "Asia/Macau" },
      { kind: "monthly", day: "last", times: ["18:00"], timeZone: "Asia/Kathmandu" },
      { kind: "monthly", day: 1, times: ["09:00"], timeZone: "Asia/Macau" },
      {
        kind: "interval",
        everyMinutes: 30,
        from: "09:00",
        until: "18:00",
        days: ["mon", "tue"],
        timeZone: "Asia/Macau",
      },
      { kind: "interval", everyMinutes: 120, timeZone: "Asia/Macau" },
    ];
    for (const s of all) expect(roundTrip(s)).toEqual(s);
  });

  it("normalises: times sorted and unique, all seven days means every day, default interval bounds left out", () => {
    const d = {
      ...draftFromSchedule({ kind: "daily", times: ["09:00"], timeZone: "UTC" }),
      times: ["18:00", "09:00", "09:00"],
      days: ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as never,
    };
    expect(scheduleFromDraft(d)).toEqual({ schedule: { kind: "daily", times: ["09:00", "18:00"], timeZone: "UTC" } });
    const i = {
      ...draftFromSchedule({ kind: "interval", everyMinutes: 60, timeZone: "UTC" }),
      from: "00:00",
      until: "23:59",
    };
    expect(scheduleFromDraft(i)).toEqual({ schedule: { kind: "interval", everyMinutes: 60, timeZone: "UTC" } });
  });

  it("says what is wrong in a sentence", () => {
    const base = draftFromSchedule({ kind: "daily", times: ["09:00"], timeZone: "UTC" });
    const err = (patch: object) => (scheduleFromDraft({ ...base, ...patch }) as { error: string }).error;
    expect(err({ timeZone: " " })).toMatch(/time zone/i);
    expect(err({ times: [] })).toMatch(/at least one time/i);
    expect(err({ times: Array.from({ length: 13 }, (_, i) => `0${i % 10}:${10 + i}`) })).toMatch(/at most 12/);
    expect(err({ kind: "once", at: "" })).toMatch(/date and time/i);
    expect(err({ kind: "monthly", day: "32" })).toMatch(/1 to 31/);
    expect(err({ kind: "interval", everyMinutes: "5" })).toMatch(/15 to 1440/);
    expect(err({ kind: "interval", everyMinutes: "60", from: "18:00", until: "09:00" })).toMatch(/before/);
  });

  it("defaults the zone to the browser's and the kind to daily at 09:00", () => {
    const d = draftFromSchedule(null);
    expect(d.kind).toBe("daily");
    expect(d.times).toEqual(["09:00"]);
    expect(d.timeZone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
  });
});

describe("labels", () => {
  it("names a trigger's status and why it is paused", () => {
    expect(statusChip({ status: "active", pausedReason: null }).label).toBe("Active");
    expect(statusChip({ status: "done", pausedReason: null }).label).toBe("Done");
    expect(statusChip({ status: "paused", pausedReason: "failures" }).label).toBe("Paused after failures");
    expect(statusChip({ status: "paused", pausedReason: "user" }).label).toBe("Paused by you");
    expect(statusChip({ status: "paused", pausedReason: "agent" }).label).toBe("Paused by the agent");
  });

  it("puts a run's reason next to its status", () => {
    expect(runStatusText({ status: "succeeded", reason: null })).toBe("Succeeded");
    expect(runStatusText({ status: "failed", reason: "model_error" })).toBe("Failed: model_error");
    expect(runStatusText({ status: "skipped", reason: "late" })).toBe("Skipped (late)");
    expect(runStatusText({ status: "skipped", reason: "missed" })).toBe("Skipped (missed)");
    expect(runStatusText({ status: "queued", reason: null })).toBe("Queued");
    expect(runStatusText({ status: "waiting", reason: null })).toBe("Waiting for you");
  });

  it("shows a duration in the largest sensible unit", () => {
    expect(formatDuration(42_000)).toBe("42 s");
    expect(formatDuration(180_000)).toBe("3 min");
    expect(formatDuration(3_900_000)).toBe("1 h 5 min");
  });

  it("formats a next run with a two-digit hour, and a weekday and date when it is not today", () => {
    const now = new Date(2026, 10, 1, 7, 0).getTime();
    expect(formatNextRun(new Date(2026, 10, 1, 8, 30).getTime(), now)).toMatch(/^08:30/);
    const later = formatNextRun(new Date(2026, 10, 2, 8, 30).getTime(), now);
    expect(later).toContain("Mon");
    expect(later).toContain("08");
    expect(later).not.toContain("2026");
    expect(formatNextRun(new Date(2027, 0, 4, 8, 30).getTime(), now)).toContain("2027");
  });
});

describe("list filtering, sorting and grouping", () => {
  it("flags triggers that need attention", () => {
    expect(needsAttention(trigger({ status: "paused", pausedReason: "failures" }))).toBe(true);
    expect(needsAttention(trigger({ status: "active", lastRun: triggerRun({ status: "waiting" }) }))).toBe(true);
    expect(needsAttention(trigger({ status: "active", lastRun: triggerRun({ status: "failed" }) }))).toBe(true);
    expect(needsAttention(trigger({ status: "paused", pausedReason: "user" }))).toBe(false);
    expect(needsAttention(trigger({ status: "done", lastRun: triggerRun({ status: "failed" }) }))).toBe(false);
    expect(needsAttention(trigger())).toBe(false);
  });

  it("matches multi-term queries across name, start, action, status, last run and agent", () => {
    const promptTrg = trigger({
      name: "Morning briefing",
      action: { kind: "prompt", prompt: "Summarize Hacker News top stories" },
    });
    const skillTrg = trigger({
      name: "Sunday notes",
      action: { kind: "skill", skill: "weekly-review", args: "journal" },
    });
    const notifyTrg = trigger({
      name: "Pay rent",
      action: { kind: "notify", message: "Transfer rent before noon" },
      status: "paused",
      pausedReason: "failures",
      lastRun: triggerRun({ status: "failed", reason: "timeout" }),
    });
    const eventTrg = trigger({
      name: "New article",
      start: { kind: "event", source: "rss-feed", types: ["items.new"] },
      startText: "When items.new arrives from source rss-feed",
    });

    expect(matchesTriggerQuery(promptTrg, "   ")).toBe(true);
    expect(matchesTriggerQuery(promptTrg, "hacker stories", "Dot")).toBe(true);
    expect(matchesTriggerQuery(promptTrg, "briefing rex", "Rex")).toBe(true);
    expect(matchesTriggerQuery(promptTrg, "briefing rex", "Dot")).toBe(false);
    expect(matchesTriggerQuery(promptTrg, "asia/macau")).toBe(true);
    expect(matchesTriggerQuery(skillTrg, "weekly-review journal")).toBe(true);
    expect(matchesTriggerQuery(notifyTrg, "message transfer")).toBe(true);
    expect(matchesTriggerQuery(notifyTrg, "failures timeout")).toBe(true);
    expect(matchesTriggerQuery(eventTrg, "rss-feed items.new")).toBe(true);
  });

  it("counts status buckets and filters across dimensions", () => {
    const list = [
      trigger({ id: "t1", name: "Alpha", status: "active", agentId: "a1" }),
      trigger({
        id: "t2",
        name: "Beta",
        status: "paused",
        pausedReason: "failures",
        agentId: "a2",
        action: { kind: "notify", message: "Hi" },
      }),
      trigger({
        id: "t3",
        name: "Gamma",
        status: "paused",
        pausedReason: "user",
        start: { kind: "event", source: "feed", types: ["items.new"] },
      }),
      trigger({
        id: "t4",
        name: "Delta",
        status: "done",
        nextRunAt: null,
        action: { kind: "skill", skill: "weekly-review" },
      }),
    ];
    expect(countTriggerStatuses(list)).toEqual({ all: 4, attention: 1, active: 1, paused: 2, done: 1 });

    const agents = new Map([
      ["a1", "Dot"],
      ["a2", "Rex"],
    ]);
    expect(
      filterTriggers(
        list,
        { query: "", status: "attention", start: "", action: "", agentId: "", source: "" },
        agents,
      ).map((t) => t.id),
    ).toEqual(["t2"]);
    expect(
      filterTriggers(
        list,
        { query: "", status: "all", start: "event", action: "", agentId: "", source: "feed" },
        agents,
      ).map((t) => t.id),
    ).toEqual(["t3"]);
    expect(
      filterTriggers(
        list,
        { query: "", status: "all", start: "", action: "skill", agentId: "", source: "" },
        agents,
      ).map((t) => t.id),
    ).toEqual(["t4"]);
    expect(
      filterTriggers(
        list,
        { query: "rex", status: "all", start: "", action: "", agentId: "a2", source: "" },
        agents,
      ).map((t) => t.id),
    ).toEqual(["t2"]);
  });

  it("sorts in all five modes without mutating input", () => {
    const list = [
      trigger({
        id: "done",
        name: "Zulu",
        status: "done",
        nextRunAt: null,
        lastRun: triggerRun({ scheduledAt: 500 }),
        updatedAt: 100,
      }),
      trigger({
        id: "paused",
        name: "Beta",
        status: "paused",
        pausedReason: "user",
        nextRunAt: null,
        lastRun: null,
        updatedAt: 400,
      }),
      trigger({
        id: "later",
        name: "Charlie",
        status: "active",
        nextRunAt: 5000,
        lastRun: triggerRun({ scheduledAt: 2000 }),
        updatedAt: 200,
      }),
      trigger({
        id: "sooner",
        name: "Alpha",
        status: "active",
        nextRunAt: 2000,
        lastRun: triggerRun({ scheduledAt: 1000 }),
        updatedAt: 300,
      }),
      trigger({
        id: "event",
        name: "Echo",
        status: "active",
        start: { kind: "event", source: "feed", types: ["*"] },
        nextRunAt: null,
        lastEventAt: 3000,
        lastRun: null,
        updatedAt: 350,
      }),
      trigger({
        id: "attn",
        name: "Delta",
        status: "paused",
        pausedReason: "failures",
        nextRunAt: null,
        lastRun: triggerRun({ status: "failed", scheduledAt: 4000 }),
        updatedAt: 500,
      }),
    ];

    const originalIds = list.map((t) => t.id);
    expect(sortTriggers(list, "status").map((t) => t.id)).toEqual([
      "attn",
      "sooner",
      "later",
      "event",
      "paused",
      "done",
    ]);
    expect(sortTriggers(list, "next").map((t) => t.id)).toEqual(["sooner", "later", "event", "paused", "attn", "done"]);
    expect(sortTriggers(list, "last").map((t) => t.id)).toEqual(["attn", "later", "sooner", "done", "paused", "event"]);
    expect(sortTriggers(list, "name").map((t) => t.id)).toEqual(["sooner", "paused", "later", "attn", "event", "done"]);
    expect(sortTriggers(list, "updated").map((t) => t.id)).toEqual([
      "attn",
      "paused",
      "event",
      "sooner",
      "later",
      "done",
    ]);
    expect(list.map((t) => t.id)).toEqual(originalIds);
  });

  it("groups by status without duplicating attention triggers and omits empty groups", () => {
    const groups = groupTriggersByStatus([
      trigger({ id: "t1", status: "paused", pausedReason: "failures" }),
      trigger({ id: "t2", status: "active", lastRun: triggerRun({ status: "failed" }) }),
      trigger({ id: "t3", status: "active" }),
      trigger({ id: "t4", status: "done", nextRunAt: null }),
    ]);
    expect(groups.map((g) => [g.id, g.label, g.triggers.map((t) => t.id)])).toEqual([
      ["attention", "Needs attention", ["t1", "t2"]],
      ["active", "Active", ["t3"]],
      ["done", "Done", ["t4"]],
    ]);
  });
});
