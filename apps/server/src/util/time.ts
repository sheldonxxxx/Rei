// Calendar days in the user's time zone. The process zone is the user's (TZ, which `rei setup` sets from the host); a
// request from the PWA may name the browser's zone instead.

const formats = new Map<string, Intl.DateTimeFormat>();
const timestampFormats = new Map<string, Intl.DateTimeFormat>();
const dateTimeFormats = new Map<string, Intl.DateTimeFormat>();

function dayFormat(timeZone: string | undefined): Intl.DateTimeFormat {
  const key = timeZone ?? "";
  let f = formats.get(key);
  if (!f) {
    // en-CA formats a date as YYYY-MM-DD.
    f = new Intl.DateTimeFormat("en-CA", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      ...(timeZone ? { timeZone } : {}),
    });
    formats.set(key, f);
  }
  return f;
}

function timestampFormat(timeZone: string | undefined): Intl.DateTimeFormat {
  const key = timeZone ?? "";
  let f = timestampFormats.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      ...(timeZone ? { timeZone } : {}),
    });
    timestampFormats.set(key, f);
  }
  return f;
}

/** The IANA zone if it is one this runtime knows, else undefined. */
export function knownTimeZone(timeZone: unknown): string | undefined {
  if (typeof timeZone !== "string" || timeZone === "" || timeZone.length > 64) return undefined;
  try {
    dayFormat(timeZone);
    return timeZone;
  } catch {
    return undefined;
  }
}

/** The date of `ms` as YYYY-MM-DD in `timeZone`, or in the process zone. */
export function localDay(ms: number, timeZone?: string): string {
  return dayFormat(timeZone).format(ms);
}

function dateTimeFormat(timeZone: string): Intl.DateTimeFormat {
  let f = dateTimeFormats.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      weekday: "long",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
      timeZone,
    });
    dateTimeFormats.set(timeZone, f);
  }
  return f;
}

/** Formatted current date and time in a validated IANA time zone. */
export function formatDateTime(ms: number, timeZone: string) {
  const parts = dateTimeFormat(timeZone).formatToParts(ms);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? "";
  const year = part("year");
  const month = part("month");
  const day = part("day");
  const weekday = part("weekday");
  const rawHour = part("hour");
  const hour = rawHour === "24" ? "00" : rawHour;
  const minute = part("minute");
  const second = part("second");
  const date = `${year}-${month}-${day}`;
  const time = `${hour}:${minute}:${second}`;
  const utcSeconds = Math.floor(ms / 1000);
  const wallSeconds = Math.floor(
    Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second)) / 1000,
  );
  const offsetMinutes = Math.round((wallSeconds - utcSeconds) / 60);
  const sign = offsetMinutes < 0 ? "-" : "+";
  const absMinutes = Math.abs(offsetMinutes);
  const utcOffset = `${sign}${String(Math.floor(absMinutes / 60)).padStart(2, "0")}:${String(absMinutes % 60).padStart(2, "0")}`;
  return {
    iso: `${date}T${time}${utcOffset}`,
    utc: new Date(ms).toISOString(),
    date,
    time,
    weekday,
    timeZone,
    utcOffset,
    epochMs: ms,
  };
}

/** Local timestamp `YYYY-MM-DD ddd HH:MM` (24-hour clock) in `timeZone`, or in the process zone. */
export function localTimestamp(ms: number, timeZone?: string): string {
  const parts = timestampFormat(timeZone).formatToParts(ms);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")} ${part("weekday")} ${part("hour")}:${part("minute")}`;
}

/** Bracketed timestamp prefix stamped onto model inputs at admission time. */
export function formatInputTimestamp(ms: number, timeZone?: string): string {
  return `[${localTimestamp(ms, timeZone)}]`;
}

/** Matches a single leading `[YYYY-MM-DD ddd HH:MM]` prefix followed by a newline or space. */
export const INPUT_TIMESTAMP_PREFIX = /^\[\d{4}-\d{2}-\d{2} [A-Z][a-z]{2} \d{2}:\d{2}\](?:\n| )/;

/** Removes a single leading input timestamp prefix, if present. */
export function stripInputTimestamp(text: string): string {
  return text.replace(INPUT_TIMESTAMP_PREFIX, "");
}

/** A YYYY-MM-DD date as its first and last millisecond in the process zone, or undefined when it is not a date. */
export function localDayRange(date: string): { start: number; end: number } | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) return undefined;
  const [y, mo, d] = [Number(m[1]), Number(m[2]) - 1, Number(m[3])];
  const start = new Date(y, mo, d).getTime();
  const next = new Date(y, mo, d + 1).getTime();
  return Number.isNaN(start) ? undefined : { start, end: next - 1 };
}
