// Built-in `location` extension providing `get_location`: parks the tool call on `LocationWake` until an active
// client answers with the user's current coordinates (or denies/expires/cancels).
import { defineExtension } from "@earendil-works/pi-durable";
import { num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { MODEL_AND_SCRIPTS } from "../pi/callers.ts";
import { policyTool, type ToolCatalog } from "../pi/policy-ext.ts";
import { LocationWake } from "../pi/signals.ts";
import { toJson } from "../pi/structured.ts";
import { parseLocationJson } from "../store/location-requests.ts";
import type { AppStore } from "../store/store.ts";
import { LOCATION_CONNECTOR, LOCATION_OPERATION, type LocationService } from "./service.ts";

const LocationOutput = obj({
  latitude: num({ description: "Latitude in decimal degrees (-90..90)." }),
  longitude: num({ description: "Longitude in decimal degrees (-180..180)." }),
  accuracyMeters: num({ description: "Estimated horizontal accuracy in meters." }),
  precision: oneOf(["coarse", "fine"], { description: "Precision level returned by the client." }),
  capturedAt: num({ description: "Unix epoch milliseconds when the fix was captured." }),
});

export interface LocationExtensionDeps {
  treeId: string;
  store: AppStore;
  catalog: ToolCatalog;
  location: LocationService;
}

const fail = (text: string) => ({ isError: true as const, output: [{ type: "text" as const, text }] });

export function createLocationExtension(deps: LocationExtensionDeps) {
  const { treeId, store, catalog, location } = deps;

  const getLocation = policyTool(
    catalog,
    {
      actionClass: "read_internal",
      connector: LOCATION_CONNECTOR,
      operation: LOCATION_OPERATION,
      summary: (a: { purpose?: unknown }) =>
        typeof a.purpose === "string" && a.purpose.trim() !== ""
          ? `Request device location: ${a.purpose.trim().slice(0, 120)}`
          : "Request device location",
    },
    {
      name: "get_location",
      callers: MODEL_AND_SCRIPTS,
      description:
        "Request the user's current device location from an active client (Web, Android, or Mac). Asks the user once per chat (or fulfills automatically in YOLO / after chat grant). Not available in trigger runs. Returns { latitude, longitude, accuracyMeters, precision, capturedAt }. To share these coordinates with a website in the browser, pass them to browser_open's geolocation parameter (or instruct a browser worker to do so).",
      parameters: obj({
        purpose: str({
          minLength: 1,
          maxLength: 200,
          description: "Short reason explaining why you need the user's location (shown on the consent card).",
        }),
        precision: opt(
          oneOf(["coarse", "fine"], {
            description: 'Requested accuracy: "coarse" (~1 km area) or "fine" (default, GPS-level).',
          }),
        ),
      }),
      structuredOutputSchema: LocationOutput,
      replay: "safe",
      cancel: async (_args, api) => {
        const session = store.sessions.sessionByConversation(treeId, String(api.conversationId));
        if (!session) return;
        const row = store.locationRequests.forTask(session.id, String(api.taskId));
        if (row && row.status === "pending") {
          store.locationRequests.resolve(session.id, row.id, {
            status: "cancelled",
            error: "The run was cancelled.",
          });
        }
      },
      execute: async (args, api) => {
        const session = store.sessions.sessionByConversation(treeId, String(api.conversationId));
        if (!session) return fail("This session is no longer available.");
        if (session.origin === "trigger" || session.trigger_id) {
          return fail("Device location is not available in trigger runs.");
        }
        const taskId = String(api.taskId);
        let row = store.locationRequests.forTask(session.id, taskId);
        if (!row) {
          const run = store.runs.nonTerminal(session.id)[0] ?? null;
          const purpose = String(args.purpose ?? "").trim() || "Share your current location.";
          const precision = args.precision === "coarse" ? "coarse" : "fine";
          row = location.createRequest({
            session,
            runId: run?.id ?? null,
            callId: typeof api.callId === "string" ? api.callId : null,
            taskId,
            purpose,
            precision,
          });
        }

        if (row.status === "pending") {
          const remaining = row.expires_at - store.clock.now();
          if (remaining <= 0) {
            row = store.locationRequests.expire(row.id) ?? row;
          } else {
            return {
              kind: "sleep" as const,
              checkpoint: { requestId: row.id },
              signals: [LocationWake.key(row.id)],
              until: api.now() + remaining,
            };
          }
        }

        if (row.status === "resolved") {
          const point = parseLocationJson(row.location_json);
          if (!point) return fail("The location fix could not be read.");
          return {
            output: [{ type: "text" as const, text: JSON.stringify(point) }],
            structuredOutput: toJson(point),
          };
        }
        if (row.status === "denied") {
          return fail(row.error ?? "The user declined to share their location.");
        }
        return fail(row.error ?? "Could not get device location (request timed out or was cancelled).");
      },
    },
  );

  return defineExtension({
    name: "location",
    namespace: { name: "location", description: "Request the user's current device location when needed." },
    tools: [getLocation],
  });
}
