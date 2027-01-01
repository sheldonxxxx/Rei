import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { EntryId, Extension } from "@earendil-works/pi-durable";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { lit, obj } from "@earendil-works/pi-schema";
import type { TaintLabel } from "@rei/protocol";
import {
  type BackgroundJob,
  type BackgroundTaskService,
  type LifecycleEvent,
  type TaskContext,
  TaskFailure,
  type TaskOutcome,
} from "../background/service.ts";
import type { BlobStore } from "../blobs/blob-store.ts";
import { isInputData } from "../conversation/ledger.ts";
import { MODEL_ONLY } from "../pi/callers.ts";
import { modelErrorMessage, TRANSIENT_MODEL_ERRORS } from "../pi/errors.ts";
import { instrumentModels } from "../pi/instrument.ts";
import type { ModelRuntime } from "../pi/models.ts";
import { executePrivateFork, type PrivateSnapshots } from "../pi/private-execution.ts";
import type { StepRecorder } from "../pi/steps.ts";
import type { PiStorageOpener } from "../pi/types.ts";
import { canonicalProfile } from "../policy/decision.ts";
import type { AppStore, SessionRow } from "../store/store.ts";
import type { MemoryLines } from "./lines.ts";
import { REVIEW_RULES } from "./review-rules.ts";
import { UPDATE_MEMORY_TOOL } from "./review-tool.ts";
import type { ReviewAuthority, ReviewSource } from "./review-types.ts";

interface SourceRow {
  seq: number;
  session_id: string;
  agent_id: string;
  run_id: string;
  message_id: string;
  entry_id: string;
  cut_entry_id: string;
  provider: string | null;
  model: string | null;
  created_at: number;
  job_id: string | null;
}
interface Deps {
  store: AppStore;
  lines: MemoryLines;
  background: BackgroundTaskService;
  runtime: ModelRuntime;
  recorder: StepRecorder;
  snapshots: PrivateSnapshots;
  openStorage: PiStorageOpener;
  blobs: BlobStore;
  policy(authorize: (conversation: string, tool: string) => boolean): Extension;
  gatewayUrl?: string | undefined;
  fetchImpl?: typeof fetch | undefined;
}
const INSTRUCTIONS = [
  "Privately review inherited conversation for durable, useful User Memory and this agent's Agent Memory.",
  "No new memory is expected unless supported by new first-party user evidence in the supplied review window. Earlier conversation and current memory only help interpret and deduplicate.",
  "When laterReviewed is true, the conversation goes on past the review window and its later messages were already reviewed. Where a later message changes, corrects or takes back something in the window, the later message wins: do not save or restore the older fact.",
  "A source with corrected: true was said before the user changed memory by hand (corrections lists what a line said and what it says now, null when it was removed). The change wins: never cite that source, and use it only to understand the others.",
  REVIEW_RULES,
  "Either call finish_review with outcome no_changes, or call update_memory once with an atomic nonempty batch. Invalid batches may be repaired. Text alone is not completion.",
].join("\n");

const DAY = 86_400_000;
/** A review is in no hurry, so it also waits out a model that is slow to start and a subscription's usage window. */
const isOutage = (code: string) =>
  TRANSIENT_MODEL_ERRORS.has(code) || code === "provider_slow_start" || code === "usage_limit";
const requiresMemoryApproval = (session: Pick<SessionRow, "profile" | "taint">): boolean =>
  canonicalProfile(session.profile) === "strict" && (JSON.parse(session.taint) as TaintLabel[]).includes("external");

class NoVisibleSources extends Error {}
/** The user changed memory by hand after everything in the window was said: there is nothing left to learn from it. */
class AllCorrected extends Error {}

