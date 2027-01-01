// A workspace belongs to an agent. Home chats, workers and forks use it across conversation-tree lifetimes.
// A chat the owner bound to a folder on a linked device (ADR 0033) works there instead: `forTree` routes by the tree's
// binding on every call. Purges only ever touch Rei's sandbox.
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { Db } from "../db/db.ts";
import type { DeviceWorkspaces, StoredWorkspace } from "../devices/exec-backend.ts";
import { type AppStore, parseWorkspace } from "../store/store.ts";
import type { Clock } from "../util/clock.ts";
import type { Logger } from "../util/log.ts";
import { type ExecBackend, UNAVAILABLE } from "./backend.ts";

/**
 * Labels a chat before a file of its workspace reaches the model. A device folder holds the owner's own files: private,
 * for the reading chat (or every chat of the tree when the reader is not known). Rei's sandbox is shared by the agent's
 * chats, so what any of them has read may be in its files: their labels carry over.
 */
export function addWorkspaceTaint(
  store: AppStore,
  treeId: string,
  kind: TreeWorkspace["kind"],
  sessionId?: string,
): void {
  const tree = store.sessions.treeSessions(treeId);
  if (kind === "device") {
    for (const id of sessionId ? [sessionId] : tree.map((s) => s.id)) store.sessions.addTaint(id, ["private"]);
    return;
  }
  const labels = store.db
    .all<{ taint: string }>(
      "SELECT taint FROM sessions WHERE agent_id = (SELECT agent_id FROM sessions WHERE tree_id = ? LIMIT 1)",
      treeId,
    )
    .flatMap((r) => JSON.parse(r.taint));
  for (const session of tree) store.sessions.addTaint(session.id, labels);
}

/** What the file and command tools use for one tree: Rei's sandbox or a device folder. */
export interface TreeWorkspace {
  /** "device" when the tree works in a folder on a linked device. */
  readonly kind: "sandbox" | "device";
  /** The device binding, for kind "device". */
  readonly device?: StoredWorkspace;
  cwd(treeId: string): string;
  env(treeId: string): ExecutionEnv;
  ready(treeId: string): Promise<void>;
  reset(): void;
  /**
   * Where Rei puts files it copies in for the model (`.library`, `.attachments`, `.skills` go under it): the workspace
   * in Rei's sandbox, and a folder of the tree under the device's temp folder on a device, never the owner's folder.
   */
  scratch(treeId: string): Promise<string>;
}

interface PurgeRow {
  tree_id: string;
  created_at: number;
  attempts: number;
  last_error: string | null;
}

export class WorkspaceManager {
  readonly #db: Db;
  readonly #backend: ExecBackend | undefined;
  readonly #devices: DeviceWorkspaces | undefined;
  readonly #clock: Clock;
  readonly #log: Logger;
  #running: Promise<void> | undefined;
  #again = false;
  #stopped = false;

  constructor(db: Db, backend: ExecBackend | undefined, clock: Clock, log: Logger, devices?: DeviceWorkspaces) {
    this.#db = db;
    this.#backend = backend;
    this.#devices = devices;
    this.#clock = clock;
    this.#log = log;
  }

