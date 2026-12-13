// Whether the embedding provider is working, as the owner sees it: since when it has been failing, how often and why.
// The embedder reports every outcome here; the record is kept in SQLite so a restart, and `./rei doctor`, still know it.
import type { EmbeddingFailure } from "@rei/protocol";
import type { Db } from "../db/db.ts";
import type { AppStore } from "../store/store.ts";
import type { Clock } from "../util/clock.ts";
import { classifyError, type Logger } from "../util/log.ts";
import type { EmbedderObserver } from "./embedder.ts";

const KEY = "embedding_health";
/** A failure that has lasted this long is worth a notification, once. */
export const NOTIFY_AFTER_MS = 30 * 60_000;
/** Indexing retries a failing provider well within this; after it, no documents are waiting on a success any more. */
export const STALE_MS = 5 * 60_000;
export const HEALTH_TICK_MS = 60_000;

interface Record extends EmbeddingFailure {
  lastFailureAt: number;
  /** Indexing has failed, so an answered query alone does not say it works again. */
  documents: boolean;
  notified: boolean;
}

const read = (db: Db): Record | undefined => {
  const value = db.get<{ value: string }>("SELECT value FROM meta WHERE key = ?", KEY)?.value;
  return value ? (JSON.parse(value) as Record) : undefined;
};

/** From the database alone, for the CLI inside the container. */
export function readEmbeddingFailure(db: Db): EmbeddingFailure | null {
  const record = read(db);
  return record ? { since: record.since, failures: record.failures, error: record.error } : null;
}

export class EmbedderHealth implements EmbedderObserver {
  #record: Record | undefined;
  readonly #d: { store: AppStore; clock: Clock; log: Logger; changed: () => void };

  constructor(deps: { store: AppStore; clock: Clock; log: Logger; changed: () => void }) {
    this.#d = deps;
    this.#record = read(deps.store.db);
  }

  failure(): EmbeddingFailure | undefined {
    const r = this.#record;
    return r ? { since: r.since, failures: r.failures, error: r.error } : undefined;
  }

  succeeded(documents: boolean): void {
    const r = this.#record;
    if (!r) return;
    if (r.documents && !documents && this.#d.clock.now() - r.lastFailureAt < STALE_MS) return;
    this.#save(undefined);
  }

  failed(documents: boolean, error: string): void {
    const now = this.#d.clock.now();
    const r = this.#record;
    this.#save({
      since: r?.since ?? now,
      failures: (r?.failures ?? 0) + 1,
      error,
      lastFailureAt: now,
      documents: documents || (r?.documents ?? false),
      notified: r?.notified ?? false,
    });
    this.#notify();
  }

  /** Forgets everything: the provider was changed or turned off. */
  reset(): void {
    if (this.#record) this.#save(undefined);
  }

  /** Every minute: notifies when due, and asks a failing provider again when nothing else has lately. */
  async tick(probe: () => Promise<unknown>): Promise<void> {
    const r = this.#record;
    if (!r) return;
    this.#notify();
    // The outcome reaches this record through the embedder, like every other call's.
    if (this.#d.clock.now() - r.lastFailureAt >= HEALTH_TICK_MS) await probe().catch(() => undefined);
  }

  #notify(): void {
    const r = this.#record;
    if (!r || r.notified || this.#d.clock.now() - r.since < NOTIFY_AFTER_MS) return;
    const { store } = this.#d;
    store.tx(() => {
      store.queueNotify({
        event: "system_problem",
        sessionId: "",
        title: "Meaning search is off",
        body: `${r.error} Keyword search still works.`,
        dedupe: `embedding:${r.since}`,
      });
      this.#write({ ...r, notified: true });
    });
    this.#record = { ...r, notified: true };
  }

  #write(record: Record | undefined): void {
    const { db } = this.#d.store;
    if (record) db.run("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", KEY, JSON.stringify(record));
    else db.run("DELETE FROM meta WHERE key = ?", KEY);
  }

  #save(record: Record | undefined): void {
    this.#record = record;
    try {
      this.#write(record);
      this.#d.changed();
    } catch (error) {
      // Reporting must never be what breaks an embedding call.
      this.#d.log.error("memory.health_write_failed", classifyError(error));
    }
  }
}
