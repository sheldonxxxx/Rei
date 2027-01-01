// Feeds for Spaces: deterministic read-only MCP connector polling (zero-LLM)
// and scheduled agent worker sessions (`worker_session`, with busy-run overlap prevention).

import {
  pointerGet,
  type SpaceFeed,
  type SpaceFeedConfig,
  type SpaceFeedSourceKind,
  type SpaceFeedStatus,
} from "@rei/protocol";
import type { Db } from "../db/db.ts";
import { type McpService, type ToolDefinition, toolDefinition } from "../mcp/service.ts";
import { canonicalJson } from "../policy/decision.ts";
import { GLOBAL_STREAM } from "../store/events.ts";
import type { AppStore } from "../store/store.ts";
import { badRequest, HttpError, Invalid, notFound } from "../util/errors.ts";
import { newId } from "../util/ids.ts";
import type { Logger } from "../util/log.ts";
import { parsePointer } from "./pointer.ts";
import type { SpaceService } from "./service.ts";

interface SpaceFeedRow {
  id: string;
  space_id: string;
  target_path: string;
  source_kind: "connector_tool" | "worker_session";
  config_json: string;
  interval_sec: number | null;
  status: SpaceFeedStatus;
  last_synced_at: number | null;
  last_hash: string | null;
  last_error: string | null;
  /** Failed tries in a row. */
  failures: number;
  /** After a failure: when to try again. Null otherwise, when the interval decides. */
  next_attempt_at: number | null;
  created_at: number;
  updated_at: number;
}

const RETRY_FIRST_MS = 60_000;
const RETRY_LONGEST_MS = 24 * 3_600_000;
/** With the waits below, a feed pauses once it has failed for about two days, so a day's outage never pauses one. */
export const FEED_FAILURES_BEFORE_PAUSE = 8;
/** Feeds synced at the same time on schedule; more that fall due together wait their turn. */
const FEEDS_AT_ONCE = 4;

/** The wait after `failures` failed tries in a row: 1, 4, 16 and 64 minutes, then 4, 17 and at most 24 hours. */
export function feedRetryDelay(failures: number): number {
  return Math.min(RETRY_LONGEST_MS, RETRY_FIRST_MS * 4 ** Math.max(0, failures - 1));
}

