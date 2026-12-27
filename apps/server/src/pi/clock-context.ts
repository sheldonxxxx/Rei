import { defineExtension, section } from "@earendil-works/pi-durable";
import { num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { AppStore } from "../store/store.ts";
import { formatDateTime, knownTimeZone, localDay } from "../util/time.ts";
import { MODEL_AND_SCRIPTS } from "./callers.ts";
import { policyTool, type ToolCatalog } from "./policy-ext.ts";
import { toJson } from "./structured.ts";

const KEY = "user_time_zone";

const CurrentDateTimeOutput = obj({
  iso: str({ description: "ISO 8601 local date-time with UTC offset, e.g. 2026-11-07T11:30:45-05:00." }),
  utc: str({ description: "ISO 8601 UTC timestamp, e.g. 2026-11-07T16:30:45.000Z." }),
  date: str({ description: "Calendar date (YYYY-MM-DD) in timeZone." }),
  time: str({ description: "24-hour clock time (HH:MM:SS) in timeZone." }),
  weekday: str({ description: "English weekday name in timeZone, e.g. Saturday." }),
  timeZone: str({ description: "Resolved IANA time zone name." }),
  utcOffset: str({ description: "UTC offset at this instant as ±HH:MM." }),
  timeZoneSource: oneOf(["requested", "user", "server"], {
    description:
      "Whether timeZone came from the call argument, the user's saved setting, or the server's runtime zone.",
  }),
  epochMs: num({ description: "Unix timestamp in milliseconds." }),
});

/** The user's saved time zone (Settings > General), or null until the browser has saved one. */
export function savedTimeZone(store: Pick<AppStore, "metaGet">): string | null {
  return knownTimeZone(store.metaGet(KEY)) ?? null;
}

/** Saves the user's time zone. Callers check it with `knownTimeZone` first. */
export function saveTimeZone(store: Pick<AppStore, "metaSet">, timeZone: string): void {
  store.metaSet(KEY, timeZone);
}

/** The user's saved time zone if set, else the server's runtime time zone. */
export function resolveTimeZone(store: Pick<AppStore, "metaGet">): { timeZone: string; userZone: string | null } {
  const userZone = savedTimeZone(store);
  const hostZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return { timeZone: userZone ?? hostZone, userZone };
}

/**
 * What the model is told about today. The date is a calendar day, so the prompt changes once a day. Until the user's zone is
 * saved, the date is the server's, and the prompt says so rather than guessing.
 */
export function clockText(ms: number, timeZone: string, userZone: string | null): string {
  const weekday = new Intl.DateTimeFormat("en-US", { weekday: "long", timeZone }).format(ms);
  const day = localDay(ms, timeZone);
  const rule =
    "Each user message, trigger, and report starts with its local timestamp [YYYY-MM-DD ddd HH:MM]; treat the latest timestamp as the current time and earlier timestamps (and dates in compacted summaries) as past context.";
  if (userZone === null)
    return `Today is ${weekday}, ${day} (YYYY-MM-DD), in the server's time zone (${timeZone}). The user's time zone is not set. ${rule}`;
  return `Today is ${weekday}, ${day} (YYYY-MM-DD). The user's time zone is ${userZone}. ${rule}`;
}

/** Tells the model today's date and the user's time zone, and provides `current_datetime`. */
export function createClockExtension(store: Pick<AppStore, "metaGet" | "clock">, catalog: ToolCatalog) {
  const currentDatetime = policyTool(
    catalog,
    {
      actionClass: "read_internal",
      connector: "clock",
      operation: "datetime.read",
      summary: (a: { timeZone?: unknown }) =>
        typeof a.timeZone === "string" && a.timeZone.trim() !== ""
          ? `Check current date and time in ${a.timeZone.trim()}`
          : "Check current date and time",
    },
    {
      name: "current_datetime",
      callers: MODEL_AND_SCRIPTS,
      description:
        "Return the current date and time (ISO 8601 timestamp with offset, UTC time, date, 24-hour time with seconds, weekday, time zone, UTC offset, and Unix epoch milliseconds). Defaults to the user's saved time zone (or the server's time zone when unset); pass an IANA timeZone (for example, Asia/Tokyo, America/New_York, or UTC) to read another zone. In a script it returns the same object as parsed JSON.",
      parameters: obj({
        timeZone: opt(
          str({
            description:
              "Optional IANA time zone (for example, Asia/Tokyo, America/New_York, or UTC). Defaults to the user's saved time zone, or the server's time zone when unset.",
          }),
        ),
      }),
      structuredOutputSchema: CurrentDateTimeOutput,
      replay: "safe",
      execute: async (args) => {
        const requested = typeof args.timeZone === "string" ? args.timeZone.trim() : "";
        let timeZone: string;
        let timeZoneSource: "requested" | "user" | "server";
        if (requested !== "") {
          const valid = knownTimeZone(requested);
          if (!valid) {
            return {
              isError: true as const,
              output: [
                {
                  type: "text" as const,
                  text: `"${requested}" is not a valid IANA time zone. Use a name like Asia/Tokyo, America/New_York, or UTC.`,
                },
              ],
            };
          }
          timeZone = valid;
          timeZoneSource = "requested";
        } else {
          const resolved = resolveTimeZone(store);
          timeZone = resolved.timeZone;
          timeZoneSource = resolved.userZone !== null ? "user" : "server";
        }
        const value = { ...formatDateTime(store.clock.now(), timeZone), timeZoneSource };
        return {
          output: [{ type: "text" as const, text: JSON.stringify(value) }],
          structuredOutput: toJson(value),
        };
      },
    },
  );

  return defineExtension({
    name: "clock",
    namespace: { name: "clock", description: "Current date and time in the user's or any IANA time zone." },
    tools: [currentDatetime],
    sections: [
      section("clock", () => {
        const { timeZone, userZone } = resolveTimeZone(store);
        return clockText(store.clock.now(), timeZone, userZone);
      }),
    ],
  });
}
