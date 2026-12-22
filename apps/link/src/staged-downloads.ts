// Browser downloads in Rei Link's private folder that the server has not confirmed yet. The list is kept on disk, because
// a link that drops or a restart would otherwise lose track of them and leave them there for good. A file is deleted only
// when it is on this list: when the server says it saved it, or when a week passed without any word.
import { type BigIntStats, lstatSync, rmSync } from "node:fs";
import type { Logger } from "@rei/logging";
import { readJson, removeFile, writePrivateJson } from "./files.ts";

/** How long a download waits for the server's word. No transfer runs that long, and one that was cut off is not resumed. */
export const UNCONFIRMED_MS = 7 * 86_400_000;

interface Entry {
  id: string;
  path: string;
  at: number;
  /** What the file was when it was handed over: one changed since is the owner's, and is left alone. */
  mark: string;
}

const markOf = (stat: BigIntStats) => `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`;
/** The mark of a regular file; undefined for anything else, a link to a file included. */
function mark(path: string): string | undefined {
  try {
    const stat = lstatSync(path, { bigint: true });
    return stat.isFile() ? markOf(stat) : undefined;
  } catch {
    return undefined;
  }
}

const isEntry = (value: unknown): value is Entry => {
  const e = value as Partial<Entry> | null;
  return (
    typeof e === "object" &&
    e !== null &&
    typeof e.id === "string" &&
    typeof e.path === "string" &&
    typeof e.at === "number" &&
    typeof e.mark === "string"
  );
};

export interface StagedDeps {
  /** The file that holds the list. */
  list: string;
  /** Whether a path is inside the private downloads folder, links resolved. Nothing else is ever listed or deleted. */
  isStaged(path: string): boolean;
  now(): number;
  log: Logger;
}

export class StagedDownloads {
  readonly #d: StagedDeps;
  #entries: Entry[];
  /** Files being sent now. */
  readonly #sending = new Set<string>();

  constructor(deps: StagedDeps) {
    this.#d = deps;
    let raw: unknown;
    try {
      raw = readJson(deps.list);
    } catch {
      // A list that cannot be read means nothing is known to be ours: every file stays.
      deps.log.warn("downloads.list_unreadable", {});
    }
    this.#entries = Array.isArray(raw) ? raw.filter(isEntry) : [];
  }

  /** Sends a finished download. It is listed first when it is in the private folder; one Chrome saved elsewhere never is. */
  async send(id: string, path: string, transfer: () => Promise<void>): Promise<void> {
    const seen = id !== "" && this.#d.isStaged(path) ? mark(path) : undefined;
    // Chrome can use a name or an id again, so the newest one counts.
    if (seen)
      this.#save([...this.#entries.filter((e) => e.path !== path), { id, path, at: this.#d.now(), mark: seen }]);
    this.#sending.add(path);
    try {
      await transfer();
    } finally {
      this.#sending.delete(path);
    }
  }

  /** The server's word on a download: saved, so its copy goes, or not saved, so the copy stays for the owner. */
  confirm(id: string, saved: boolean): void {
    const entry = this.#entries.findLast((e) => e.id === id);
    if (!entry) return;
    if (saved) this.#remove(entry);
    this.#save(this.#entries.filter((e) => e !== entry));
  }

  /** Deletes the copies the server never confirmed, once they are a week old. */
  sweep(): void {
    const before = this.#d.now() - UNCONFIRMED_MS;
    const old = this.#entries.filter((e) => e.at < before && !this.#sending.has(e.path));
    if (old.length === 0) return;
    const deleted = old.filter((entry) => this.#remove(entry)).length;
    this.#save(this.#entries.filter((e) => !old.includes(e)));
    this.#d.log.info("downloads.unconfirmed_deleted", { deleted, kept: old.length - deleted });
  }

  #remove(entry: Entry): boolean {
    if (!this.#d.isStaged(entry.path) || mark(entry.path) !== entry.mark) return false;
    rmSync(entry.path, { force: true });
    return true;
  }

  #save(entries: Entry[]): void {
    this.#entries = entries;
    try {
      if (entries.length > 0) writePrivateJson(this.#d.list, entries);
      else removeFile(this.#d.list);
    } catch (error) {
      this.#d.log.warn("downloads.list_not_saved", { error: (error as NodeJS.ErrnoException).code ?? "error" });
    }
  }
}
