// Spaces: persistent, cross-session A2UI v1.0 workspaces with revision history, direct user mutations,
// FTS5 search, Trash/purge retention, and fine-grained per-agent scoping.

import {
  A2UI_VERSION,
  type A2uiComponent,
  type A2uiMessage,
  type ReadWriteAccess,
  type SpaceAccessEntry,
  type SpaceActor,
  type SpaceActorKind,
  type SpaceDataOp,
  type SpaceDetail,
  type SpaceFeed,
  type SpaceFeedConfig,
  type SpaceFeedSourceKind,
  type SpaceFeedStatus,
  type SpaceListResponse,
  type SpaceMutateRequest,
  type SpaceRevision,
  type SpaceStatus,
  type SpaceSummary,
  type SpaceViewKind,
  SURFACE_CATALOG_ID,
  SURFACE_LIMITS,
  type SurfaceDataModel,
  type TaintLabel,
  validatePinScheduleJson,
} from "@rei/protocol";
import type { Db } from "../db/db.ts";
import { ftsText, matchExpr } from "../memory/keyword.ts";
import { GLOBAL_STREAM } from "../store/events.ts";
import type { AppStore } from "../store/store.ts";
import { surfaceFallback } from "../surfaces/fallback.ts";
import { checkComponent, checkMessages, checkSurface } from "../surfaces/validate.ts";
import { HttpError, Invalid, notFound } from "../util/errors.ts";
import { newId } from "../util/ids.ts";
import { detectCanvasCdnHosts, normalizeCanvasFallback, validateCanvasHtml } from "./canvas.ts";
import { FEED_FAILURES_BEFORE_PAUSE } from "./feeds.ts";
import { applyDataOps } from "./pointer.ts";

export const SPACE_TRASH_KEEP_MS = 30 * 86_400_000;
export const SPACE_TITLE_MAX = 200;
export const SPACE_DESC_MAX = 500;
export const SPACE_TAGS_MAX = 20;
export const SPACE_TAG_MAX_CHARS = 40;

function validateCanvasDataModel(dataModel: unknown): void {
  if (!dataModel || typeof dataModel !== "object" || Array.isArray(dataModel)) {
    throw new SpaceValidationError(["Data model must be a JSON object."]);
  }
  const size = new TextEncoder().encode(JSON.stringify(dataModel)).length;
  if (size > SURFACE_LIMITS.dataBytes) {
    throw new SpaceValidationError([`Data model is ${size} bytes (max ${SURFACE_LIMITS.dataBytes} bytes).`]);
  }
}

export interface SpaceRow {
  id: string;
  title: string;
  description: string;
  tags_json: string;
  status: SpaceStatus;
  pinned: number;
  pin_schedule_json: string | null;
  view_kind: SpaceViewKind;
  catalog_id: string;
  protocol_version: string;
  components_json: string;
  data_model_json: string;
  canvas_html: string | null;
  canvas_allow_cdn: number;
  fallback_text: string;
  revision: number;
  last_viewed_revision: number;
  paired_agent_id: string | null;
  paired_session_id: string | null;
  taint_json: string;
  created_at: number;
  updated_at: number;
  trashed_at: number | null;
}

interface SpaceRevisionRow {
  space_id: string;
  revision: number;
  actor_kind: SpaceActorKind;
  actor_id: string | null;
  session_id: string | null;
  run_id: string | null;
  tool_call_id: string | null;
  had_outside_content: number;
  summary: string;
  changed_paths_json: string;
  components_json: string | null;
  data_model_json: string | null;
  canvas_html: string | null;
  /** The written summary a Canvas had at this revision; null when Rei made it from the data. */
  fallback_text: string | null;
  created_at: number;
}

/** The columns that hold a revision's full copy of the Space. */
type SnapshotColumn = "components_json" | "data_model_json" | "canvas_html" | "fallback_text";

interface SpaceFeedRow {
  id: string;
  space_id: string;
  target_path: string;
  source_kind: SpaceFeedSourceKind;
  config_json: string;
  interval_sec: number | null;
  status: SpaceFeedStatus;
  last_synced_at: number | null;
  last_hash: string | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

export class SpaceValidationError extends HttpError {
  readonly errors: string[];
  constructor(errors: string[]) {
    super(400, "bad_request", errors.join(" "));
    this.name = "SpaceValidationError";
    this.errors = errors;
  }
}

export class SpaceConflictError extends HttpError {
  readonly revision: number;
  readonly current: SpaceDetail;
  constructor(revision: number, current: SpaceDetail) {
    super(
      409,
      "stale_revision",
      `Space changed on revision ${revision}. Reload the latest revision before trying again.`,
    );
    this.name = "SpaceConflictError";
    this.revision = revision;
    this.current = current;
  }
}

export const inaccessibleSpace = (id: string) => notFound(`Space ${id} is not accessible or does not exist.`);

export interface SpaceScope {
  access: ReadWriteAccess;
  allowedIds: ReadonlySet<string> | null;
  isScoped: boolean;
}

function defaultComponents(title: string, description: string): A2uiComponent[] {
  return [
    { id: "root", component: "Column", children: ["intro"] },
    { id: "intro", component: "Text", text: description.trim() || title, variant: "body" },
  ];
}

function parseStringArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function parseTaint(raw: string): TaintLabel[] {
  return parseStringArray(raw).filter((x): x is TaintLabel => x === "external" || x === "private");
}

function normalizeTitle(raw: string): string {
  const title = raw.trim();
  if (!title) throw new Invalid("Space title is required.");
  if (title.length > SPACE_TITLE_MAX) throw new Invalid(`Space title must be at most ${SPACE_TITLE_MAX} characters.`);
  return title;
}

function normalizeDescription(raw: string | undefined): string {
  const desc = (raw ?? "").trim();
  if (desc.length > SPACE_DESC_MAX) {
    throw new Invalid(`Space description must be at most ${SPACE_DESC_MAX} characters.`);
  }
  return desc;
}

function normalizeTags(raw: readonly string[] | undefined): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const t = item.trim();
    if (!t) continue;
    if (t.length > SPACE_TAG_MAX_CHARS) {
      throw new Invalid(`Tag "${t}" must be at most ${SPACE_TAG_MAX_CHARS} characters.`);
    }
    const key = t.normalize("NFKC").toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
    if (out.length > SPACE_TAGS_MAX) throw new Invalid(`A Space may have at most ${SPACE_TAGS_MAX} tags.`);
  }
  return out;
}