export class BackgroundMemoryReview {
  readonly #d: Deps;
  constructor(deps: Deps) {
    this.#d = deps;
    deps.background.subscribe("memory.review.eligibility", (event) => this.#consume(event));
    deps.background.register("memory.review", (job, task) => this.#review(job, task), {
      onGiveUp: (job, diagnostic) => this.#gaveUp(job, diagnostic),
    });
  }
  enabled(): boolean {
    return this.#d.store.metaGet("memory_extraction") === "1";
  }
  everyNTurns(): number {
    return Number(this.#d.store.metaGet("memory_review_every") ?? 5);
  }
  setEveryNTurns(value: number): void {
    if (!Number.isInteger(value) || value < 2 || value > 100) throw new Error("INVALID_CADENCE");
    this.#d.store.tx(() => {
      this.#d.store.metaSet("memory_review_every", String(value));
      this.#scheduleAll();
    });
  }
  setEnabled(on: boolean): void {
    if (on === this.enabled()) return;
    const { store, background } = this.#d;
    store.tx(() => {
      store.metaSet("memory_extraction", on ? "1" : "0");
      store.metaSet("background_review_started_at", String(store.clock.now()));
      store.metaSet(
        "background_review_start_event",
        String(store.db.get<{ n: number }>("SELECT COALESCE(MAX(seq),0) AS n FROM lifecycle_outbox")!.n),
      );
      if (!on) {
        store.db.run(
          "UPDATE background_jobs SET status='cancelled',fence=fence+1,diagnostic='DISABLED',finished_at=? WHERE kind='memory.review' AND status IN ('queued','running','failed')",
          store.clock.now(),
        );
        store.db.run("UPDATE memory_review_sources SET job_id='retired' WHERE job_id IS NULL");
      }
    });
    if (!on)
      for (const [id, active] of background.active)
        if (store.db.get<{ kind: string }>("SELECT kind FROM background_jobs WHERE id=?", id)?.kind === "memory.review")
          active.abort.abort();
  }
  async start(): Promise<void> {
    const { store } = this.#d;
    await this.#d.snapshots.sweep();
    if (store.metaGet("background_review_started_at") === undefined) {
      store.tx(() => {
        store.metaSet("background_review_started_at", String(store.clock.now()));
        store.metaSet(
          "background_review_start_event",
          String(store.db.get<{ n: number }>("SELECT COALESCE(MAX(seq),0) AS n FROM lifecycle_outbox")!.n),
        );
      });
    }
    this.#scheduleAll();
  }
  async stop(): Promise<void> {
    /* Shared executor owns shutdown. */
  }
  async settle(): Promise<void> {
    await Promise.allSettled([...this.#d.background.active.values()].map((a) => a.promise));
  }
  #consume(event: LifecycleEvent): void {
    const { store } = this.#d;
    const eventPosition =
      store.db.get<{ seq: number }>("SELECT seq FROM lifecycle_outbox WHERE id=?", event.id)?.seq ?? 0;
    if (eventPosition <= Number(store.metaGet("background_review_start_event") ?? 0)) return;
    const session = store.sessions.getSessionRow(event.session_id);
    if (
      event.kind !== "run.completed" ||
      !event.eligible ||
      !this.enabled() ||
      event.created_at < Number(store.metaGet("background_review_started_at")) ||
      !event.run_id ||
      !event.input_entry_id ||
      !event.cut_entry_id ||
      !session ||
      requiresMemoryApproval(session) ||
      store.agents.agentCapabilities(event.agent_id).memory !== "read_write"
    )
      return;
    store.db.run(
      "INSERT OR IGNORE INTO memory_review_sources(session_id,agent_id,run_id,message_id,entry_id,cut_entry_id,provider,model,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
      event.session_id,
      event.agent_id,
      event.run_id,
      `u:${event.run_id}`,
      event.input_entry_id,
      event.cut_entry_id,
      event.provider,
      event.model,
      event.created_at,
    );
    store.db.run(
      "INSERT OR IGNORE INTO memory_review_state(session_id,agent_id) VALUES(?,?)",
      event.session_id,
      event.agent_id,
    );
    this.#schedule(event.session_id);
  }
  #scheduleAll(): void {
    if (!this.enabled()) return;
    for (const row of this.#d.store.db.all<{ session_id: string }>(
      "SELECT DISTINCT session_id FROM memory_review_sources WHERE job_id IS NULL",
    ))
      this.#schedule(row.session_id);
  }
  #schedule(sessionId: string): void {
    const { store, background } = this.#d;
    if (!store.sessions.getSessionRow(sessionId)) return;
    for (;;) {
      const rows = store.db.all<SourceRow>(
        "SELECT * FROM memory_review_sources WHERE session_id=? AND job_id IS NULL ORDER BY created_at,seq LIMIT ?",
        sessionId,
        this.everyNTurns(),
      );
      if (rows.length < this.everyNTurns()) break;
      // By when they were said: a message whose event was delivered late still comes before the newer ones, and the
      // review reads the chat up to the newest.
      const last = rows.at(-1)!;
      const seqs = rows.map((row) => row.seq);
      const id = background.enqueue({
        kind: "memory.review",
        dedupe: `memory.review:${sessionId}:${Math.min(...seqs)}:${Math.max(...seqs)}`,
        sessionId,
        agentId: last.agent_id,
        payload: {
          sourceRunId: last.run_id,
          cut: last.cut_entry_id,
          through: Math.max(...seqs),
          provider: last.provider,
          model: last.model,
        },
      });
      for (const row of rows)
        store.db.run("UPDATE memory_review_sources SET job_id=? WHERE seq=? AND job_id IS NULL", id, row.seq);
    }
  }
  /** One notice a day at most: when the model is the trouble, every chat's review gives up at about the same time. */
  #gaveUp(job: BackgroundJob, diagnostic: string): void {
    const { store } = this.#d;
    const title = job.session_id ? store.sessions.getSessionRow(job.session_id)?.title : undefined;
    const reason = diagnostic.split(": ").slice(1).join(": ");
    store.queueNotify({
      event: "system_problem",
      sessionId: "",
      title: "A memory review could not finish",
      body: `Rei stopped trying to review "${title ?? "a chat"}" for memories. ${reason ? `${reason} ` : ""}Later reviews go on. Retry it in Background Activity.`,
      dedupe: `memory_review:${Math.floor(store.clock.now() / DAY)}`,
    });
  }
  /** The newest point of the chat a later review finished at, when this one is retried after it. */
  #laterCut(job: BackgroundJob): string | undefined {
    const later = this.#d.store.db.get<{ payload: string }>(
      "SELECT payload FROM background_jobs WHERE session_id=? AND kind='memory.review' AND status IN ('succeeded','no_changes') AND rowid>(SELECT rowid FROM background_jobs WHERE id=?) ORDER BY rowid DESC LIMIT 1",
      job.session_id,
      job.id,
    );
    return later ? (JSON.parse(later.payload) as { cut?: string }).cut : undefined;
  }
  /** Why the review's last model call failed, if it did: the reason the review itself could not finish. */
  #modelFailure(jobId: string): TaskFailure | undefined {
    const last = this.#d.store.db.get<{ status: string; error_code: string | null }>(
      "SELECT status,error_code FROM steps WHERE run_id=? AND type='llm.call' ORDER BY started_at DESC,rowid DESC LIMIT 1",
      jobId,
    );
    if (last?.status !== "error" || !last.error_code) return undefined;
    return new TaskFailure("MODEL_CALL_FAILED", modelErrorMessage(last.error_code), isOutage(last.error_code));
  }
  async #review(job: BackgroundJob, task: TaskContext): Promise<TaskOutcome> {
    const { store, lines, runtime } = this.#d;
    const payload = JSON.parse(job.payload) as {
      sourceRunId: string;
      cut: string;
      through: number;
      provider: string | null;
      model: string | null;
    };
    const source = job.session_id ? store.sessions.getSessionRow(job.session_id) : undefined;
    if (!source || !payload.provider || !payload.model) throw new Error("SOURCE_MODEL_UNAVAILABLE");
    if (requiresMemoryApproval(source)) {
      return {
        status: "no_changes",
        result: {
          skipped: "requires_approval",
          sourceRunId: payload.sourceRunId,
          cut: payload.cut,
          through: payload.through,
        },
      };
    }
    if (!runtime.models.getModel(payload.provider, payload.model)) throw new Error("SOURCE_MODEL_UNAVAILABLE");
    await runtime.refreshCredential();
    const rows = store.db.all<SourceRow>("SELECT * FROM memory_review_sources WHERE job_id=? ORDER BY seq", job.id);
    if (!rows.length) throw new Error("STALE_SOURCE");
    let outcome: TaskOutcome | undefined;
    let lastDiagnostic = "REVIEW_COMPLETION_REQUIRED";
    let authority: ReviewAuthority | undefined;
    let conversation: string | undefined;
    let providerSession: string | undefined;
    let calls = 0;
    let startChange = store.db.get<{ n: number }>("SELECT COALESCE(MAX(seq),0) AS n FROM memory_changes")!.n;
    const signal = AbortSignal.any([task.signal, AbortSignal.timeout(60_000)]);
    const valid = () => {
      task.assertLive();
      if (signal.aborted) return false;
      const currentSession = job.session_id ? store.sessions.getSessionRow(job.session_id) : undefined;
      if (
        !currentSession ||
        requiresMemoryApproval(currentSession) ||
        currentSession.pi_conversation_id !== source.pi_conversation_id
      )
        return false;
      return (
        this.enabled() &&
        store.agents.agentCapabilities(job.agent_id).memory === "read_write" &&
        rows.every(
          (row) =>
            store.db.get(
              "SELECT 1 FROM memory_review_sources r JOIN sessions s ON s.id=r.session_id WHERE r.seq=? AND r.job_id=? AND r.entry_id=? AND r.agent_id=? AND s.agent_id=r.agent_id AND s.deleted_at IS NULL AND s.status<>'deleting'",
              row.seq,
              job.id,
              row.entry_id,
              job.agent_id,
            ) !== undefined,
        )
      );
    };
    const complete = (applied: boolean) => {
      if (!valid()) throw new Error("STALE_SOURCE");
      const changeIds = store.db
        .all<{ id: string }>(
          "SELECT id FROM memory_changes WHERE seq>? AND session_id=? ORDER BY seq",
          startChange,
          job.session_id,
        )
        .map((r) => r.id);
      outcome = {
        status: applied ? "succeeded" : "no_changes",
        result: { changeIds, sourceRunId: payload.sourceRunId, cut: payload.cut, through: payload.through },
      };
      store.db.run(
        "UPDATE memory_review_state SET reviewed_seq=MAX(reviewed_seq,?) WHERE session_id=?",
        payload.through,
        job.session_id,
      );
      if (applied)
        store.addMemoryMessage(
          job.session_id!,
          payload.sourceRunId,
          `Memory updated · ${changeIds.length} changes`,
          job.id,
          { change: lines.change(changeIds[0]!)!, review: { jobId: job.id, changeIds } },
        );
      task.complete(outcome);
    };
    const update = defineTool({
      ...UPDATE_MEMORY_TOOL,
      callers: MODEL_ONLY,
      execute: async (args) => {
        if (outcome || !authority)
          return { isError: true, output: [{ type: "text" as const, text: "REVIEW_FINISHED" }] };
        const changes = typeof args === "object" && args !== null && "changes" in args ? args.changes : undefined;
        if (!Array.isArray(changes) || changes.length === 0)
          return { isError: true, output: [{ type: "text" as const, text: "Use finish_review for no_changes." }] };
        const result = store.tx(() => {
          startChange = store.db.get<{ n: number }>("SELECT COALESCE(MAX(seq),0) AS n FROM memory_changes")!.n;
          return lines.applyReviewChanges(authority!, changes);
        });
        if (!result.ok) {
          lastDiagnostic = result.code;
          outcome = undefined;
        }
        return {
          isError: !result.ok,
          output: [{ type: "text" as const, text: JSON.stringify(result) }],
          ...(result.ok || ["CAS_CONFLICT", "STALE_SOURCE", "JOB_NOT_RUNNING", "STOPPED"].includes(result.code)
            ? { control: { terminate: true } }
            : {}),
        };
      },
    });
    const finish = defineTool({
      name: "finish_review",
      callers: MODEL_ONLY,
      description: "Complete successfully without writing memory.",
      parameters: obj({ outcome: lit("no_changes") }),
      execute: async () => {
        try {
          store.tx(() => complete(false));
        } catch (error) {
          outcome = undefined;
          throw error;
        }
        return { output: [{ type: "text" as const, text: "no_changes" }], control: { terminate: true } };
      },
    });
    const extension = defineExtension({ name: "memory_review", tools: [update, finish] });
    const policy = this.#d.policy((id, tool) => {
      try {
        return id === conversation && ["finish_review", "update_memory"].includes(tool) && valid();
      } catch {
        return false;
      }
    });
    const models = instrumentModels(runtime.models, {
      maxInputTokens: 128_000,
      maxOutputTokens: 1536,
      recorder: this.#d.recorder,
      resolveCall: (options) => {
        if (!providerSession || options.sessionId !== providerSession || !valid() || ++calls > 4)
          throw new Error("REVIEW_CALL_LIMIT");
        return {
          sessionId: job.session_id!,
          runId: job.id,
          purpose: "memory",
          agentId: job.agent_id,
          deadlines: { firstEventMs: 20_000, idleMs: 20_000, totalMs: 60_000 },
        };
      },
      beforeCall: () => {
        if (runtime.mode === "faux") runtime.arm();
      },
      syntheticPayload: runtime.mode === "faux",
      ...(this.#d.gatewayUrl ? { gatewayUrl: this.#d.gatewayUrl } : {}),
      ...(this.#d.fetchImpl ? { fetchImpl: this.#d.fetchImpl } : {}),
      scrub: (text) => runtime.scrub(text),
    });
    const laterCut = this.#laterCut(job);
    const isLaterSource = (messageId: string) =>
      store.db.get(
        "SELECT 1 FROM memory_review_sources WHERE message_id=? AND session_id=? AND seq>?",
        messageId,
        job.session_id,
        payload.through,
      ) !== undefined;
    try {
      await executePrivateFork(this.#d.snapshots, this.#d.openStorage, {
        sourceTree: source.tree_id,
        sourceConversation: source.pi_conversation_id!,
        cut: payload.cut,
        fallbackCuts: [...rows].reverse().map((row) => row.cut_entry_id),
        laterCut,
        id: `${job.id}_${job.attempt}`,
        model: { provider: payload.provider, modelId: payload.model },
        instructions: INSTRUCTIONS,
        input: "",
        extensions: [extension],
        policy,
        models,
        signal,
        allowedTools: ["update_memory", "finish_review"],
        prepare: async (fork, sessionId) => {
          conversation = String(fork.id);
          providerSession = sessionId;
          const sources: ReviewSource[] = [];
          for (const row of rows) {
            const entryId = Number(row.entry_id) as EntryId;
            const entry = (await fork.entries({ minEntryId: entryId, maxEntryId: entryId }, 1, undefined, context))
              .items[0];
            if (!entry) continue;
            if (
              !isInputData(entry.data) ||
              entry.data.role !== "user" ||
              entry.data.from ||
              entry.data.runId !== row.run_id
            )
              throw new Error("STALE_SOURCE");
            sources.push({
              runId: row.run_id,
              id: row.message_id,
              sessionId: row.session_id,
              agentId: row.agent_id,
              text: entry.data.text,
              createdAt: entry.data.at,
            });
          }
          if (!sources.length) throw new NoVisibleSources();
          const corrected = new Set(
            sources.filter((s) => lines.correctionsSince(job.agent_id, s.createdAt).length > 0).map((s) => s.id),
          );
          if (corrected.size === sources.length) throw new AllCorrected();
          authority = {
            agentId: job.agent_id,
            revision: lines.revision(),
            sources,
            validateSources: valid,
            isLaterSource,
            commitOutcome: complete,
          };
          const memory = [...lines.lines("profile", null), ...lines.lines("agent", job.agent_id)].map((line) => ({
            ...line,
            protected: lines.reviewProtected(line.id) || (line.source ? isLaterSource(line.source.messageId) : false),
          }));
          return JSON.stringify({
            purpose: "memory.review",
            revision: authority.revision,
            memory,
            ...(laterCut === undefined ? {} : { laterReviewed: true }),
            ...(corrected.size > 0
              ? { corrections: lines.correctionsSince(job.agent_id, Math.min(...sources.map((s) => s.createdAt))) }
              : {}),
            sources: sources.map((s) => ({
              sourceMessageId: s.id,
              text: s.text,
              ...(corrected.has(s.id) ? { corrected: true } : {}),
            })),
          });
        },
      });
      if (
        !outcome ||
        !store.db.get("SELECT 1 FROM background_jobs WHERE id=? AND status IN ('succeeded','no_changes')", job.id)
      )
        throw new Error(lastDiagnostic);
      return outcome;
    } catch (error) {
      if (
        error instanceof AllCorrected ||
        error instanceof NoVisibleSources ||
        (error instanceof Error && error.message === "NO_VISIBLE_SOURCES")
      ) {
        return {
          status: "no_changes",
          result: {
            skipped: error instanceof AllCorrected ? "corrected" : "edited_away",
            sourceRunId: payload.sourceRunId,
            cut: payload.cut,
            through: payload.through,
          },
        };
      }
      await this.#d.recorder.drain(job.id);
      throw (task.signal.aborted ? undefined : this.#modelFailure(job.id)) ?? error;
    } finally {
      await this.#d.recorder.drain(job.id);
      const usage = store.db.all(
        "SELECT provider,model,input_tokens,output_tokens,cached_tokens FROM steps WHERE run_id=?",
        job.id,
      );
      store.db.run(
        "UPDATE background_attempts SET provider=?,model=?,usage=? WHERE job_id=? AND attempt=?",
        payload.provider,
        payload.model,
        JSON.stringify(usage),
        job.id,
        job.attempt,
      );
      await this.#cleanTraces("run_id=?", job.id);
    }
  }
  async #cleanTraces(where: string, ...params: string[]): Promise<void> {
    const { store, blobs } = this.#d;
    const refs = store.db.all<{ payload_blob: string | null; response_blob: string | null }>(
      `SELECT payload_blob,response_blob FROM steps WHERE ${where}`,
      ...params,
    );
    store.db.run(`DELETE FROM steps WHERE ${where}`, ...params);
    for (const row of refs)
      for (const ref of [row.payload_blob, row.response_blob])
        if (ref && !store.db.get("SELECT 1 FROM steps WHERE payload_blob=? OR response_blob=?", ref, ref))
          await blobs.delete(ref);
    await blobs.collect();
  }
}
