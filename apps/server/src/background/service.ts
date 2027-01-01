import { GLOBAL_STREAM } from "../store/events.ts";
import type { AppStore } from "../store/store.ts";
import { classifyError, type Logger } from "../util/log.ts";

export interface LifecycleEvent {
  id: string;
  kind: "run.completed" | "session.deleting" | "session.deleted";
  session_id: string;
  agent_id: string;
  run_id: string | null;
  cut_entry_id: string | null;
  input_entry_id: string | null;
  eligible: number;
  provider: string | null;
  model: string | null;
  created_at: number;
}
export interface BackgroundJob {
  id: string;
  kind: string;
  dedupe: string;
  session_id: string | null;
  agent_id: string;
  payload: string;
  status: string;
  attempt: number;
  fence: number;
  lease_until: number | null;
  retry_at: number;
  created_at: number;
  finished_at: number | null;
  diagnostic: string | null;
  result: string | null;
}
export interface TaskOutcome {
  status: "succeeded" | "no_changes" | "skipped";
  result?: unknown;
}
export interface TaskContext {
  signal: AbortSignal;
  /** Must be called in the same transaction as any feature side effect. */
  assertLive(): void;
  complete(outcome: TaskOutcome): void;
}
/**
 * A task attempt that failed for a reason worth showing: `code` is a stable name, `detail` one short, secret-free line.
 * `outage` says the model could not be reached or was busy: trying again in seconds would not help, but later may.
 */
export class TaskFailure extends Error {
  readonly detail: string | undefined;
  readonly outage: boolean;
  constructor(code: string, detail?: string, outage = false) {
    super(code);
    this.detail = detail;
    this.outage = outage;
  }
}
/** Tries before a task gives up, seconds apart, when the failure is its own. */
const ATTEMPTS = 3;
const MINUTE = 60_000;
/** How long a task waits after each failure in a row that was an outage: the last try is about 22 hours after the first. */
export const OUTAGE_DELAYS_MS: readonly number[] = [1, 5, 15, 60, 180, 360, 720].map((minutes) => minutes * MINUTE);
export interface TaskOptions {
  /** Called in the transaction that marks the task failed, once its tries are used up. */
  onGiveUp?(job: BackgroundJob, diagnostic: string): void;
}
/** Waits between the tries of a chat event whose subscriber throws; after the last one it is set aside, visibly. */
export const EVENT_WAITS_MS: readonly number[] = [0, 1_000, 10_000, 60_000, 300_000];
/** The task a chat event that was set aside becomes: failed from the start, so it shows why and Retry delivers it. */
export const EVENT_TASK = "chat.event";
const DAY = 86_400_000;
const codeOf = (error: unknown, fallback: string): string =>
  error instanceof Error && /^[A-Z_]{1,64}$/.test(error.message) ? error.message : fallback;

export type TaskHandler = (job: BackgroundJob, context: TaskContext) => Promise<TaskOutcome>;

