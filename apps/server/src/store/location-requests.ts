// Device location requests: one row per parked `get_location` tool call. Rows are the durable record; every change
// emits `location_request.upserted` on the global stream in the same transaction so open clients stay in sync.
import type { LocationPoint, LocationPrecision, LocationRequest, LocationRequestStatus } from "@rei/protocol";
import { HttpError, notFound } from "../util/errors.ts";
import { newId } from "../util/ids.ts";
import { GLOBAL_STREAM } from "./events.ts";
import type { AppStore } from "./store.ts";

export interface LocationRequestRow {
  seq: number;
  id: string;
  session_id: string;
  run_id: string | null;
  call_id: string | null;
  task_id: string | null;
  purpose: string;
  precision: string;
  auto_fulfill: number;
  status: string;
  location_json: string | null;
  error: string | null;
  created_at: number;
  resolved_at: number | null;
  expires_at: number;
}

export const LOCATION_REQUEST_TTL_MS = 15 * 60_000;

export const toLocationRequest = (r: LocationRequestRow): LocationRequest => ({
  id: r.id,
  sessionId: r.session_id,
  runId: r.run_id,
  callId: r.call_id,
  purpose: r.purpose,
  precision: r.precision as LocationPrecision,
  autoFulfill: r.auto_fulfill === 1,
  status: r.status as LocationRequestStatus,
  createdAt: r.created_at,
  resolvedAt: r.resolved_at,
});

export function parseLocationJson(raw: string | null): LocationPoint | undefined {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as LocationPoint;
  } catch {
    return undefined;
  }
}

/** The spans one run's `get_location` calls waited for a person/client, as [created, resolved] pairs. */
export function locationRequestWaitSpans(db: AppStore["db"], runId: string): [number, number][] {
  return db
    .all<{ asked: number; resolved: number }>(
      `SELECT created_at AS asked, resolved_at AS resolved
       FROM location_requests
       WHERE run_id = ? AND resolved_at IS NOT NULL`,
      runId,
    )
    .map(({ asked, resolved }) => [asked, resolved]);
}

export class LocationRequestStore {
  readonly app: AppStore;

  constructor(app: AppStore) {
    this.app = app;
  }

  get #db() {
    return this.app.db;
  }

  get #now(): number {
    return this.app.clock.now();
  }

  #emit(row: LocationRequestRow): void {
    this.app.events.append(GLOBAL_STREAM, {
      type: "location_request.upserted",
      request: toLocationRequest(row),
    });
  }

  row(id: string): LocationRequestRow | undefined {
    return this.#db.get<LocationRequestRow>("SELECT * FROM location_requests WHERE id = ?", id);
  }

  get(id: string): LocationRequest | undefined {
    const r = this.row(id);
    return r ? toLocationRequest(r) : undefined;
  }

  forTask(sessionId: string, taskId: string): LocationRequestRow | undefined {
    return this.#db.get<LocationRequestRow>(
      "SELECT * FROM location_requests WHERE session_id = ? AND task_id = ? ORDER BY seq DESC LIMIT 1",
      sessionId,
      taskId,
    );
  }

  listPending(): LocationRequest[] {
    return this.#db
      .all<LocationRequestRow>(
        `SELECT lr.* FROM location_requests lr
         JOIN sessions s ON s.id = lr.session_id
         WHERE lr.status = 'pending' AND s.deleted_at IS NULL
         ORDER BY lr.seq`,
      )
      .map(toLocationRequest);
  }

  pendingForSession(sessionId: string): LocationRequestRow[] {
    return this.#db.all<LocationRequestRow>(
      "SELECT * FROM location_requests WHERE session_id = ? AND status = 'pending' ORDER BY seq",
      sessionId,
    );
  }

  create(input: {
    sessionId: string;
    runId: string | null;
    callId: string | null;
    taskId: string | null;
    purpose: string;
    precision: LocationPrecision;
    autoFulfill: boolean;
    ttlMs?: number;
  }): LocationRequestRow {
    return this.app.tx(() => {
      const now = this.#now;
      const id = newId("loc", now);
      const expiresAt = now + (input.ttlMs ?? LOCATION_REQUEST_TTL_MS);
      this.#db.run(
        `INSERT INTO location_requests (
          id, session_id, run_id, call_id, task_id, purpose, precision,
          auto_fulfill, status, location_json, error, created_at, resolved_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, ?, NULL, ?)`,
        id,
        input.sessionId,
        input.runId,
        input.callId,
        input.taskId,
        input.purpose,
        input.precision,
        input.autoFulfill ? 1 : 0,
        now,
        expiresAt,
      );
      const created = this.row(id)!;
      this.#emit(created);
      return created;
    });
  }

  resolve(
    sessionId: string,
    requestId: string,
    update:
      | { status: "resolved"; location: LocationPoint }
      | { status: "denied" | "expired" | "cancelled"; error?: string },
  ): LocationRequestRow {
    return this.app.tx(() => {
      const existing = this.row(requestId);
      if (!existing || existing.session_id !== sessionId) throw notFound("That location request does not exist.");
      if (existing.status !== "pending") {
        throw new HttpError(409, "already_resolved", "That location request has already been answered.");
      }
      const now = this.#now;
      if (update.status === "resolved") {
        this.#db.run(
          "UPDATE location_requests SET status = 'resolved', location_json = ?, error = NULL, resolved_at = ? WHERE id = ?",
          JSON.stringify(update.location),
          now,
          requestId,
        );
      } else {
        this.#db.run(
          "UPDATE location_requests SET status = ?, error = ?, resolved_at = ? WHERE id = ?",
          update.status,
          update.error ?? null,
          now,
          requestId,
        );
      }
      const updated = this.row(requestId)!;
      this.app.dropPendingNotify("approval", `location:${requestId}`);
      this.#emit(updated);
      return updated;
    });
  }

  expire(requestId: string, error = "Location request timed out."): LocationRequestRow | undefined {
    return this.app.tx(() => {
      const existing = this.row(requestId);
      if (existing?.status !== "pending") return existing;
      const now = this.#now;
      this.#db.run(
        "UPDATE location_requests SET status = 'expired', error = ?, resolved_at = ? WHERE id = ?",
        error,
        now,
        requestId,
      );
      const updated = this.row(requestId)!;
      this.app.dropPendingNotify("approval", `location:${requestId}`);
      this.#emit(updated);
      return updated;
    });
  }

  cancelPendingForSession(sessionId: string, runId?: string): LocationRequestRow[] {
    return this.app.tx(() => {
      const rows = runId
        ? this.#db.all<LocationRequestRow>(
            "SELECT * FROM location_requests WHERE session_id = ? AND run_id = ? AND status = 'pending' ORDER BY seq",
            sessionId,
            runId,
          )
        : this.pendingForSession(sessionId);
      if (!rows.length) return [];
      const now = this.#now;
      for (const row of rows) {
        this.#db.run(
          "UPDATE location_requests SET status = 'cancelled', error = 'The run was cancelled.', resolved_at = ? WHERE id = ?",
          now,
          row.id,
        );
        this.app.dropPendingNotify("approval", `location:${row.id}`);
        this.#emit(this.row(row.id)!);
      }
      return rows;
    });
  }
}