function extractByPath(root: unknown, path: string | undefined): unknown {
  if (!path || path.trim() === "" || path.trim() === "/") return root;
  const trimmed = path.trim();
  if (trimmed.startsWith("/")) return pointerGet(root, trimmed);
  let cur: unknown = root;
  for (const part of trimmed.split(".")) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

async function hashPayload(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(value) ?? "null");
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export type WorkerFeedDispatch = (input: {
  spaceId: string;
  feedId: string;
  targetPath: string;
  agentId: string | null;
  prompt: string;
  requestId: string;
}) => Promise<"dispatched" | "skipped_busy">;

export class SpaceFeedRunner {
  readonly #db: Db;
  readonly #store: AppStore;
  readonly #spaces: SpaceService;
  readonly #mcp: McpService | undefined;
  readonly #dispatchWorker: WorkerFeedDispatch | undefined;
  readonly #log: Logger;
  #timer: ReturnType<typeof setInterval> | undefined;
  #running = new Set<string>();
  /** Due feeds waiting for a place, how many are syncing on schedule, and who to tell when one is done. */
  readonly #waiting = new Set<string>();
  #syncing = 0;
  #stopped = false;
  readonly #free: (() => void)[] = [];

  constructor(deps: {
    store: AppStore;
    spaces: SpaceService;
    mcp?: McpService;
    dispatchWorker?: WorkerFeedDispatch;
    log: Logger;
  }) {
    this.#db = deps.store.db;
    this.#store = deps.store;
    this.#spaces = deps.spaces;
    this.#mcp = deps.mcp;
    this.#dispatchWorker = deps.dispatchWorker;
    this.#log = deps.log;
  }

  start(tickMs = 30_000): void {
    if (this.#timer) return;
    this.#stopped = false;
    this.#timer = setInterval(() => {
      void this.tickDue();
    }, tickMs);
    this.#timer.unref?.();
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
    this.#stopped = true;
  }

  list(spaceId: string): SpaceFeed[] {
    if (!this.#spaces.liveRow(spaceId)) throw notFound("Space not found.");
    return this.#spaces.feedsFor(spaceId);
  }

  async create(
    spaceId: string,
    input: {
      targetPath: string;
      sourceKind: SpaceFeedSourceKind;
      config: SpaceFeedConfig;
      intervalSec?: number | null;
    },
  ): Promise<SpaceFeed> {
    const space = this.#spaces.liveRow(spaceId);
    if (!space) throw notFound("Space not found.");
    parsePointer(input.targetPath);

    let config: SpaceFeedConfig;
    if (input.sourceKind === "worker_session") {
      const prompt = input.config.prompt?.trim();
      if (!prompt) throw new Invalid("Agent worker feed requires a non-empty prompt.");
      if (prompt.length > 4_000) throw new Invalid("Agent worker prompt must be at most 4000 characters.");
      if (input.intervalSec !== undefined && input.intervalSec !== null) {
        if (!Number.isInteger(input.intervalSec) || input.intervalSec < 300 || input.intervalSec > 86_400) {
          throw new Invalid("Agent worker intervalSec must be between 300 and 86400 seconds.");
        }
      }
      if (input.config.agentId) {
        const scope = this.#spaces.resolveScope(input.config.agentId);
        if (scope.access !== "read_write" || !this.#spaces.isAccessible(input.config.agentId, spaceId)) {
          throw badRequest("forbidden", "That agent does not have read & write access to this Space.");
        }
      }
      config = {
        prompt,
        ...(input.config.agentId ? { agentId: input.config.agentId } : {}),
        ...(input.config.transformPath?.trim() ? { transformPath: input.config.transformPath.trim() } : {}),
      };
    } else {
      if (input.targetPath === "/") throw new Invalid('Feed targetPath must point inside dataModel (not "/").');
      const connectorId = input.config.connectorId?.trim();
      const toolName = input.config.tool?.trim();
      if (!connectorId || !toolName) {
        throw new Invalid("Connector feed config requires connectorId and tool.");
      }
      if (input.intervalSec !== undefined && input.intervalSec !== null) {
        if (!Number.isInteger(input.intervalSec) || input.intervalSec < 60 || input.intervalSec > 86_400) {
          throw new Invalid("intervalSec must be between 60 and 86400 seconds.");
        }
      }
      await this.#assertReadOnlyConnectorTool(space.paired_agent_id, connectorId, toolName);
      config = {
        connectorId,
        tool: toolName,
        ...(input.config.args ? { args: input.config.args } : {}),
        ...(input.config.transformPath?.trim() ? { transformPath: input.config.transformPath.trim() } : {}),
        ...(input.config.agentId ? { agentId: input.config.agentId } : {}),
      };
    }

    const now = this.#store.clock.now();
    const id = newId("sfd", now);
    this.#db.run(
      `INSERT INTO space_feeds (
        id, space_id, target_path, source_kind, config_json, interval_sec, status,
        last_synced_at, last_hash, last_error, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?)`,
      id,
      spaceId,
      input.targetPath,
      input.sourceKind,
      JSON.stringify(config),
      input.intervalSec ?? null,
      space.status === "archived" ? "paused" : "idle",
      now,
      now,
    );
    this.#store.events.append(GLOBAL_STREAM, { type: "spaces.changed", spaceId });
    return this.#getFeed(spaceId, id);
  }

  remove(spaceId: string, feedId: string): void {
    const changes = this.#db.run("DELETE FROM space_feeds WHERE id = ? AND space_id = ?", feedId, spaceId).changes;
    if (changes === 0) throw notFound("Feed not found.");
    this.#store.events.append(GLOBAL_STREAM, { type: "spaces.changed", spaceId });
  }

  async refresh(spaceId: string, feedId: string): Promise<SpaceFeed> {
    const space = this.#spaces.liveRow(spaceId);
    if (!space) throw notFound("Space not found.");
    if (space.status === "archived") {
      throw new HttpError(409, "space_archived", "Cannot refresh feeds on an archived Space.");
    }
    const row = this.#db.get<SpaceFeedRow>("SELECT * FROM space_feeds WHERE id = ? AND space_id = ?", feedId, spaceId);
    if (!row) throw notFound("Feed not found.");
    return this.#syncRow(row, true);
  }

  async tickDue(): Promise<void> {
    const now = this.#store.clock.now();
    const rows = this.#db.all<SpaceFeedRow>(
      `SELECT f.* FROM space_feeds f
       JOIN spaces s ON s.id = f.space_id
       WHERE s.trashed_at IS NULL AND s.status = 'active'
         AND f.interval_sec IS NOT NULL
         AND f.status != 'paused'
         AND COALESCE(f.next_attempt_at, f.last_synced_at + f.interval_sec * 1000, 0) <= ?`,
      now,
    );
    const due = rows.filter((row) => !this.#running.has(row.id) && !this.#waiting.has(row.id));
    await Promise.allSettled(due.map((row) => this.#syncWhenFree(row.id)));
  }

  /** Syncs a due feed once fewer than `FEEDS_AT_ONCE` are going, if it is still there and not paused by then. */
  async #syncWhenFree(id: string): Promise<void> {
    this.#waiting.add(id);
    try {
      while (this.#syncing >= FEEDS_AT_ONCE) await new Promise<void>((resolve) => this.#free.push(resolve));
      this.#syncing++;
    } finally {
      this.#waiting.delete(id);
    }
    try {
      const row = this.#db.get<SpaceFeedRow>("SELECT * FROM space_feeds WHERE id = ?", id);
      if (row && row.status !== "paused" && !this.#stopped) await this.#syncRow(row);
    } finally {
      this.#syncing--;
      this.#free.shift()?.();
    }
  }

  #getFeed(spaceId: string, feedId: string): SpaceFeed {
    const row = this.#db.get<SpaceFeedRow>("SELECT * FROM space_feeds WHERE id = ? AND space_id = ?", feedId, spaceId);
    if (!row) throw notFound("Feed not found.");
    return this.#spaces.toFeed(row);
  }

  async #assertReadOnlyConnectorTool(
    agentId: string | null,
    connectorId: string,
    toolName: string,
  ): Promise<{
    connector: Awaited<ReturnType<McpService["list"]>>[number];
    definition: ToolDefinition;
  }> {
    if (!this.#mcp) throw new HttpError(503, "unavailable", "MCP connectors are unavailable.");
    if (agentId && !this.#store.agents.agentCanUseConnector(agentId, connectorId)) {
      throw badRequest("forbidden", "This Space's agent does not have access to that connector.");
    }
    const connectors = await this.#mcp.list();
    const connector = connectors.find((c) => c.id === connectorId);
    if (!connector) throw notFound("Connector not found.");
    const { tools } = await this.#mcp.tools(connectorId, false);
    const listed = tools.find((t) => t.name === toolName);
    if (!listed) throw notFound(`Tool "${toolName}" was not found on connector "${connector.name}".`);
    const isReadOnly = listed.annotations.readOnlyHint === true || listed.effectiveClass === "read_external";
    if (!isReadOnly) {
      throw badRequest(
        "bad_request",
        `Connector tool "${toolName}" is not read-only and cannot be used as a Space feed.`,
      );
    }
    return { connector, definition: toolDefinition(listed) };
  }

  /**
   * Sets when to try again, or pauses the feed and says so. A failed refresh by hand only shows its error: it neither
   * counts nor moves the next try, and a paused feed stays paused.
   */
  #fail(row: SpaceFeedRow, message: string, manual: boolean): void {
    const now = this.#store.clock.now();
    const failures = manual ? row.failures : row.failures + 1;
    const pauses = !manual && failures >= FEED_FAILURES_BEFORE_PAUSE;
    const status: SpaceFeedStatus = pauses || row.status === "paused" ? "paused" : "error";
    this.#log.warn("spaces.feed_failed", { feedId: row.id, spaceId: row.space_id, failures });
    this.#store.tx(() => {
      this.#db.run(
        "UPDATE space_feeds SET status = ?, last_error = ?, failures = ?, next_attempt_at = ?, updated_at = ? WHERE id = ?",
        status,
        message,
        failures,
        manual ? row.next_attempt_at : now + feedRetryDelay(failures),
        now,
        row.id,
      );
      if (pauses)
        this.#store.queueNotify({
          event: "system_problem",
          sessionId: "",
          title: "A Space feed is paused",
          body: `The feed for ${row.target_path} in "${this.#spaces.row(row.space_id)?.title ?? "a Space"}" failed ${failures} times in a row. Refresh it in the Space's Feeds to start it again.`,
          dedupe: `space_feed:${row.id}:${now}`,
        });
    });
    if (status !== row.status || message !== row.last_error)
      this.#store.events.append(GLOBAL_STREAM, { type: "spaces.changed", spaceId: row.space_id });
  }

  async #syncRow(row: SpaceFeedRow, manual = false): Promise<SpaceFeed> {
    if (this.#running.has(row.id)) return this.#getFeed(row.space_id, row.id);
    this.#running.add(row.id);
    const now = this.#store.clock.now();
    this.#db.run("UPDATE space_feeds SET status = 'syncing', updated_at = ? WHERE id = ?", now, row.id);
    try {
      const space = this.#spaces.liveRow(row.space_id);
      if (!space || space.status === "archived") {
        this.#db.run("UPDATE space_feeds SET status = 'paused', updated_at = ? WHERE id = ?", now, row.id);
        return this.#getFeed(row.space_id, row.id);
      }
      const config = JSON.parse(row.config_json) as SpaceFeedConfig;
      if (row.source_kind === "worker_session") {
        if (!this.#dispatchWorker) {
          throw new HttpError(503, "unavailable", "Agent worker feeds are unavailable.");
        }
        const prompt = config.prompt?.trim();
        if (!prompt) {
          throw new Error("Agent worker feed prompt is empty.");
        }
        const outcome = await this.#dispatchWorker({
          spaceId: row.space_id,
          feedId: row.id,
          targetPath: row.target_path,
          agentId: config.agentId ?? space.paired_agent_id,
          prompt,
          requestId: `space_feed:${row.id}:${now}`,
        });
        const syncedAt = this.#store.clock.now();
        if (outcome === "skipped_busy") {
          this.#log.info("spaces.feed_skipped_busy", { feedId: row.id, spaceId: row.space_id });
          this.#db.run(
            "UPDATE space_feeds SET status = 'idle', last_error = NULL, updated_at = ? WHERE id = ?",
            syncedAt,
            row.id,
          );
          return this.#getFeed(row.space_id, row.id);
        }
        this.#db.run(
          "UPDATE space_feeds SET status = 'idle', last_synced_at = ?, last_error = NULL, failures = 0, next_attempt_at = NULL, updated_at = ? WHERE id = ?",
          syncedAt,
          syncedAt,
          row.id,
        );
        this.#store.events.append(GLOBAL_STREAM, { type: "spaces.changed", spaceId: row.space_id });
        return this.#getFeed(row.space_id, row.id);
      }

      const connectorId = config.connectorId ?? "";
      const toolName = config.tool ?? "";
      const agentId = config.agentId ?? space.paired_agent_id;
      const { connector, definition } = await this.#assertReadOnlyConnectorTool(agentId, connectorId, toolName);
      const res = await this.#mcp!.call(connector, toolName, config.args ?? {}, undefined, {
        definition,
        beforeDispatch: () => {},
      });
      if ("confirmation" in res) {
        throw new Error("Connector tool requested interactive confirmation.");
      }
      if (res.isError) {
        throw new Error(res.text || "Connector tool returned an error.");
      }
      let payload: unknown = res.structured;
      if (payload === null || payload === undefined) {
        try {
          payload = JSON.parse(res.text);
        } catch {
          payload = res.text;
        }
      }
      const extracted = extractByPath(payload, config.transformPath);
      const nextValue = extracted === undefined ? null : extracted;
      const digest = await hashPayload(nextValue);
      const syncedAt = this.#store.clock.now();

      const latest = this.#spaces.liveRow(row.space_id);
      if (latest?.status !== "active") {
        this.#db.run("UPDATE space_feeds SET status = 'paused', updated_at = ? WHERE id = ?", syncedAt, row.id);
        return this.#getFeed(row.space_id, row.id);
      }
      let currentValue: unknown;
      try {
        currentValue = pointerGet(JSON.parse(latest.data_model_json), row.target_path);
      } catch {
        currentValue = undefined;
      }
      const needsWrite = currentValue === undefined || canonicalJson(currentValue) !== canonicalJson(nextValue);
      if (needsWrite) {
        this.#spaces.update(row.space_id, {
          baseRevision: latest.revision,
          dataOps: [{ op: "set", path: row.target_path, value: nextValue }],
          summary: `Feed synced ${row.target_path}`,
          context: {
            actorKind: "feed",
            actorId: row.id,
            hadOutsideContent: true,
          },
        });
      }

      this.#db.run(
        "UPDATE space_feeds SET status = 'idle', last_synced_at = ?, last_hash = ?, last_error = NULL, failures = 0, next_attempt_at = NULL, updated_at = ? WHERE id = ?",
        syncedAt,
        digest,
        syncedAt,
        row.id,
      );
      // The same value again is no news: open clients would load the whole Space to show nothing new.
      if (needsWrite || digest !== row.last_hash || row.status !== "idle")
        this.#store.events.append(GLOBAL_STREAM, { type: "spaces.changed", spaceId: row.space_id });
      return this.#getFeed(row.space_id, row.id);
    } catch (error) {
      this.#fail(row, (error instanceof Error ? error.message : "Feed sync failed.").slice(0, 500), manual);
      return this.#getFeed(row.space_id, row.id);
    } finally {
      this.#running.delete(row.id);
    }
  }
}
