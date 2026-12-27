// Coordinates device location requests across SQLite, chat grants, session taint, notifications, and Pi wakes.
import type { LocationPoint, LocationPrecision, LocationRequest, ResolveLocationRequest } from "@rei/protocol";
import { createSignalTask, LocationWake, type SignalTask } from "../pi/signals.ts";
import { context, type TreeManager } from "../pi/trees.ts";
import { canonicalProfile } from "../policy/decision.ts";
import type { ApprovalStore } from "../store/approvals.ts";
import { LOCATION_REQUEST_TTL_MS, type LocationRequestRow, toLocationRequest } from "../store/location-requests.ts";
import type { AppStore, SessionRow } from "../store/store.ts";
import { badRequest, notFound } from "../util/errors.ts";
import type { Logger } from "../util/log.ts";

export const LOCATION_CONNECTOR = "device";
export const LOCATION_OPERATION = "location";

/** Validates a LocationPoint received from a client. Throws 400 `bad_location` if invalid. */
export function validateLocationPoint(raw: LocationPoint | undefined): LocationPoint {
  if (!raw) throw badRequest("bad_location", "Location coordinates are required when sharing location.");
  const { latitude, longitude, accuracyMeters, capturedAt, precision } = raw;
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90) {
    throw badRequest("bad_location", "Latitude must be between -90 and 90.");
  }
  if (!Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
    throw badRequest("bad_location", "Longitude must be between -180 and 180.");
  }
  if (!Number.isFinite(accuracyMeters) || accuracyMeters < 0) {
    throw badRequest("bad_location", "Accuracy must be a non-negative number.");
  }
  if (!Number.isFinite(capturedAt) || capturedAt < 0) {
    throw badRequest("bad_location", "capturedAt must be a non-negative timestamp.");
  }
  if (precision !== "coarse" && precision !== "fine") {
    throw badRequest("bad_location", 'Precision must be "coarse" or "fine".');
  }
  return {
    latitude,
    longitude,
    accuracyMeters,
    capturedAt: Math.trunc(capturedAt),
    precision,
  };
}

/** Formats a user-attached location block for the model's prepared input. */
export function formatLocationModelBlock(loc: LocationPoint): string {
  const lat = loc.latitude.toFixed(loc.precision === "coarse" ? 2 : 6);
  const lon = loc.longitude.toFixed(loc.precision === "coarse" ? 2 : 6);
  const accuracy = Math.round(loc.accuracyMeters);
  return `[User location: latitude=${lat}, longitude=${lon}, accuracy=${accuracy}m, precision=${loc.precision}, capturedAt=${new Date(loc.capturedAt).toISOString()}]`;
}

export class LocationService {
  readonly #store: AppStore;
  readonly #approvals: ApprovalStore;
  readonly #trees: TreeManager;
  readonly #log: Logger;
  readonly #signal: SignalTask;

  constructor(deps: { store: AppStore; approvals: ApprovalStore; trees: TreeManager; log: Logger }) {
    this.#store = deps.store;
    this.#approvals = deps.approvals;
    this.#trees = deps.trees;
    this.#log = deps.log;
    this.#signal = createSignalTask(deps.trees, deps.log);
  }

  /** True when the session already allows foreground auto-fulfillment (chat grant or YOLO profile). */
  canAutoFulfill(session: SessionRow): boolean {
    if (canonicalProfile(session.profile) === "yolo") return true;
    return Boolean(
      this.#approvals.findGrant({
        connector: LOCATION_CONNECTOR,
        operation: LOCATION_OPERATION,
        destination: null,
        sessionId: session.id,
        agentId: session.agent_id,
        sessionOnly: true,
      }),
    );
  }

  createRequest(input: {
    session: SessionRow;
    runId: string | null;
    callId: string | null;
    taskId: string;
    purpose: string;
    precision: LocationPrecision;
    ttlMs?: number;
  }): LocationRequestRow {
    const autoFulfill = this.canAutoFulfill(input.session);
    const row = this.#store.locationRequests.create({
      sessionId: input.session.id,
      runId: input.runId,
      callId: input.callId,
      taskId: input.taskId,
      purpose: input.purpose,
      precision: input.precision,
      autoFulfill,
      ttlMs: input.ttlMs ?? LOCATION_REQUEST_TTL_MS,
    });
    if (!autoFulfill) {
      this.#store.queueNotify({
        event: "approval",
        sessionId: input.session.id,
        title: "Location requested",
        body: input.purpose || "An agent is asking for your location.",
        dedupe: `location:${row.id}`,
      });
    }
    return row;
  }

  async resolve(sessionId: string, requestId: string, body: ResolveLocationRequest): Promise<LocationRequest> {
    const session = this.#store.sessions.getSessionRow(sessionId);
    if (!session) throw notFound("That session does not exist.");
    let updated: LocationRequestRow;
    if (body.decision === "deny") {
      updated = this.#store.locationRequests.resolve(sessionId, requestId, {
        status: "denied",
        error: body.error?.trim() || "The user declined to share their location.",
      });
    } else {
      const location = validateLocationPoint(body.location);
      updated = this.#store.tx(() => {
        const row = this.#store.locationRequests.resolve(sessionId, requestId, {
          status: "resolved",
          location,
        });
        if (body.decision === "allow_chat") {
          this.#approvals.grantSession({
            connector: LOCATION_CONNECTOR,
            operation: LOCATION_OPERATION,
            destination: null,
            sessionId: session.id,
            agentId: session.agent_id,
            approvalId: row.id,
          });
        }
        this.#store.sessions.addTaint(session.id, ["private"]);
        return row;
      });
    }
    if (updated.task_id) {
      const outcome = await this.#signal(session.tree_id, updated.task_id, LocationWake, updated.id, context, {
        open: true,
      });
      if (outcome !== "ok" && outcome !== "ended") {
        this.#log.warn("location.wake_failed", { requestId: updated.id, sessionId, outcome });
      }
    }
    return toLocationRequest(updated);
  }

  async cancelPending(sessionId: string, runId?: string): Promise<void> {
    const session = this.#store.sessions.getSessionRowAny(sessionId);
    const cancelled = this.#store.locationRequests.cancelPendingForSession(sessionId, runId);
    if (!session || !cancelled.length) return;
    for (const row of cancelled) {
      if (!row.task_id) continue;
      await this.#signal(session.tree_id, row.task_id, LocationWake, row.id, context, { open: false });
    }
  }

  async cancelPendingForSessions(sessionIds: readonly string[]): Promise<void> {
    for (const id of sessionIds) {
      await this.cancelPending(id);
    }
  }
}
