import { isPinScheduleActive } from "@rei/protocol";
import { describe, expect, it } from "vitest";

const on = (schedule: Record<string, unknown>, at: string) =>
  isPinScheduleActive(JSON.stringify({ timeZone: "UTC", ...schedule }), Date.parse(`${at}:00Z`));

// 2027-01-01 is a Friday.
describe("scheduled pinning", () => {
  it("keeps an overnight window with the day it starts on", () => {
    const friday = { days: [5], startTime: "22:00", endTime: "06:00" };
    expect(on(friday, "2027-01-01T01:00")).toBe(false); // still Thursday night
    expect(on(friday, "2027-01-01T21:59")).toBe(false);
    expect(on(friday, "2027-01-01T23:00")).toBe(true);
    expect(on(friday, "2027-01-02T02:00")).toBe(true);
    expect(on(friday, "2027-01-02T06:00")).toBe(false);
    expect(on(friday, "2027-01-02T23:00")).toBe(false);
  });

  it("gives the last night of a dated window its morning, and the first date none before it", () => {
    const nights = { startDate: "2026-12-31", endDate: "2027-01-01", startTime: "22:00", endTime: "06:00" };
    expect(on(nights, "2026-12-31T02:00")).toBe(false);
    expect(on(nights, "2027-01-01T02:00")).toBe(true);
    expect(on(nights, "2027-01-02T02:00")).toBe(true);
    expect(on(nights, "2027-01-02T22:30")).toBe(false);
  });

  it("reads the same start and end as 24 hours from that time", () => {
    const day = { days: [5], startTime: "09:00", endTime: "09:00" };
    expect(on(day, "2027-01-01T08:59")).toBe(false);
    expect(on(day, "2027-01-01T09:00")).toBe(true);
    expect(on(day, "2027-01-02T08:59")).toBe(true);
    expect(on(day, "2027-01-02T09:00")).toBe(false);
  });

  it("keeps a daytime window and an open-ended one on their own day", () => {
    const work = { days: [5], startTime: "09:00", endTime: "17:00" };
    expect([on(work, "2027-01-01T08:59"), on(work, "2027-01-01T09:00"), on(work, "2027-01-01T17:00")]).toEqual([
      false,
      true,
      false,
    ]);
    expect(on({ days: [5], startTime: "09:00" }, "2027-01-02T01:00")).toBe(false);
    expect(on({ endTime: "09:00" }, "2027-01-02T01:00")).toBe(true);
  });
});