  /** Records a directory id to purge (idempotent). */
  schedulePurge(treeId: string): void {
    this.#db.run(
      "INSERT OR IGNORE INTO workspace_purges (tree_id, created_at) VALUES (?, ?)",
      treeId,
      this.#clock.now(),
    );
  }

  /** The device folder the tree is bound to, if any. */
  binding(treeId: string): StoredWorkspace | undefined {
    return parseWorkspace(
      this.#db.get<{ workspace: string | null }>("SELECT workspace FROM sessions WHERE tree_id = ? LIMIT 1", treeId)
        ?.workspace,
    );
  }

  /** Whether Rei's own sandbox is on (exec mode is not off). */
  get sandbox(): boolean {
    return this.#backend !== undefined;
  }

  /** Whether the tree has a place for files at all: its device folder, or Rei's sandbox when exec is on. */
  available(treeId: string): boolean {
    return this.binding(treeId) ? this.#devices !== undefined : this.#backend !== undefined;
  }

  /**
   * A tree-scoped adapter: Pi still identifies conversations by tree, but sandbox files belong to the agent. A tree
   * bound to a device folder gets that folder instead, with no fallback to the sandbox.
   */
  forTree(treeId: string, options: { sandbox?: boolean } = {}): TreeWorkspace {
    const device = options.sandbox ? undefined : this.binding(treeId);
    const devices = this.#devices;
    if (device && devices) {
      // The folder's current path when the device lends it now (cheap, no I/O), else the path it had when chosen.
      const current = (): StoredWorkspace => {
        const found = devices.resolve(device, device);
        return found.ok ? { ...device, path: found.folder.path } : device;
      };
      return {
        kind: "device",
        device,
        cwd: () => current().path,
        env: () => devices.env(current()),
        ready: async () => {
          await devices.ready(device);
        },
        reset: () => undefined,
        scratch: async () => `${(await devices.info(device.deviceId)).tmpdir.replace(/\/+$/, "")}/rei/${treeId}`,
      };
    }
    const backend = this.#backend;
    if (!backend) throw new Error(UNAVAILABLE);
    const row = this.#db.get<{ agent_id: string }>("SELECT agent_id FROM sessions WHERE tree_id = ? LIMIT 1", treeId);
    if (!row) throw new Error("The workspace's agent could not be found.");
    const agentId = row.agent_id;
    return {
      kind: "sandbox",
      cwd: (_treeId: string) => backend.cwd(agentId),
      env: (_treeId: string) => backend.env(agentId),
      ready: (_treeId: string) => backend.ready(agentId),
      reset: () => backend.reset(),
      scratch: async () => backend.cwd(agentId),
    };
  }

  /** Records all directories before removing the agent's rows, so an unavailable sandbox can be retried after restart. */
  scheduleAgentPurge(agentId: string): void {
    this.schedulePurge(agentId);
  }

  pending(): { treeId: string; attempts: number }[] {
    return this.#db
      .all<PurgeRow>("SELECT * FROM workspace_purges ORDER BY created_at, tree_id")
      .map((r) => ({ treeId: r.tree_id, attempts: r.attempts }));
  }

  /** Tries every pending purge in the background (a run already going picks up what was added meanwhile). */
  kick(): void {
    if (this.#stopped) return;
    if (this.#running) {
      this.#again = true;
      return;
    }
    this.#running = (async () => {
      try {
        do {
          this.#again = false;
          await this.#runPending();
        } while (this.#again && !this.#stopped);
      } finally {
        this.#running = undefined;
      }
    })();
  }

  /** Resolves when the purges under way have finished. */
  async settled(): Promise<void> {
    while (this.#running) await this.#running;
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, 3_000);
    });
    await Promise.race([this.settled(), limit]);
    clearTimeout(timer);
  }

  async #runPending(): Promise<void> {
    for (const { treeId } of this.pending()) {
      if (this.#stopped) return;
      if (!this.#backend) return;
      try {
        await this.#backend.purge(treeId);
        this.#db.run("DELETE FROM workspace_purges WHERE tree_id = ?", treeId);
        this.#log.info("workspace.purged", { treeId });
      } catch (error) {
        const message = error instanceof Error ? error.message.slice(0, 200) : "error";
        try {
          this.#db.run(
            "UPDATE workspace_purges SET attempts = attempts + 1, last_error = ? WHERE tree_id = ?",
            message,
            treeId,
          );
        } catch {
          // the database is closing; the row stays for the next start
        }
        this.#log.warn("workspace.purge_failed", { treeId, error: error instanceof Error ? error.name : "error" });
      }
    }
  }
}