/** Whether Rei made this Canvas summary from the title and data. One the agent wrote is kept until it writes another. */
function fallbackIsGenerated(row: Pick<SpaceRow, "title" | "description" | "fallback_text">): boolean {
  const head = [row.title, row.description.trim()].filter(Boolean).join("\n\n");
  if (!row.fallback_text.startsWith(head)) return false;
  const rest = row.fallback_text.slice(head.length);
  return rest === "" || rest.startsWith("\n\n{\n");
}

/** What a revision keeps of a Canvas's summary: a written one. A made one is made again from the restored data. */
function writtenFallback(row: Pick<SpaceRow, "title" | "description" | "fallback_text" | "view_kind">): string | null {
  return row.view_kind === "canvas" && !fallbackIsGenerated(row) ? row.fallback_text : null;
}

/** A Canvas's next summary: the one given, else the written one it has, else one made from the title and data. */
function nextCanvasFallback(
  row: Pick<SpaceRow, "title" | "description" | "fallback_text" | "view_kind">,
  given: string | undefined,
  title: string,
  description: string,
  dataModel: SurfaceDataModel,
): string {
  const written = row.view_kind === "canvas" && !fallbackIsGenerated(row) ? row.fallback_text : undefined;
  return normalizeCanvasFallback(given?.trim() ? given : written, title, description, dataModel);
}

function defaultBlankCanvasHtml(title: string): string {
  const safe = title.replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" })[c] ?? c);
  return `<div style="padding:16px"><h2>${safe}</h2><p>Custom Canvas Space ready.</p></div>`;
}

export function validateSpaceA2ui(
  spaceId: string,
  components: readonly A2uiComponent[],
  dataModel: SurfaceDataModel,
): string[] {
  const errors: string[] = [];
  if (!Array.isArray(components)) return ["Components must be an array."];
  if (!dataModel || typeof dataModel !== "object" || Array.isArray(dataModel)) {
    return ["Data model must be a JSON object."];
  }
  for (let i = 0; i < components.length; i++) {
    const err = checkComponent(components[i], i);
    if (err) errors.push(err);
  }
  if (errors.length > 0) return errors;
  const msg: A2uiMessage = {
    version: A2UI_VERSION,
    createSurface: {
      surfaceId: spaceId,
      catalogId: SURFACE_CATALOG_ID,
      components: [...components],
      dataModel,
    },
  };
  errors.push(...checkMessages([msg]));
  errors.push(...checkSurface(components, dataModel));
  return errors;
}

export interface SpaceWriteContext {
  actorKind: SpaceActorKind;
  actorId: string | null;
  sessionId?: string | null;
  runId?: string | null;
  toolCallId?: string | null;
  hadOutsideContent?: boolean;
}

export interface CreateSpaceInput {
  title: string;
  description?: string;
  tags?: string[];
  pinned?: boolean;
  pinScheduleJson?: string | null;
  pairedAgentId?: string | null;
  pairedSessionId?: string | null;
  viewKind?: SpaceViewKind;
  components?: A2uiComponent[];
  dataModel?: SurfaceDataModel;
  canvasHtml?: string;
  canvasAllowCdn?: boolean;
  fallback?: string;
  context: SpaceWriteContext;
}

export interface UpdateSpaceContentInput {
  baseRevision: number;
  title?: string;
  description?: string;
  tags?: string[];
  status?: SpaceStatus;
  viewKind?: SpaceViewKind;
  components?: A2uiComponent[];
  dataOps?: SpaceDataOp[];
  dataModel?: SurfaceDataModel;
  canvasHtml?: string;
  fallback?: string;
  summary?: string;
  context: SpaceWriteContext;
}

export interface UpdateSpaceMetadataInput {
  title?: string;
  description?: string;
  tags?: string[];
  status?: SpaceStatus;
  pinned?: boolean;
  pinScheduleJson?: string | null;
  pairedAgentId?: string | null;
  canvasAllowCdn?: boolean;
}

export class SpaceService {
  readonly #store: AppStore;
  readonly #db: Db;

  constructor(store: AppStore) {
    this.#store = store;
    this.#db = store.db;
  }