/** One executor for registered background work. Delivery acknowledges only committed handler effects. */
export class BackgroundTaskService {
  readonly subscribers = new Map<string, (event: LifecycleEvent) => void>();
  readonly handlers = new Map<string, TaskHandler>();
  readonly #options = new Map<string, TaskOptions>();
  readonly active = new Map<string, { abort: AbortController; promise: Promise<void>; fence: number }>();
  #timer: ReturnType<typeof setInterval> | undefined;
  #stopped = true;
  /** The last tick failed: logged once, not four times a second. */
  #tickFailed = false;
  readonly store: AppStore;
  readonly #log: Logger | undefined;
  /** Events a subscriber threw on, by subscriber and event, until one works or is set aside. */
  readonly #failing = new Map<string, { tries: number; until: number }>();
  /** By subscriber: every event up to this `seq` has been delivered to it. */
  readonly #delivered = new Map<string, number>();
  constructor(store: AppStore, log?: Logger) {
    this.store = store;
    this.#log = log;
    this.register(EVENT_TASK, (job, task) => this.#redeliver(job, task));
  }
  subscribe(id: string, handler: (event: LifecycleEvent) => void): void {
    if (this.subscribers.has(id)) throw new Error("DUPLICATE_SUBSCRIBER");
    this.subscribers.set(id, handler);
  }
  register(kind: string, handler: TaskHandler, options: TaskOptions = {}): void {
    if (this.handlers.has(kind)) throw new Error("DUPLICATE_TASK_KIND");
    this.handlers.set(kind, handler);
    this.#options.set(kind, options);
  }
  enqueue(input: { kind: string; dedupe: string; sessionId: string; agentId: string; payload: unknown }): string {
    const existing = this.store.db.get<{ id: string }>("SELECT id FROM background_jobs WHERE dedupe = ?", input.dedupe);
    if (existing) return existing.id;
    const id = `bg_${crypto.randomUUID()}`;
    this.store.db.run(
      "INSERT INTO background_jobs(id,kind,dedupe,session_id,agent_id,payload,created_at) VALUES(?,?,?,?,?,?,?)",
      id,
      input.kind,
      input.dedupe,
      input.sessionId,
      input.agentId,
      JSON.stringify(input.payload),
      this.store.clock.now(),
    );
    this.store.events.append(GLOBAL_STREAM, { type: "background.changed" });
    return id;
  }
  start(): void {
    if (!this.#stopped) return;
    this.#stopped = false;
    this.#timedTick();
    this.#timer = setInterval(() => this.#timedTick(), 250);
    this.#timer.unref?.();
  }
  /** A tick nobody waits for: a write that fails (a full disk) must not end the process. The next tick tries again. */
  #timedTick(): void {
    try {
      this.tick();
      this.#tickFailed = false;
    } catch (error) {
      if (!this.#tickFailed) this.#log?.error("background.tick_failed", classifyError(error));
      this.#tickFailed = true;
    }
  }
  tick(): void {
    if (this.#stopped) return;
    const { db, clock } = this.store;
    // A deletion fence is checked on every tick and again atomically at every feature commit.
    for (const [id, active] of this.active) {
      const job = db.get<BackgroundJob>("SELECT * FROM background_jobs WHERE id = ?", id);
      if (
        !job ||
        job.fence !== active.fence ||
        job.status === "cancelled" ||
        !job.session_id ||
        !this.store.sessions.getSessionRow(job.session_id)
      )
        active.abort.abort();
      else if (job.status === "running")
        db.run(
          "UPDATE background_jobs SET lease_until = ? WHERE id = ? AND fence = ?",
          clock.now() + 120_000,
          id,
          job.fence,
        );
    }
    db.run(
      "UPDATE background_jobs SET status='queued', fence=fence+1, lease_until=NULL WHERE status='running' AND lease_until < ?",
      clock.now(),
    );
    for (const [handler, consume] of this.subscribers) {
      // Events of one chat are taken in order: while one waits for its next try, the later ones of that chat wait too.
      const waiting = new Set<string>();
      const events = db.all<LifecycleEvent>(
        "SELECT e.* FROM lifecycle_outbox e WHERE e.seq>? AND NOT EXISTS(SELECT 1 FROM lifecycle_deliveries d WHERE d.event_id=e.id AND d.handler=?) ORDER BY e.created_at,e.seq LIMIT 100",
        this.#delivered.get(handler) ?? 0,
        handler,
      );
      // Nothing waits: later ticks look only at events that come after these, not at every reply there ever was.
      if (events.length === 0)
        this.#delivered.set(
          handler,
          db.get<{ n: number }>("SELECT COALESCE(MAX(seq),0) AS n FROM lifecycle_outbox")!.n,
        );
      for (const event of events) {
        if (waiting.has(event.session_id)) continue;
        const key = `${handler} ${event.id}`;
        if ((this.#failing.get(key)?.until ?? 0) > clock.now()) {
          waiting.add(event.session_id);
          continue;
        }
        try {
          this.store.tx(() => {
            consume(event);
            db.run("INSERT OR IGNORE INTO lifecycle_deliveries(event_id,handler) VALUES(?,?)", event.id, handler);
          });
          this.#failing.delete(key);
        } catch (error) {
          if (!this.#eventFailed(key, handler, event, error)) waiting.add(event.session_id);
        }
      }
    }
    if (this.active.size >= 2 || !this.handlers.size) return;
    const kinds = [...this.handlers.keys()];
    // One task of a kind at a time per chat, oldest first, so one waiting for its next try holds the later ones. One that
    // gave up does not: it stays in Background Activity, and Retry puts it back at the front.
    const jobs = db.all<BackgroundJob>(
      `SELECT * FROM background_jobs j WHERE status='queued' AND kind IN (${kinds.map(() => "?").join(",")}) AND retry_at<=? AND NOT EXISTS(SELECT 1 FROM background_jobs other WHERE other.session_id=j.session_id AND other.kind=j.kind AND (other.status='running' OR (other.status='queued' AND other.rowid<j.rowid))) ORDER BY created_at,rowid LIMIT ?`,
      ...kinds,
      clock.now(),
      2 - this.active.size,
    );
    for (const job of jobs) {
      const handler = this.handlers.get(job.kind);
      if (!handler || this.active.has(job.id)) continue;
      const claimed = this.store.tx(() => {
        const changed = db.run(
          "UPDATE background_jobs SET status='running',attempt=attempt+1,fence=fence+1,lease_until=? WHERE id=? AND status='queued'",
          clock.now() + 120_000,
          job.id,
        ).changes;
        if (!changed) return undefined;
        const row = db.get<BackgroundJob>("SELECT * FROM background_jobs WHERE id=?", job.id)!;
        db.run(
          "INSERT INTO background_attempts(job_id,attempt,started_at) VALUES(?,?,?)",
          row.id,
          row.attempt,
          clock.now(),
        );
        this.store.events.append(GLOBAL_STREAM, { type: "background.changed" });
        return row;
      });
      if (!claimed) continue;
      const abort = new AbortController();
      const promise = this.#execute(claimed, handler, abort)
        // The outcome could not be written down. The job still reads as running, so it is queued again when its lease ends.
        .catch((error: unknown) =>
          this.#log?.error("background.outcome_failed", { jobId: job.id, ...classifyError(error) }),
        )
        .finally(() => this.active.delete(job.id));
      this.active.set(job.id, { abort, promise, fence: claimed.fence });
    }
  }
  /** Notes a failed delivery; true once the event was set aside, so the chat's later events go on. */
  #eventFailed(key: string, handler: string, event: LifecycleEvent, error: unknown): boolean {
    const { db, clock } = this.store;
    const tries = (this.#failing.get(key)?.tries ?? 0) + 1;
    const code = codeOf(error, "EVENT_FAILED");
    this.#log?.error("background.event_failed", {
      eventId: event.id,
      kind: event.kind,
      handler,
      tries,
      error: error instanceof Error ? error.name : "error",
    });
    const wait = EVENT_WAITS_MS[tries - 1];
    this.#failing.set(key, { tries, until: clock.now() + (wait ?? EVENT_WAITS_MS.at(-1)!) });
    if (wait !== undefined) return false;
    try {
      this.store.tx(() => {
        db.run("INSERT OR IGNORE INTO lifecycle_deliveries(event_id,handler) VALUES(?,?)", event.id, handler);
        const session = this.store.sessions.getSessionRow(event.session_id);
        // A chat that is gone has nothing left to deliver to.
        if (!session) return;
        db.run(
          "INSERT OR IGNORE INTO background_jobs(id,kind,dedupe,session_id,agent_id,payload,status,created_at,finished_at,diagnostic) VALUES(?,?,?,?,?,?,'failed',?,?,?)",
          `bg_${crypto.randomUUID()}`,
          EVENT_TASK,
          `${EVENT_TASK}:${key}`,
          event.session_id,
          event.agent_id,
          JSON.stringify({ handler, eventId: event.id }),
          event.created_at,
          clock.now(),
          code,
        );
        this.store.events.append(GLOBAL_STREAM, { type: "background.changed" });
        this.store.queueNotify({
          event: "system_problem",
          sessionId: "",
          title: "Rei could not process a finished reply",
          body: `A background step after a reply in "${session.title}" kept failing, so Rei went on without it. The chat is not affected. Retry it in Background Activity.`,
          dedupe: `chat_event:${Math.floor(clock.now() / DAY)}`,
        });
      });
    } catch (cause) {
      this.#log?.error("background.set_aside_failed", {
        eventId: event.id,
        handler,
        error: cause instanceof Error ? cause.name : "error",
      });
      return false;
    }
    this.#failing.delete(key);
    return true;
  }
  /** Retry on an event that was set aside: its subscriber gets it again. */
  async #redeliver(job: BackgroundJob, task: TaskContext): Promise<TaskOutcome> {
    const { handler, eventId } = JSON.parse(job.payload) as { handler?: string; eventId?: string };
    const consume = this.subscribers.get(handler ?? "");
    const event = this.store.db.get<LifecycleEvent>("SELECT * FROM lifecycle_outbox WHERE id=?", eventId ?? "");
    if (!consume || !event) return { status: "skipped", result: { reason: "EVENT_GONE" } };
    this.store.tx(() => {
      task.assertLive();
      consume(event);
      task.complete({ status: "succeeded" });
    });
    return { status: "succeeded" };
  }
  async #execute(job: BackgroundJob, handler: TaskHandler, abort: AbortController): Promise<void> {
    const { db, clock } = this.store;
    const assertLive = () => {
      if (
        abort.signal.aborted ||
        !job.session_id ||
        !this.store.sessions.getSessionRow(job.session_id) ||
        !db.get("SELECT 1 FROM background_jobs WHERE id=? AND fence=? AND status='running'", job.id, job.fence)
      )
        throw new Error("CANCELLED");
    };
    const complete = (outcome: TaskOutcome) =>
      this.store.tx(() => {
        assertLive();
        db.run(
          "UPDATE background_jobs SET status=?,result=?,finished_at=?,lease_until=NULL,diagnostic=NULL WHERE id=? AND fence=?",
          outcome.status,
          JSON.stringify(outcome.result ?? null),
          clock.now(),
          job.id,
          job.fence,
        );
        db.run(
          "UPDATE background_attempts SET finished_at=?,outcome=? WHERE job_id=? AND attempt=?",
          clock.now(),
          outcome.status,
          job.id,
          job.attempt,
        );
        this.store.events.append(GLOBAL_STREAM, { type: "background.changed" });
      });
    try {
      assertLive();
      const result = await handler(job, { signal: abort.signal, assertLive, complete });
      if (db.get<{ status: string }>("SELECT status FROM background_jobs WHERE id=?", job.id)?.status === "running")
        complete(result);
    } catch (error) {
      this.store.tx(() => {
        const current = db.get<{ status: string; fence: number }>(
          "SELECT status,fence FROM background_jobs WHERE id=?",
          job.id,
        );
        if (!current || current.fence !== job.fence || current.status !== "running") {
          db.run(
            "UPDATE background_attempts SET finished_at=COALESCE(finished_at,?),outcome=COALESCE(outcome,?) WHERE job_id=? AND attempt=?",
            clock.now(),
            current?.status === "cancelled" ? "cancelled" : "interrupted",
            job.id,
            job.attempt,
          );
          return;
        }
        const cancelled = abort.signal.aborted || !job.session_id || !this.store.sessions.getSessionRow(job.session_id);
        const wait = this.#nextWait(job, error instanceof TaskFailure && error.outage);
        const status = this.#stopped
          ? "queued"
          : cancelled
            ? "cancelled"
            : wait.delay === undefined
              ? "failed"
              : "queued";
        const code = codeOf(error, "ATTEMPT_FAILED");
        const diagnostic =
          error instanceof TaskFailure && error.detail
            ? `${code}: ${error.detail.replace(/\s+/g, " ").slice(0, 300)}`
            : code;
        db.run(
          "UPDATE background_jobs SET status=?,diagnostic=?,retry_at=?,lease_until=NULL,finished_at=? WHERE id=? AND fence=? AND status='running'",
          status,
          cancelled ? "CANCELLED" : diagnostic,
          clock.now() + (this.#stopped ? 0 : (wait.delay ?? 0)),
          status === "queued" ? null : clock.now(),
          job.id,
          job.fence,
        );
        db.run(
          "UPDATE background_attempts SET finished_at=?,outcome=? WHERE job_id=? AND attempt=?",
          clock.now(),
          this.#stopped ? "interrupted" : status === "queued" ? wait.outcome : status,
          job.id,
          job.attempt,
        );
        if (status === "failed") this.#options.get(job.kind)?.onGiveUp?.(job, diagnostic);
        this.store.events.append(GLOBAL_STREAM, { type: "background.changed" });
      });
    }
  }
  /**
   * How long a failed attempt waits for the next one; no delay means its tries are used up. Outages and the task's own
   * failures are counted apart, so a long outage does not use up the tries of a review that then fails once. Both start
   * again after the task gave up and Retry was pressed.
   */
  #nextWait(job: BackgroundJob, outage: boolean): { delay: number | undefined; outcome: "waiting" | "queued" } {
    const outcome = outage ? "waiting" : "queued";
    const before = this.store.db.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM background_attempts WHERE job_id=? AND outcome=? AND attempt>COALESCE((SELECT MAX(attempt) FROM background_attempts WHERE job_id=? AND outcome='failed'),0)",
      job.id,
      outcome,
      job.id,
    )!.n;
    if (outage) return { delay: OUTAGE_DELAYS_MS[before], outcome };
    return { delay: before + 1 < ATTEMPTS ? 1000 * 2 ** (before + 1) : undefined, outcome };
  }
  retry(id: string): boolean {
    return (
      this.store.db.run(
        "UPDATE background_jobs SET status='queued',retry_at=0,diagnostic=NULL WHERE id=? AND status='failed' AND session_id IN (SELECT id FROM sessions WHERE deleted_at IS NULL AND status<>'deleting')",
        id,
      ).changes > 0
    );
  }
  async stop(): Promise<void> {
    this.#stopped = true;
    clearInterval(this.#timer);
    for (const active of this.active.values()) active.abort.abort();
    await Promise.allSettled([...this.active.values()].map((a) => a.promise));
  }
}
