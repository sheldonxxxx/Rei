// Contextual / scheduled pinning helpers for Spaces (shared between server and web client).
// Pure and platform-neutral (uses standard Intl.DateTimeFormat).

export interface SpacePinSchedule {
  /** Days of week (0 = Sunday .. 6 = Saturday). Omitted or empty means every day. */
  days?: number[];
  /** Start time of day in 24-hour "HH:MM" format. */
  startTime?: string;
  /**
   * End time of day in 24-hour "HH:MM" format. When it is not later than startTime, the window runs into the next day
   * and belongs to the day it starts on (the same time means a full 24 hours).
   */
  endTime?: string;
  /** Inclusive start date in "YYYY-MM-DD". */
  startDate?: string;
  /** Inclusive end date in "YYYY-MM-DD". */
  endDate?: string;
  /** Optional IANA timezone identifier (e.g. "Asia/Tokyo"). Defaults to local runtime timezone. */
  timeZone?: string;
}

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz }).format(0);
    return true;
  } catch {
    return false;
  }
}

function normalizeSchedule(raw: unknown): SpacePinSchedule {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Pin schedule must be a JSON object.");
  }
  const obj = raw as Record<string, unknown>;
  const out: SpacePinSchedule = {};

  if (obj.days !== undefined) {
    if (!Array.isArray(obj.days)) throw new Error("Pin schedule days must be an array of integers 0-6.");
    const unique = new Set<number>();
    for (const d of obj.days) {
      if (typeof d !== "number" || !Number.isInteger(d) || d < 0 || d > 6) {
        throw new Error("Pin schedule day values must be integers between 0 (Sun) and 6 (Sat).");
      }
      unique.add(d);
    }
    if (unique.size > 0) out.days = [...unique].sort((a, b) => a - b);
  }

  for (const key of ["startTime", "endTime"] as const) {
    const val = obj[key];
    if (val !== undefined && val !== null && val !== "") {
      if (typeof val !== "string" || !TIME_RE.test(val)) {
        throw new Error(`Pin schedule ${key} must use HH:MM 24-hour format.`);
      }
      out[key] = val;
    }
  }

  for (const key of ["startDate", "endDate"] as const) {
    const val = obj[key];
    if (val !== undefined && val !== null && val !== "") {
      if (typeof val !== "string" || !DATE_RE.test(val)) {
        throw new Error(`Pin schedule ${key} must use YYYY-MM-DD format.`);
      }
      out[key] = val;
    }
  }

  if (out.startDate && out.endDate && out.startDate > out.endDate) {
    throw new Error("Pin schedule startDate cannot be after endDate.");
  }

  if (obj.timeZone !== undefined && obj.timeZone !== null && obj.timeZone !== "") {
    if (typeof obj.timeZone !== "string" || !isValidTimeZone(obj.timeZone.trim())) {
      throw new Error("Pin schedule timeZone must be a valid IANA time zone.");
    }
    out.timeZone = obj.timeZone.trim();
  }

  return out;
}

/** Parses a stored JSON string safely; returns null on empty or invalid input. */
export function parsePinSchedule(json: string | null | undefined): SpacePinSchedule | null {
  if (!json || json.trim() === "") return null;
  try {
    return normalizeSchedule(JSON.parse(json));
  } catch {
    return null;
  }
}

/** Validates and canonicalizes a user/API pinScheduleJson payload. Returns null to clear the schedule. */
export function validatePinScheduleJson(json: string | null | undefined): string | null {
  if (json === null || json === undefined || json.trim() === "") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new Error("pinScheduleJson must be valid JSON.");
  }
  const clean = normalizeSchedule(parsed);
  if (
    !clean.days?.length &&
    !clean.startTime &&
    !clean.endTime &&
    !clean.startDate &&
    !clean.endDate &&
    !clean.timeZone
  ) {
    return null;
  }
  return JSON.stringify(clean);
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

function toMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return h! * 60 + m!;
}

/** The calendar day before a "YYYY-MM-DD" day. */
function dayBefore(ymd: string): string {
  return new Date(Date.parse(`${ymd}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
}

/** Returns true when a Space without a schedule OR within its scheduled pin window should appear pinned. */
export function isPinScheduleActive(
  scheduleJson: string | null | undefined,
  nowMs: number,
  fallbackTimeZone?: string,
): boolean {
  if (!scheduleJson || scheduleJson.trim() === "") return true;
  const schedule = parsePinSchedule(scheduleJson);
  if (!schedule) return false;

  const tz =
    schedule.timeZone ?? (fallbackTimeZone && isValidTimeZone(fallbackTimeZone) ? fallbackTimeZone : undefined);
  const parts = new Intl.DateTimeFormat("en-US", {
    ...(tz ? { timeZone: tz } : {}),
    weekday: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(nowMs);

  const byType = new Map(parts.map((p) => [p.type, p.value]));
  const weekday = WEEKDAY_MAP[byType.get("weekday") ?? ""] ?? new Date(nowMs).getDay();
  const ymd = `${byType.get("year")}-${byType.get("month")}-${byType.get("day")}`;
  const minuteNow = Number(byType.get("hour")) * 60 + Number(byType.get("minute"));

  const start = schedule.startTime ? toMinutes(schedule.startTime) : undefined;
  const end = schedule.endTime ? toMinutes(schedule.endTime) : undefined;
  let day = weekday;
  let date = ymd;
  if (start !== undefined && end !== undefined && end <= start) {
    // An overnight window (22:00 to 06:00). The hours after midnight are still the night that began the day before, so
    // the days and dates are tested against that day.
    if (minuteNow < end) {
      day = (weekday + 6) % 7;
      date = dayBefore(ymd);
    } else if (minuteNow < start) return false;
  } else {
    if (start !== undefined && minuteNow < start) return false;
    if (end !== undefined && minuteNow >= end) return false;
  }

  if (schedule.startDate && date < schedule.startDate) return false;
  if (schedule.endDate && date > schedule.endDate) return false;
  if (schedule.days && schedule.days.length > 0 && !schedule.days.includes(day)) return false;
  return true;
}
