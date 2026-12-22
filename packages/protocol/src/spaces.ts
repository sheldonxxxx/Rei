// Spaces: persistent, cross-session A2UI v1.0 workspaces with structured data, revision history,
// direct user mutations, paired sessions, and per-agent visibility controls.

import type { ReadWriteAccess } from "./capabilities.ts";
import type { AgentId, MessageId, RunId, SessionId, TaintLabel } from "./entities.ts";
import type { A2uiAction, A2uiComponent, SurfaceDataModel } from "./surfaces.ts";

export type SpaceStatus = "active" | "archived";
export type SpaceViewKind = "a2ui" | "canvas";
export type SpaceActorKind = "user" | "agent" | "trigger" | "feed";
export type SpaceDataOpKind = "set" | "toggle" | "append" | "remove";

export const SPACE_CANVAS_LIMITS = {
  htmlBytes: 128_000,
  fallbackChars: 8_000,
} as const;

export const SPACE_CANVAS_CDN_ORIGINS = [
  "https://cdn.jsdelivr.net",
  "https://unpkg.com",
  "https://esm.sh",
  "https://cdnjs.cloudflare.com",
] as const;

export interface SpaceActor {
  kind: SpaceActorKind;
  id: string | null;
  name: string;
}

export interface SpaceDataOp {
  op: SpaceDataOpKind;
  /** JSON Pointer path into the Space's dataModel, starting with "/". */
  path: string;
  /** Required for `set` and `append`. */
  value?: unknown;
  /** Optional JSON Pointer path to clear (e.g. set to "") after an `append`. */
  clearPath?: string;
}

export type SpaceFeedSourceKind = "connector_tool" | "worker_session";
export type SpaceFeedStatus = "idle" | "syncing" | "error" | "paused";

export interface SpaceFeedConfig {
  connectorId?: string;
  tool?: string;
  args?: Record<string, unknown>;
  /** Optional dot or JSON Pointer path within the tool's JSON result to extract. */
  transformPath?: string;
  agentId?: AgentId;
  sessionId?: SessionId;
  /** Prompt for scheduled or manual `worker_session` feeds. */
  prompt?: string;
}

export interface SpaceFeed {
  id: string;
  spaceId: string;
  targetPath: string;
  sourceKind: SpaceFeedSourceKind;
  config: SpaceFeedConfig;
  intervalSec: number | null;
  status: SpaceFeedStatus;
  lastSyncedAt: number | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface SpaceSummary {
  id: string;
  title: string;
  description: string;
  tags: string[];
  status: SpaceStatus;
  pinned: boolean;
  pinScheduleJson: string | null;
  viewKind: SpaceViewKind;
  canvasAllowCdn: boolean;
  canvasCdnHosts: string[];
  revision: number;
  lastViewedRevision: number;
  hasUnreadChanges: boolean;
  taint: TaintLabel[];
  pairedAgentId: AgentId | null;
  pairedSessionId: SessionId | null;
  createdAt: number;
  updatedAt: number;
  trashedAt: number | null;
}

export interface SpaceRevision {
  spaceId: string;
  revision: number;
  actor: SpaceActor;
  sessionId: SessionId | null;
  sessionTitle: string | null;
  runId: RunId | null;
  toolCallId: string | null;
  hadOutsideContent: boolean;
  summary: string;
  changedPaths: string[];
  createdAt: number;
  /** Present for revisions within the kept snapshot window, when one revision is read. A Space's list leaves it out. */
  components?: A2uiComponent[];
  /** As `components`. */
  dataModel?: SurfaceDataModel;
  /** As `components`, for canvas revisions. */
  canvasHtml?: string | null;
}

export interface SpaceDetail {
  space: SpaceSummary;
  catalogId: string;
  protocolVersion: string;
  components: A2uiComponent[];
  dataModel: SurfaceDataModel;
  canvasHtml?: string | null;
  fallback: string;
  /** The last 100, newest first, without their snapshots: `GET /api/spaces/:id/revisions/:revision` returns those. */
  revisions: SpaceRevision[];
  feeds: SpaceFeed[];
}

export interface SpaceListResponse {
  spaces: SpaceSummary[];
  trashedCount: number;
}

export interface SpaceTrashResponse {
  spaces: SpaceSummary[];
}

export interface SpaceTagsResponse {
  tags: string[];
}

export interface SpaceResponse {
  space: SpaceDetail;
}

export interface SpaceRevisionResponse {
  revision: SpaceRevision;
}

export interface CreateSpaceRequest {
  title: string;
  description?: string;
  tags?: string[];
  pinned?: boolean;
  pinScheduleJson?: string | null;
  pairedAgentId?: AgentId | null;
  viewKind?: SpaceViewKind;
  blueprintId?: string;
  components?: A2uiComponent[];
  dataModel?: SurfaceDataModel;
  canvasHtml?: string;
  canvasAllowCdn?: boolean;
  fallback?: string;
}

export interface UpdateSpaceRequest {
  title?: string;
  description?: string;
  tags?: string[];
  status?: SpaceStatus;
  pinned?: boolean;
  pinScheduleJson?: string | null;
  pairedAgentId?: AgentId | null;
  canvasAllowCdn?: boolean;
}

export interface SpaceMutateRequest {
  requestId: string;
  baseRevision: number;
  op: SpaceDataOpKind;
  path: string;
  value?: unknown;
  clearPath?: string;
}

export interface SpaceMutateResponse {
  space: SpaceDetail;
}

export interface SpaceActionRequest {
  requestId: string;
  revision: number;
  action: A2uiAction;
  dataModel: SurfaceDataModel;
}

export interface SpaceActionResponse {
  sessionId: SessionId;
  messageId: MessageId;
  runId: RunId;
}

export interface RestoreSpaceRevisionRequest {
  revision: number;
}

export interface PurgeSpaceRequest {
  confirm?: boolean;
}

export interface SpaceAccessEntry {
  agentId: AgentId;
  agentName: string;
  agentAvatar: string;
  capability: ReadWriteAccess;
  scopeMode: "all" | "selected";
  hasAccess: boolean;
}

export interface SpaceAccessResponse {
  agents: SpaceAccessEntry[];
}

export interface UpdateSpaceAccessRequest {
  updates: { agentId: AgentId; allow: boolean }[];
}

export interface SpaceFeedsResponse {
  feeds: SpaceFeed[];
}

export interface CreateSpaceFeedRequest {
  targetPath: string;
  sourceKind: SpaceFeedSourceKind;
  config: SpaceFeedConfig;
  intervalSec?: number | null;
}

export interface SpaceBlueprintSummary {
  id: string;
  source: "builtin" | "skill";
  skillId?: string;
  name: string;
  description: string;
  viewKind: SpaceViewKind;
  tags: string[];
}

export interface SpaceBlueprintsResponse {
  blueprints: SpaceBlueprintSummary[];
}

export interface SpaceFeedResponse {
  feed: SpaceFeed;
}

export interface EnsureSpacePairedSessionRequest {
  agentId?: AgentId;
}

export interface SpacePairedSessionResponse {
  sessionId: SessionId;
  agentId: AgentId;
}