  #now(): number {
    return this.#store.clock.now();
  }

  #emit(spaceId: string | null): void {
    this.#store.events.append(GLOBAL_STREAM, { type: "spaces.changed", spaceId });
  }

  row(id: string): SpaceRow | undefined {
    return this.#db.get<SpaceRow>("SELECT * FROM spaces WHERE id = ?", id);
  }

  liveRow(id: string): SpaceRow | undefined {
    return this.#db.get<SpaceRow>("SELECT * FROM spaces WHERE id = ? AND trashed_at IS NULL", id);
  }

  #toSummary(r: SpaceRow): SpaceSummary {
    return {
      id: r.id,
      title: r.title,
      description: r.description,
      tags: parseStringArray(r.tags_json),
      status: r.status,
      pinned: r.pinned === 1,
      pinScheduleJson: r.pin_schedule_json,
      viewKind: r.view_kind,
      canvasAllowCdn: r.canvas_allow_cdn === 1,
      canvasCdnHosts: r.view_kind === "canvas" ? detectCanvasCdnHosts(r.canvas_html) : [],
      revision: r.revision,
      lastViewedRevision: r.last_viewed_revision,
      hasUnreadChanges: r.revision > r.last_viewed_revision,
      taint: parseTaint(r.taint_json),
      pairedAgentId: r.paired_agent_id,
      pairedSessionId: r.paired_session_id,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      trashedAt: r.trashed_at,
    };
  }

  #resolveActor(kind: SpaceActorKind, id: string | null): SpaceActor {
    if (kind === "user") return { kind: "user", id: null, name: "You" };
    if (kind === "agent") {
      const agent = id ? this.#store.agents.getAgent(id) : undefined;
      return { kind: "agent", id, name: agent?.name ?? "Removed agent" };
    }
    if (kind === "trigger") {
      const trigger = id ? this.#db.get<{ name: string }>("SELECT name FROM triggers WHERE id = ?", id) : undefined;
      return { kind: "trigger", id, name: trigger?.name ?? "Trigger" };
    }
    return { kind: "feed", id, name: "Feed" };
  }

  #sessionTitle(sessionId: string | null): string | null {
    if (!sessionId) return null;
    const row = this.#db.get<{ title: string }>("SELECT title FROM sessions WHERE id = ?", sessionId);
    return row?.title ?? null;
  }

  /** A revision without its snapshot: who changed what, and when. */
  #toRevisionInfo(r: Omit<SpaceRevisionRow, SnapshotColumn>): SpaceRevision {
    return {
      spaceId: r.space_id,
      revision: r.revision,
      actor: this.#resolveActor(r.actor_kind, r.actor_id),
      sessionId: r.session_id,
      sessionTitle: this.#sessionTitle(r.session_id),
      runId: r.run_id,
      toolCallId: r.tool_call_id,
      hadOutsideContent: r.had_outside_content === 1,
      summary: r.summary,
      changedPaths: parseStringArray(r.changed_paths_json),
      createdAt: r.created_at,
    };
  }

  #toRevision(r: SpaceRevisionRow): SpaceRevision {
    const components = r.components_json ? (JSON.parse(r.components_json) as A2uiComponent[]) : undefined;
    const dataModel = r.data_model_json ? (JSON.parse(r.data_model_json) as SurfaceDataModel) : undefined;
    return {
      ...this.#toRevisionInfo(r),
      ...(components !== undefined ? { components } : {}),
      ...(dataModel !== undefined ? { dataModel } : {}),
      ...(r.canvas_html !== null ? { canvasHtml: r.canvas_html } : {}),
    };
  }

  toFeed(r: SpaceFeedRow): SpaceFeed {
    let config: SpaceFeedConfig = {};
    try {
      config = JSON.parse(r.config_json) as SpaceFeedConfig;
    } catch {
      config = {};
    }
    return {
      id: r.id,
      spaceId: r.space_id,
      targetPath: r.target_path,
      sourceKind: r.source_kind,
      config,
      intervalSec: r.interval_sec,
      status: r.status,
      lastSyncedAt: r.last_synced_at,
      lastError: r.last_error,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  feedsFor(spaceId: string): SpaceFeed[] {
    return this.#db
      .all<SpaceFeedRow>("SELECT * FROM space_feeds WHERE space_id = ? ORDER BY created_at ASC", spaceId)
      .map((r) => this.toFeed(r));
  }

  /** The Space as it is now. Its revisions are listed without their snapshots, which `getRevision` returns one at a time. */
  #toDetail(r: SpaceRow): SpaceDetail {
    const revisions = this.#db
      .all<Omit<SpaceRevisionRow, SnapshotColumn>>(
        `SELECT space_id, revision, actor_kind, actor_id, session_id, run_id, tool_call_id, had_outside_content,
          summary, changed_paths_json, created_at
        FROM space_revisions WHERE space_id = ? ORDER BY revision DESC LIMIT 100`,
        r.id,
      )
      .map((rev) => this.#toRevisionInfo(rev));
    return {
      space: this.#toSummary(r),
      catalogId: r.catalog_id,
      protocolVersion: r.protocol_version,
      components: JSON.parse(r.components_json) as A2uiComponent[],
      dataModel: JSON.parse(r.data_model_json) as SurfaceDataModel,
      ...(r.canvas_html !== null ? { canvasHtml: r.canvas_html } : {}),
      fallback: r.fallback_text,
      revisions,
      feeds: this.feedsFor(r.id),
    };
  }

  #reindexFts(r: Pick<SpaceRow, "id" | "title" | "description" | "tags_json" | "fallback_text" | "trashed_at">): void {
    this.#db.run("DELETE FROM space_fts WHERE space_id = ?", r.id);
    if (r.trashed_at !== null) return;
    const tags = parseStringArray(r.tags_json).join(" ");
    this.#db.run(
      "INSERT INTO space_fts (space_id, title, description, tags, fallback_text) VALUES (?, ?, ?, ?, ?)",
      r.id,
      ftsText(r.title),
      ftsText(r.description),
      ftsText(tags),
      ftsText(r.fallback_text),
    );
  }

  #pruneOldRevisionSnapshots(spaceId: string, headRevision: number): void {
    const cutoff = headRevision - SURFACE_LIMITS.revisionsKept;
    if (cutoff <= 0) return;
    this.#db.run(
      "UPDATE space_revisions SET components_json = NULL, data_model_json = NULL, canvas_html = NULL, fallback_text = NULL WHERE space_id = ? AND revision <= ?",
      spaceId,
      cutoff,
    );
  }

  // ---- scoping & access --------------------------------------------------------------------------------------------

  resolveScope(agentId: string): SpaceScope {
    const caps = this.#store.agents.agentCapabilities(agentId);
    const rawIds = this.#store.agents.agentAllowedSpaceIds(agentId);
    if (rawIds === null) {
      return { access: caps.spaces, allowedIds: null, isScoped: false };
    }
    return { access: caps.spaces, allowedIds: new Set(rawIds), isScoped: true };
  }

  isAccessible(agentId: string, spaceId: string): boolean {
    const scope = this.resolveScope(agentId);
    if (scope.access === "off") return false;
    if (!this.liveRow(spaceId)) return false;
    return scope.allowedIds === null || scope.allowedIds.has(spaceId);
  }

  getAccess(spaceId: string): SpaceAccessEntry[] {
    if (!this.liveRow(spaceId)) throw notFound("Space not found.");
    return this.#store.agents.listAgents().map((agent) => {
      const capability = agent.capabilities?.spaces ?? "read_write";
      const scopeMode = agent.allowedSpaceIds == null ? "all" : "selected";
      const hasAccess =
        capability !== "off" && (agent.allowedSpaceIds == null || agent.allowedSpaceIds.includes(spaceId));
      return {
        agentId: agent.id,
        agentName: agent.name,
        agentAvatar: agent.avatar,
        capability,
        scopeMode,
        hasAccess,
      };
    });
  }

  updateAccess(spaceId: string, updates: readonly { agentId: string; allow: boolean }[]): SpaceAccessEntry[] {
    if (!this.liveRow(spaceId)) throw notFound("Space not found.");
    this.#store.tx(() => {
      for (const { agentId, allow } of updates) {
        const agent = this.#store.agents.getAgent(agentId);
        if (!agent) throw notFound(`Agent ${agentId} not found.`);
        const capability = agent.capabilities?.spaces ?? "read_write";
        const currentIds = agent.allowedSpaceIds ?? null;
        if (allow) {
          if (capability === "off") {
            this.#store.agents.updateAgentSettings(agentId, { capabilities: { spaces: "read_write" } });
          }
          if (currentIds !== null && !currentIds.includes(spaceId)) {
            this.#store.agents.updateAgentSettings(agentId, { allowedSpaceIds: [...currentIds, spaceId] });
          }
        } else {
          if (currentIds === null) {
            const otherLiveIds = this.#db
              .all<{ id: string }>("SELECT id FROM spaces WHERE trashed_at IS NULL AND id != ?", spaceId)
              .map((r) => r.id);
            this.#store.agents.updateAgentSettings(agentId, { allowedSpaceIds: otherLiveIds });
          } else if (currentIds.includes(spaceId)) {
            this.#store.agents.updateAgentSettings(agentId, {
              allowedSpaceIds: currentIds.filter((id) => id !== spaceId),
            });
          }
        }
      }
    });
    return this.getAccess(spaceId);
  }

  // ---- queries -----------------------------------------------------------------------------------------------------

  list(
    options: {
      status?: SpaceStatus | "all";
      query?: string;
      tag?: string;
      allowedSpaceIds?: ReadonlySet<string> | null;
      limit?: number;
      offset?: number;
    } = {},
  ): SpaceListResponse {
    const trashedCount = this.#db.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM spaces WHERE trashed_at IS NOT NULL",
    )!.n;
    if (options.allowedSpaceIds && options.allowedSpaceIds.size === 0) {
      return { spaces: [], trashedCount };
    }
    const query = options.query?.trim() ?? "";
    const status = options.status ?? "active";
    const tagFilter = options.tag?.trim().normalize("NFKC").toLowerCase() ?? "";

    let rows: SpaceRow[];
    if (query) {
      const expr = matchExpr(query);
      if (!expr) {
        rows = [];
      } else {
        rows = this.#db.all<SpaceRow>(
          `SELECT s.* FROM space_fts f
           JOIN spaces s ON s.id = f.space_id
           WHERE space_fts MATCH ? AND s.trashed_at IS NULL
           ORDER BY bm25(space_fts), s.updated_at DESC`,
          expr,
        );
      }
    } else {
      rows = this.#db.all<SpaceRow>(
        "SELECT * FROM spaces WHERE trashed_at IS NULL ORDER BY pinned DESC, updated_at DESC, id ASC",
      );
    }

    const filtered = rows.filter((r) => {
      if (options.allowedSpaceIds && !options.allowedSpaceIds.has(r.id)) return false;
      if (status !== "all" && r.status !== status) return false;
      if (tagFilter) {
        const tags = parseStringArray(r.tags_json).map((t) => t.normalize("NFKC").toLowerCase());
        if (!tags.includes(tagFilter)) return false;
      }
      return true;
    });

    const offset = Math.max(0, options.offset ?? 0);
    const limit = Math.max(1, Math.min(200, options.limit ?? 100));
    return {
      spaces: filtered.slice(offset, offset + limit).map((r) => this.#toSummary(r)),
      trashedCount,
    };
  }

  search(options: {
    query?: string;
    tags?: readonly string[];
    status?: SpaceStatus | "all";
    limit?: number;
    allowedSpaceIds?: ReadonlySet<string> | null;
  }): SpaceSummary[] {
    if (options.allowedSpaceIds && options.allowedSpaceIds.size === 0) return [];
    const status = options.status ?? "active";
    const limit = Math.max(1, Math.min(50, options.limit ?? 20));
    const wantTags = (options.tags ?? []).map((t) => t.trim().normalize("NFKC").toLowerCase()).filter(Boolean);
    const query = options.query?.trim() ?? "";

    let rows: SpaceRow[];
    if (query) {
      const expr = matchExpr(query);
      if (!expr) return [];
      rows = this.#db.all<SpaceRow>(
        `SELECT s.* FROM space_fts f
         JOIN spaces s ON s.id = f.space_id
         WHERE space_fts MATCH ? AND s.trashed_at IS NULL
         ORDER BY bm25(space_fts), s.updated_at DESC`,
        expr,
      );
    } else {
      rows = this.#db.all<SpaceRow>(
        "SELECT * FROM spaces WHERE trashed_at IS NULL ORDER BY pinned DESC, updated_at DESC, id ASC",
      );
    }

    const out: SpaceSummary[] = [];
    for (const r of rows) {
      if (options.allowedSpaceIds && !options.allowedSpaceIds.has(r.id)) continue;
      if (status !== "all" && r.status !== status) continue;
      if (wantTags.length > 0) {
        const have = new Set(parseStringArray(r.tags_json).map((t) => t.normalize("NFKC").toLowerCase()));
        if (!wantTags.every((t) => have.has(t))) continue;
      }
      out.push(this.#toSummary(r));
      if (out.length >= limit) break;
    }
    return out;
  }

  tags(): string[] {
    const rows = this.#db.all<{ tags_json: string }>("SELECT tags_json FROM spaces WHERE trashed_at IS NULL");
    const byKey = new Map<string, string>();
    for (const r of rows) {
      for (const tag of parseStringArray(r.tags_json)) {
        const key = tag.normalize("NFKC").toLowerCase();
        if (!byKey.has(key)) byKey.set(key, tag);
      }
    }
    return [...byKey.values()].sort((a, b) => a.localeCompare(b));
  }

  listTrash(): SpaceSummary[] {
    return this.#db
      .all<SpaceRow>("SELECT * FROM spaces WHERE trashed_at IS NOT NULL ORDER BY trashed_at DESC")
      .map((r) => this.#toSummary(r));
  }

  get(id: string): SpaceDetail {
    const row = this.liveRow(id);
    if (!row) throw notFound("Space not found.");
    return this.#toDetail(row);
  }

  getRevision(id: string, revision: number): SpaceRevision {
    const row = this.liveRow(id);
    if (!row) throw notFound("Space not found.");
    const revRow = this.#db.get<SpaceRevisionRow>(
      "SELECT * FROM space_revisions WHERE space_id = ? AND revision = ?",
      id,
      revision,
    );
    if (!revRow) throw notFound(`Revision ${revision} not found.`);
    return this.#toRevision(revRow);
  }

  // ---- mutations ---------------------------------------------------------------------------------------------------

  create(input: CreateSpaceInput): SpaceDetail {
    const title = normalizeTitle(input.title);
    const description = normalizeDescription(input.description);
    const tags = normalizeTags(input.tags);
    const pinScheduleJson = (() => {
      try {
        return validatePinScheduleJson(input.pinScheduleJson);
      } catch (e) {
        throw new Invalid(e instanceof Error ? e.message : "Invalid pinScheduleJson.");
      }
    })();
    const now = this.#now();
    const id = newId("spc", now);
    const viewKind: SpaceViewKind = input.viewKind ?? (input.canvasHtml !== undefined ? "canvas" : "a2ui");
    const dataModel = input.dataModel ?? {};
    let components: A2uiComponent[];
    let canvasHtml: string | null = null;
    let fallback: string;

    if (viewKind === "canvas") {
      const checked = validateCanvasHtml(input.canvasHtml ?? defaultBlankCanvasHtml(title));
      if (!checked.ok) throw new SpaceValidationError(checked.errors);
      validateCanvasDataModel(dataModel);
      canvasHtml = checked.html;
      components = input.components ?? [{ id: "root", component: "Column", children: [] }];
      fallback = normalizeCanvasFallback(input.fallback, title, description, dataModel);
    } else {
      components = input.components ?? defaultComponents(title, description);
      const errors = validateSpaceA2ui(id, components, dataModel);
      if (errors.length > 0) throw new SpaceValidationError(errors);
      fallback = surfaceFallback(title, components, dataModel);
    }

    const canvasAllowCdn = viewKind === "canvas" && input.canvasAllowCdn === true ? 1 : 0;
    const taint: TaintLabel[] = input.context.hadOutsideContent ? ["external"] : [];
    const componentsJson = JSON.stringify(components);
    const dataModelJson = JSON.stringify(dataModel);
    const tagsJson = JSON.stringify(tags);
    const lastViewed = input.context.actorKind === "user" ? 1 : 0;
    const createdSummary =
      viewKind === "canvas"
        ? "Created custom canvas workspace"
        : `Created with ${components.length} component${components.length === 1 ? "" : "s"}`;

    this.#store.tx(() => {
      this.#db.run(
        `INSERT INTO spaces (
          id, title, description, tags_json, status, pinned, pin_schedule_json, view_kind,
          catalog_id, protocol_version, components_json, data_model_json, canvas_html, canvas_allow_cdn,
          fallback_text, revision, last_viewed_revision, paired_agent_id, paired_session_id, taint_json,
          created_at, updated_at, trashed_at
        ) VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, NULL)`,
        id,
        title,
        description,
        tagsJson,
        input.pinned ? 1 : 0,
        pinScheduleJson,
        viewKind,
        SURFACE_CATALOG_ID,
        A2UI_VERSION,
        componentsJson,
        dataModelJson,
        canvasHtml,
        canvasAllowCdn,
        fallback,
        lastViewed,
        input.pairedAgentId ?? null,
        input.pairedSessionId ?? null,
        JSON.stringify(taint),
        now,
        now,
      );
      this.#db.run(
        `INSERT INTO space_revisions (
          space_id, revision, actor_kind, actor_id, session_id, run_id, tool_call_id,
          had_outside_content, summary, changed_paths_json, components_json, data_model_json, canvas_html,
          fallback_text, created_at
        ) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?, ?)`,
        id,
        input.context.actorKind,
        input.context.actorId,
        input.context.sessionId ?? null,
        input.context.runId ?? null,
        input.context.toolCallId ?? null,
        input.context.hadOutsideContent ? 1 : 0,
        createdSummary,
        componentsJson,
        dataModelJson,
        canvasHtml,
        writtenFallback({ title, description, fallback_text: fallback, view_kind: viewKind }),
        now,
      );
      this.#reindexFts({
        id,
        title,
        description,
        tags_json: tagsJson,
        fallback_text: fallback,
        trashed_at: null,
      });
    });
    this.#emit(id);
    return this.get(id);
  }

  update(id: string, input: UpdateSpaceContentInput): SpaceDetail {
    const detail = this.#store.tx(() => {
      const row = this.liveRow(id);
      if (!row) throw notFound("Space not found.");
      if (row.status === "archived" && input.status !== "active") {
        throw new HttpError(
          409,
          "space_archived",
          'This Space is archived and read-only. Set status to "active" in the same update to change it.',
        );
      }
      if (input.baseRevision !== row.revision) {
        throw new SpaceConflictError(row.revision, this.#toDetail(row));
      }
      const nextTitle = input.title !== undefined ? normalizeTitle(input.title) : row.title;
      const nextDescription =
        input.description !== undefined ? normalizeDescription(input.description) : row.description;
      const nextTags = input.tags !== undefined ? normalizeTags(input.tags) : parseStringArray(row.tags_json);
      const nextStatus: SpaceStatus = input.status ?? row.status;
      const nextViewKind: SpaceViewKind = input.viewKind ?? (input.canvasHtml !== undefined ? "canvas" : row.view_kind);
      const currentComponents = JSON.parse(row.components_json) as A2uiComponent[];
      const currentData = JSON.parse(row.data_model_json) as SurfaceDataModel;

      const nextComponents = input.components ?? currentComponents;
      let nextData = input.dataModel !== undefined ? structuredClone(input.dataModel) : currentData;
      let changedPaths: string[] = [];
      if (input.dataOps && input.dataOps.length > 0) {
        const applied = applyDataOps(nextData, input.dataOps);
        nextData = applied.dataModel;
        changedPaths = applied.changedPaths;
      } else if (input.dataModel !== undefined) {
        changedPaths = ["/"];
      }

      let nextCanvasHtml: string | null = nextViewKind === "canvas" ? row.canvas_html : null;
      let nextFallback: string;
      if (nextViewKind === "canvas") {
        const rawHtml = input.canvasHtml ?? row.canvas_html;
        if (rawHtml !== null) {
          const checked = validateCanvasHtml(rawHtml);
          if (!checked.ok) throw new SpaceValidationError(checked.errors);
          nextCanvasHtml = checked.html;
        } else {
          nextCanvasHtml = defaultBlankCanvasHtml(nextTitle);
        }
        validateCanvasDataModel(nextData);
        nextFallback = nextCanvasFallback(row, input.fallback, nextTitle, nextDescription, nextData);
      } else {
        const errors = validateSpaceA2ui(id, nextComponents, nextData);
        if (errors.length > 0) throw new SpaceValidationError(errors);
        nextFallback = surfaceFallback(nextTitle, nextComponents, nextData);
      }

      const nextRevision = row.revision + 1;
      const now = this.#now();
      const taint = new Set(parseTaint(row.taint_json));
      if (input.context.hadOutsideContent) taint.add("external");
      const componentsJson = JSON.stringify(nextComponents);
      const dataModelJson = JSON.stringify(nextData);
      const tagsJson = JSON.stringify(nextTags);
      const summary =
        input.summary?.trim() ||
        (changedPaths.length > 0
          ? `Updated ${changedPaths.slice(0, 3).join(", ")}${changedPaths.length > 3 ? ` (+${changedPaths.length - 3})` : ""}`
          : input.canvasHtml !== undefined
            ? "Updated custom canvas"
            : input.components
              ? `Updated layout (${nextComponents.length} components)`
              : "Updated Space");

      const nextLastViewed = input.context.actorKind === "user" ? nextRevision : row.last_viewed_revision;

      this.#db.run(
        `UPDATE spaces SET
          title = ?, description = ?, tags_json = ?, status = ?, view_kind = ?,
          components_json = ?, data_model_json = ?, canvas_html = ?, fallback_text = ?,
          revision = ?, last_viewed_revision = ?, taint_json = ?, updated_at = ?
        WHERE id = ?`,
        nextTitle,
        nextDescription,
        tagsJson,
        nextStatus,
        nextViewKind,
        componentsJson,
        dataModelJson,
        nextCanvasHtml,
        nextFallback,
        nextRevision,
        nextLastViewed,
        JSON.stringify([...taint]),
        now,
        id,
      );
      if (nextStatus === "archived") {
        this.#db.run("UPDATE space_feeds SET status = 'paused', updated_at = ? WHERE space_id = ?", now, id);
      } else if (row.status === "archived" && nextStatus === "active") {
        this.#resumeEligibleFeeds(id, now);
      }
      this.#db.run(
        `INSERT INTO space_revisions (
          space_id, revision, actor_kind, actor_id, session_id, run_id, tool_call_id,
          had_outside_content, summary, changed_paths_json, components_json, data_model_json, canvas_html,
          fallback_text, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        nextRevision,
        input.context.actorKind,
        input.context.actorId,
        input.context.sessionId ?? null,
        input.context.runId ?? null,
        input.context.toolCallId ?? null,
        input.context.hadOutsideContent ? 1 : 0,
        summary,
        JSON.stringify(changedPaths),
        componentsJson,
        dataModelJson,
        nextCanvasHtml,
        writtenFallback({
          title: nextTitle,
          description: nextDescription,
          fallback_text: nextFallback,
          view_kind: nextViewKind,
        }),
        now,
      );
      this.#pruneOldRevisionSnapshots(id, nextRevision);
      this.#reindexFts({
        id,
        title: nextTitle,
        description: nextDescription,
        tags_json: tagsJson,
        fallback_text: nextFallback,
        trashed_at: null,
      });
      return this.get(id);
    });
    this.#emit(id);
    return detail;
  }

  mutate(id: string, req: SpaceMutateRequest): SpaceDetail {
    // A repeated request is answered with the Space as it is now. Only the fact that it was applied is kept: a copy of
    // the answer would store the whole Space again on every edit.
    if (this.getCachedRequest(id, "mutate", req.requestId)) return this.get(id);

    const detail = this.#store.tx(() => {
      const row = this.liveRow(id);
      if (!row) throw notFound("Space not found.");
      if (row.status === "archived") {
        throw new HttpError(409, "space_archived", "This Space is archived. Unarchive it before editing.");
      }
      if (req.baseRevision !== row.revision) {
        throw new SpaceConflictError(row.revision, this.#toDetail(row));
      }

      const components = JSON.parse(row.components_json) as A2uiComponent[];
      const currentData = JSON.parse(row.data_model_json) as SurfaceDataModel;
      const op: SpaceDataOp = {
        op: req.op,
        path: req.path,
        ...(req.value !== undefined ? { value: req.value } : {}),
        ...(req.clearPath !== undefined ? { clearPath: req.clearPath } : {}),
      };
      const { dataModel: nextData, changedPaths } = applyDataOps(currentData, [op]);
      if (row.view_kind === "a2ui") {
        const errors = validateSpaceA2ui(id, components, nextData);
        if (errors.length > 0) throw new SpaceValidationError(errors);
      } else {
        validateCanvasDataModel(nextData);
      }

      const dataModelJson = JSON.stringify(nextData);
      // An edit that changes nothing (a Canvas that saves the same value on every update) is not a revision: each one
      // would push an older revision out of the history.
      if (dataModelJson === JSON.stringify(currentData)) {
        this.saveRequest(id, "mutate", req.requestId, { revision: row.revision });
        return undefined;
      }

      const nextFallback =
        row.view_kind === "canvas"
          ? nextCanvasFallback(row, undefined, row.title, row.description, nextData)
          : surfaceFallback(row.title, components, nextData);
      const nextRevision = row.revision + 1;
      const now = this.#now();
      const summary = `${req.op} ${req.path}`;

      this.#db.run(
        `UPDATE spaces SET
          data_model_json = ?, fallback_text = ?, revision = ?, last_viewed_revision = ?, updated_at = ?
        WHERE id = ?`,
        dataModelJson,
        nextFallback,
        nextRevision,
        nextRevision,
        now,
        id,
      );
      this.#db.run(
        `INSERT INTO space_revisions (
          space_id, revision, actor_kind, actor_id, session_id, run_id, tool_call_id,
          had_outside_content, summary, changed_paths_json, components_json, data_model_json, canvas_html,
          fallback_text, created_at
        ) VALUES (?, ?, 'user', NULL, NULL, NULL, NULL, 0, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        nextRevision,
        summary,
        JSON.stringify(changedPaths),
        row.components_json,
        dataModelJson,
        row.canvas_html,
        writtenFallback({ ...row, fallback_text: nextFallback }),
        now,
      );
      this.#pruneOldRevisionSnapshots(id, nextRevision);
      this.#reindexFts({
        id,
        title: row.title,
        description: row.description,
        tags_json: row.tags_json,
        fallback_text: nextFallback,
        trashed_at: null,
      });
      this.saveRequest(id, "mutate", req.requestId, { revision: nextRevision });
      return this.get(id);
    });
    if (!detail) return this.get(id);
    this.#emit(id);
    return detail;
  }

  updateMetadata(id: string, patch: UpdateSpaceMetadataInput): SpaceDetail {
    const detail = this.#store.tx(() => {
      const row = this.liveRow(id);
      if (!row) throw notFound("Space not found.");
      const nextTitle = patch.title !== undefined ? normalizeTitle(patch.title) : row.title;
      const nextDesc = patch.description !== undefined ? normalizeDescription(patch.description) : row.description;
      const nextTags = patch.tags !== undefined ? normalizeTags(patch.tags) : parseStringArray(row.tags_json);
      const nextStatus: SpaceStatus = patch.status ?? row.status;
      const nextPinned = patch.pinned !== undefined ? (patch.pinned ? 1 : 0) : row.pinned;
      const nextSchedule = (() => {
        if (patch.pinScheduleJson === undefined) return row.pin_schedule_json;
        try {
          return validatePinScheduleJson(patch.pinScheduleJson);
        } catch (e) {
          throw new Invalid(e instanceof Error ? e.message : "Invalid pinScheduleJson.");
        }
      })();
      const nextPairedAgent = patch.pairedAgentId !== undefined ? patch.pairedAgentId : row.paired_agent_id;
      const nextAllowCdn = patch.canvasAllowCdn !== undefined ? (patch.canvasAllowCdn ? 1 : 0) : row.canvas_allow_cdn;
      const now = this.#now();
      const components = JSON.parse(row.components_json) as A2uiComponent[];
      const dataModel = JSON.parse(row.data_model_json) as SurfaceDataModel;
      const nextFallback =
        row.view_kind === "canvas"
          ? nextCanvasFallback(row, undefined, nextTitle, nextDesc, dataModel)
          : nextTitle !== row.title
            ? surfaceFallback(nextTitle, components, dataModel)
            : row.fallback_text;
      // The paired chat is a chat with one agent, so another agent starts another one.
      const pairedSession = row.paired_session_id
        ? this.#db.get<{ agent_id: string }>("SELECT agent_id FROM sessions WHERE id = ?", row.paired_session_id)
        : undefined;
      const keepsSession =
        nextPairedAgent === row.paired_agent_id ||
        pairedSession?.agent_id === (nextPairedAgent ?? this.#store.agents.companion().agentId);
      const tagsJson = JSON.stringify(nextTags);

      this.#db.run(
        `UPDATE spaces SET
          title = ?, description = ?, tags_json = ?, status = ?, pinned = ?,
          pin_schedule_json = ?, paired_agent_id = ?, paired_session_id = ?, canvas_allow_cdn = ?, fallback_text = ?, updated_at = ?
        WHERE id = ?`,
        nextTitle,
        nextDesc,
        tagsJson,
        nextStatus,
        nextPinned,
        nextSchedule,
        nextPairedAgent,
        keepsSession ? row.paired_session_id : null,
        nextAllowCdn,
        nextFallback,
        now,
        id,
      );
      if (nextStatus === "archived") {
        this.#db.run("UPDATE space_feeds SET status = 'paused', updated_at = ? WHERE space_id = ?", now, id);
      } else if (row.status === "archived" && nextStatus === "active") {
        this.#resumeEligibleFeeds(id, now);
      }
      this.#reindexFts({
        id,
        title: nextTitle,
        description: nextDesc,
        tags_json: tagsJson,
        fallback_text: nextFallback,
        trashed_at: null,
      });
      return this.get(id);
    });
    this.#emit(id);
    return detail;
  }

  setPairedSession(id: string, agentId: string, sessionId: string): void {
    this.#db.run(
      "UPDATE spaces SET paired_agent_id = ?, paired_session_id = ?, updated_at = ? WHERE id = ?",
      agentId,
      sessionId,
      this.#now(),
      id,
    );
    this.#emit(id);
  }

  markViewed(id: string): SpaceDetail {
    const detail = this.#store.tx(() => {
      const row = this.liveRow(id);
      if (!row) throw notFound("Space not found.");
      if (row.last_viewed_revision !== row.revision) {
        this.#db.run("UPDATE spaces SET last_viewed_revision = ? WHERE id = ?", row.revision, id);
      }
      return this.get(id);
    });
    this.#emit(id);
    return detail;
  }

  restoreRevision(id: string, revision: number, context: SpaceWriteContext): SpaceDetail {
    const detail = this.#store.tx(() => {
      const row = this.liveRow(id);
      if (!row) throw notFound("Space not found.");
      const target = this.#db.get<SpaceRevisionRow>(
        "SELECT * FROM space_revisions WHERE space_id = ? AND revision = ?",
        id,
        revision,
      );
      if (!target) throw notFound(`Revision ${revision} not found.`);
      if (!target.components_json || !target.data_model_json) {
        throw new Invalid(
          `Revision ${revision} snapshot was pruned past the ${SURFACE_LIMITS.revisionsKept}-revision window.`,
        );
      }
      const components = JSON.parse(target.components_json) as A2uiComponent[];
      const dataModel = JSON.parse(target.data_model_json) as SurfaceDataModel;
      const nextViewKind: SpaceViewKind = target.canvas_html !== null ? "canvas" : "a2ui";
      const fallback =
        nextViewKind === "canvas"
          ? nextCanvasFallback(row, target.fallback_text ?? undefined, row.title, row.description, dataModel)
          : surfaceFallback(row.title, components, dataModel);
      const nextRevision = row.revision + 1;
      const now = this.#now();

      this.#db.run(
        `UPDATE spaces SET
          view_kind = ?, components_json = ?, data_model_json = ?, canvas_html = ?, fallback_text = ?,
          revision = ?, last_viewed_revision = ?, updated_at = ?
        WHERE id = ?`,
        nextViewKind,
        target.components_json,
        target.data_model_json,
        target.canvas_html,
        fallback,
        nextRevision,
        context.actorKind === "user" ? nextRevision : row.last_viewed_revision,
        now,
        id,
      );
      this.#db.run(
        `INSERT INTO space_revisions (
          space_id, revision, actor_kind, actor_id, session_id, run_id, tool_call_id,
          had_outside_content, summary, changed_paths_json, components_json, data_model_json, canvas_html,
          fallback_text, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '["/"]', ?, ?, ?, ?, ?)`,
        id,
        nextRevision,
        context.actorKind,
        context.actorId,
        context.sessionId ?? null,
        context.runId ?? null,
        context.toolCallId ?? null,
        target.had_outside_content,
        `Restored revision ${revision}`,
        target.components_json,
        target.data_model_json,
        target.canvas_html,
        writtenFallback({ ...row, fallback_text: fallback, view_kind: nextViewKind }),
        now,
      );
      this.#pruneOldRevisionSnapshots(id, nextRevision);
      this.#reindexFts({
        id,
        title: row.title,
        description: row.description,
        tags_json: row.tags_json,
        fallback_text: fallback,
        trashed_at: null,
      });
      return this.get(id);
    });
    this.#emit(id);
    return detail;
  }

  trash(id: string): SpaceDetail {
    const detail = this.#store.tx(() => {
      const row = this.liveRow(id);
      if (!row) throw notFound("Space not found.");
      const now = this.#now();
      this.#db.run("UPDATE spaces SET trashed_at = ?, pinned = 0, updated_at = ? WHERE id = ?", now, now, id);
      this.#db.run("UPDATE space_feeds SET status = 'paused', updated_at = ? WHERE space_id = ?", now, id);
      this.#db.run("DELETE FROM space_fts WHERE space_id = ?", id);
      return this.#toDetail(this.row(id)!);
    });
    this.#emit(id);
    return detail;
  }

  restore(id: string): SpaceDetail {
    const detail = this.#store.tx(() => {
      const row = this.row(id);
      if (!row || row.trashed_at === null) throw notFound("Trashed Space not found.");
      const now = this.#now();
      this.#db.run("UPDATE spaces SET trashed_at = NULL, updated_at = ? WHERE id = ?", now, id);
      if (row.status === "active") this.#resumeEligibleFeeds(id, now);
      const restored = this.row(id)!;
      this.#reindexFts(restored);
      return this.#toDetail(restored);
    });
    this.#emit(id);
    return detail;
  }

  #resumeEligibleFeeds(spaceId: string, now: number): void {
    this.#db.run(
      `UPDATE space_feeds
       SET status = CASE WHEN last_error IS NOT NULL THEN 'error' ELSE 'idle' END,
           updated_at = ?
       WHERE space_id = ?
         AND status = 'paused'
         AND failures < ?`,
      now,
      spaceId,
      FEED_FAILURES_BEFORE_PAUSE,
    );
  }

  purge(id: string): void {
    this.#store.tx(() => {
      const row = this.row(id);
      if (!row) throw notFound("Space not found.");
      this.#db.run("DELETE FROM space_fts WHERE space_id = ?", id);
      this.#db.run("DELETE FROM space_calls WHERE space_id = ?", id);
      this.#db.run("DELETE FROM spaces WHERE id = ?", id);
      this.#db.run("UPDATE triggers SET space_id = NULL WHERE space_id = ?", id);
      this.#store.agents.removeSpaceFromAgentAllowLists(id);
    });
    this.#emit(id);
  }

  purgeExpiredTrash(): number {
    const cutoff = this.#now() - SPACE_TRASH_KEEP_MS;
    const expired = this.#db.all<{ id: string }>(
      "SELECT id FROM spaces WHERE trashed_at IS NOT NULL AND trashed_at <= ?",
      cutoff,
    );
    for (const row of expired) this.purge(row.id);
    return expired.length;
  }

  // ---- idempotency caches ------------------------------------------------------------------------------------------

  getCachedToolCall<T>(toolCallId: string): T | undefined {
    const row = this.#db.get<{ result_json: string }>(
      "SELECT result_json FROM space_calls WHERE tool_call_id = ?",
      toolCallId,
    );
    if (!row) return undefined;
    try {
      return JSON.parse(row.result_json) as T;
    } catch {
      return undefined;
    }
  }

  saveToolCall(toolCallId: string, spaceId: string, revision: number, result: unknown): void {
    this.#db.run(
      "INSERT OR IGNORE INTO space_calls (tool_call_id, space_id, revision, result_json, created_at) VALUES (?, ?, ?, ?, ?)",
      toolCallId,
      spaceId,
      revision,
      JSON.stringify(result),
      this.#now(),
    );
  }

  getCachedRequest<T>(spaceId: string, kind: "mutate" | "action", requestId: string): T | undefined {
    const row = this.#db.get<{ result_json: string }>(
      "SELECT result_json FROM space_requests WHERE space_id = ? AND kind = ? AND request_id = ?",
      spaceId,
      kind,
      requestId,
    );
    if (!row) return undefined;
    try {
      return JSON.parse(row.result_json) as T;
    } catch {
      return undefined;
    }
  }

  saveRequest(spaceId: string, kind: "mutate" | "action", requestId: string, result: unknown): void {
    this.#db.run(
      "INSERT OR IGNORE INTO space_requests (space_id, kind, request_id, result_json, created_at) VALUES (?, ?, ?, ?, ?)",
      spaceId,
      kind,
      requestId,
      JSON.stringify(result),
      this.#now(),
    );
  }
}
