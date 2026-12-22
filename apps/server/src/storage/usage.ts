import type { StorageSettings, StorageUsage } from "@rei/protocol";
import { TRACE_DAYS_MAX, TRACE_DAYS_MIN } from "@rei/protocol";
import type { BlobStore } from "../blobs/blob-store.ts";
import { expireTraces } from "../blobs/trace-retention.ts";
import type { AppStore } from "../store/store.ts";
import { Invalid } from "../util/errors.ts";
import { classifyError, type Logger } from "../util/log.ts";

/** What only the host can measure. Every size is in bytes. */
export interface StorageProbe {
  /** The folders on Rei's own disk. */
  sizes(): Promise<Omit<StorageUsage, "files">>;
  /** The disk that holds the data directory, or undefined when it cannot be read. */
  disk(): Promise<{ freeBytes: number; totalBytes: number } | undefined>;
}

const GB = 1024 ** 3;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const TICK_MS = 10 * 60_000;
/** Measuring reads the size of every file, so an answer this young is used again. */
const MEASURE_AGAIN_MS = 60_000;
const TRACE_DAYS = "trace_days";
const LOW_SINCE = "disk_low_since";

/** Under this much free space the disk is low: 5 GB, or a tenth of a smaller disk. */
export const lowDiskBytes = (totalBytes: number): number => Math.min(5 * GB, totalBytes / 10);

/** Settings > Storage: what takes space, a warning before the disk is full, and how long traces are kept. */
export class StorageUsageService {
  readonly #d: { store: AppStore; blobs: BlobStore; probe?: StorageProbe | undefined; log: Logger };
  #measured: { at: number; usage: Promise<StorageUsage> } | undefined;
  #timer: ReturnType<typeof setInterval> | undefined;
  #expiring: Promise<void> | undefined;
  #expiredAt = Number.NEGATIVE_INFINITY;
  #stopping = false;

  constructor(deps: { store: AppStore; blobs: BlobStore; probe?: StorageProbe | undefined; log: Logger }) {
    this.#d = deps;
  }

  /** Days a trace is kept, or null: until its chat is deleted. */
  get traceDays(): number | null {
    const saved = Number(this.#d.store.metaGet(TRACE_DAYS));
    return Number.isInteger(saved) && saved >= TRACE_DAYS_MIN ? saved : null;
  }

  async settings(): Promise<StorageSettings> {
    const { probe, store } = this.#d;
    const base = { traceDays: this.traceDays };
    if (!probe) return { ...base, usage: null, measuredAt: null, disk: null };
    const now = store.clock.now();
    if (!this.#measured || now - this.#measured.at >= MEASURE_AGAIN_MS)
      this.#measured = { at: now, usage: this.#measure(probe) };
    const measured = this.#measured;
    try {
      const [usage, disk] = await Promise.all([measured.usage, probe.disk()]);
      return {
        ...base,
        usage,
        measuredAt: measured.at,
        disk: disk ? { ...disk, low: disk.freeBytes < lowDiskBytes(disk.totalBytes) } : null,
      };
    } catch (error) {
      if (this.#measured === measured) this.#measured = undefined;
      throw error;
    }
  }

  async #measure(probe: StorageProbe): Promise<StorageUsage> {
    const files = this.#d.store.db.get<{ n: number | null }>(
      "SELECT SUM(byte_length) AS n FROM storage_objects WHERE state = 'ready'",
    )?.n;
    return { ...(await probe.sizes()), files: files ?? 0 };
  }

  async update(input: { traceDays: number | null }): Promise<StorageSettings> {
    const days = input.traceDays;
    if (days !== null && (!Number.isInteger(days) || days < TRACE_DAYS_MIN || days > TRACE_DAYS_MAX))
      throw new Invalid(`Keep traces for ${TRACE_DAYS_MIN} to ${TRACE_DAYS_MAX} days, or until their chat is deleted.`);
    this.#d.store.metaSet(TRACE_DAYS, days === null ? null : String(days));
    this.#expiredAt = Number.NEGATIVE_INFINITY;
    return this.settings();
  }

  start(): void {
    this.#timer = setInterval(() => void this.tick(), TICK_MS);
    this.#timer.unref?.();
    void this.tick();
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    if (this.#timer) clearInterval(this.#timer);
    await this.#expiring;
  }

  /** Warns about a low disk, and once a day removes traces older than the limit, when there is one. */
  async tick(): Promise<void> {
    try {
      await this.#checkDisk();
    } catch (error) {
      this.#d.log.warn("storage.disk_check_failed", classifyError(error));
    }
    const days = this.traceDays;
    const now = this.#d.store.clock.now();
    if (days === null || this.#expiring || now - this.#expiredAt < DAY_MS) return;
    this.#expiredAt = now;
    this.#expiring = expireTraces(this.#d.store, this.#d.blobs, now - days * DAY_MS, () => this.#stopping)
      .then((steps) => {
        if (steps > 0) this.#d.log.info("trace.expired", { steps, days });
        this.#measured = undefined;
      })
      .catch((error: unknown) => this.#d.log.error("trace.expiry_failed", classifyError(error)))
      .finally(() => {
        this.#expiring = undefined;
      });
    await this.#expiring;
  }

  async #checkDisk(): Promise<void> {
    const disk = await this.#d.probe?.disk();
    if (!disk || this.#stopping) return;
    const { store } = this.#d;
    const low = lowDiskBytes(disk.totalBytes);
    const since = store.metaGet(LOW_SINCE);
    // Once per shortage: it is over when there is clearly more room, not when one file went.
    if (since !== undefined) {
      if (disk.freeBytes >= low * 1.5) store.metaSet(LOW_SINCE, null);
      return;
    }
    if (disk.freeBytes >= low) return;
    const now = store.clock.now();
    store.tx(() => {
      store.metaSet(LOW_SINCE, String(now));
      store.queueNotify({
        event: "system_problem",
        sessionId: "",
        title: "Disk space is low",
        body: `${(disk.freeBytes / GB).toFixed(1)} GB is left on the disk Rei uses. Settings → Storage shows what takes the space.`,
        dedupe: `disk_low:${now}`,
      });
    });
    this.#d.log.warn("storage.disk_low", { freeBytes: disk.freeBytes, totalBytes: disk.totalBytes });
  }
}
