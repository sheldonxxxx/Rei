// Spaces contracts (docs/spaces.md). Request and response types live in ../spaces.ts as interfaces;
// each schema here is checked against its interface at compile time via Same.
import {
  arr,
  bool,
  int,
  map,
  nullable,
  num,
  obj,
  oneOf,
  opt,
  type Static,
  str,
  unknown,
} from "@earendil-works/pi-schema";
import type {
  CreateSpaceFeedRequest,
  CreateSpaceRequest,
  EnsureSpacePairedSessionRequest,
  PurgeSpaceRequest,
  RestoreSpaceRevisionRequest,
  SpaceAccessEntry,
  SpaceAccessResponse,
  SpaceActionRequest,
  SpaceActionResponse,
  SpaceActor,
  SpaceBlueprintSummary,
  SpaceBlueprintsResponse,
  SpaceDataOp,
  SpaceDetail,
  SpaceFeed,
  SpaceFeedConfig,
  SpaceFeedResponse,
  SpaceFeedsResponse,
  SpaceListResponse,
  SpaceMutateRequest,
  SpaceMutateResponse,
  SpacePairedSessionResponse,
  SpaceResponse,
  SpaceRevision,
  SpaceRevisionResponse,
  SpaceSummary,
  SpaceTagsResponse,
  SpaceTrashResponse,
  UpdateSpaceAccessRequest,
  UpdateSpaceRequest,
} from "../spaces.ts";
import { OkSchema } from "./auth.ts";
import { defineRoute, named } from "./define.ts";
import { ReadWriteAccessSchema, TaintLabelSchema } from "./entities.ts";
import type { Same } from "./same.ts";
import { A2uiActionSchema, A2uiComponentSchema } from "./surfaces.ts";

const DataModelSchema = map(unknown());

export const SpaceStatusSchema = oneOf(["active", "archived"]);
export const SpaceViewKindSchema = oneOf(["a2ui", "canvas"]);
export const SpaceActorKindSchema = oneOf(["user", "agent", "trigger", "feed"]);
export const SpaceDataOpKindSchema = oneOf(["set", "toggle", "append", "remove"]);

export const SpaceActorSchema = named(
  "SpaceActor",
  obj({
    kind: SpaceActorKindSchema,
    id: nullable(str()),
    name: str(),
  }),
);
true satisfies Same<Static<typeof SpaceActorSchema>, SpaceActor>;

export const SpaceDataOpSchema = named(
  "SpaceDataOp",
  obj({
    op: SpaceDataOpKindSchema,
    path: str(),
    value: opt(unknown()),
    clearPath: opt(str()),
  }),
);
true satisfies Same<Static<typeof SpaceDataOpSchema>, SpaceDataOp>;

export const SpaceFeedConfigSchema = named(
  "SpaceFeedConfig",
  obj({
    connectorId: opt(str()),
    tool: opt(str()),
    args: opt(DataModelSchema),
    transformPath: opt(str()),
    agentId: opt(str()),
    sessionId: opt(str()),
    prompt: opt(str()),
  }),
);
true satisfies Same<Static<typeof SpaceFeedConfigSchema>, SpaceFeedConfig>;

export const SpaceFeedSchema = named(
  "SpaceFeed",
  obj({
    id: str(),
    spaceId: str(),
    targetPath: str(),
    sourceKind: oneOf(["connector_tool", "worker_session"]),
    config: SpaceFeedConfigSchema,
    intervalSec: nullable(int()),
    status: oneOf(["idle", "syncing", "error", "paused"]),
    lastSyncedAt: nullable(num()),
    lastError: nullable(str()),
    createdAt: num(),
    updatedAt: num(),
  }),
);
true satisfies Same<Static<typeof SpaceFeedSchema>, SpaceFeed>;

export const SpaceSummarySchema = named(
  "SpaceSummary",
  obj({
    id: str(),
    title: str(),
    description: str(),
    tags: arr(str()),
    status: SpaceStatusSchema,
    pinned: bool(),
    pinScheduleJson: nullable(str()),
    viewKind: SpaceViewKindSchema,
    canvasAllowCdn: bool(),
    canvasCdnHosts: arr(str()),
    revision: int({ minimum: 1 }),
    lastViewedRevision: int({ minimum: 0 }),
    hasUnreadChanges: bool(),
    taint: arr(TaintLabelSchema),
    pairedAgentId: nullable(str()),
    pairedSessionId: nullable(str()),
    createdAt: num(),
    updatedAt: num(),
    trashedAt: nullable(num()),
  }),
);
true satisfies Same<Static<typeof SpaceSummarySchema>, SpaceSummary>;

export const SpaceRevisionSchema = named(
  "SpaceRevision",
  obj({
    spaceId: str(),
    revision: int({ minimum: 1 }),
    actor: SpaceActorSchema,
    sessionId: nullable(str()),
    sessionTitle: nullable(str()),
    runId: nullable(str()),
    toolCallId: nullable(str()),
    hadOutsideContent: bool(),
    summary: str(),
    changedPaths: arr(str()),
    createdAt: num(),
    components: opt(arr(A2uiComponentSchema)),
    dataModel: opt(DataModelSchema),
    canvasHtml: opt(nullable(str())),
  }),
);
true satisfies Same<Static<typeof SpaceRevisionSchema>, SpaceRevision>;

export const SpaceDetailSchema = named(
  "SpaceDetail",
  obj({
    space: SpaceSummarySchema,
    catalogId: str(),
    protocolVersion: str(),
    components: arr(A2uiComponentSchema),
    dataModel: DataModelSchema,
    canvasHtml: opt(nullable(str())),
    fallback: str(),
    revisions: arr(SpaceRevisionSchema),
    feeds: arr(SpaceFeedSchema),
  }),
);
true satisfies Same<Static<typeof SpaceDetailSchema>, SpaceDetail>;

export const SpaceListQuerySchema = obj({
  status: opt(oneOf(["active", "archived", "all"])),
  q: opt(str()),
  tag: opt(str()),
});
export const SpaceListResponseSchema = obj({
  spaces: arr(SpaceSummarySchema),
  trashedCount: int({ minimum: 0 }),
});
true satisfies Same<Static<typeof SpaceListResponseSchema>, SpaceListResponse>;

export const SpaceTrashResponseSchema = obj({ spaces: arr(SpaceSummarySchema) });
true satisfies Same<Static<typeof SpaceTrashResponseSchema>, SpaceTrashResponse>;

export const SpaceTagsResponseSchema = obj({ tags: arr(str()) });
true satisfies Same<Static<typeof SpaceTagsResponseSchema>, SpaceTagsResponse>;

export const SpaceResponseSchema = obj({ space: SpaceDetailSchema });
true satisfies Same<Static<typeof SpaceResponseSchema>, SpaceResponse>;

export const SpaceRevisionResponseSchema = obj({ revision: SpaceRevisionSchema });
true satisfies Same<Static<typeof SpaceRevisionResponseSchema>, SpaceRevisionResponse>;

export const CreateSpaceRequestSchema = obj({
  title: str({ minLength: 1, maxLength: 200 }),
  description: opt(str({ maxLength: 500 })),
  tags: opt(arr(str({ minLength: 1, maxLength: 40 }), { maxItems: 20 })),
  pinned: opt(bool()),
  pinScheduleJson: opt(nullable(str({ maxLength: 2000 }))),
  pairedAgentId: opt(nullable(str())),
  viewKind: opt(SpaceViewKindSchema),
  blueprintId: opt(str({ minLength: 1, maxLength: 160 })),
  components: opt(arr(A2uiComponentSchema)),
  dataModel: opt(DataModelSchema),
  canvasHtml: opt(str({ maxLength: 131_072 })),
  canvasAllowCdn: opt(bool()),
  fallback: opt(str({ maxLength: 8_000 })),
});
true satisfies Same<Static<typeof CreateSpaceRequestSchema>, CreateSpaceRequest>;

export const UpdateSpaceRequestSchema = obj({
  title: opt(str({ minLength: 1, maxLength: 200 })),
  description: opt(str({ maxLength: 500 })),
  tags: opt(arr(str({ minLength: 1, maxLength: 40 }), { maxItems: 20 })),
  status: opt(SpaceStatusSchema),
  pinned: opt(bool()),
  pinScheduleJson: opt(nullable(str({ maxLength: 2000 }))),
  pairedAgentId: opt(nullable(str())),
  canvasAllowCdn: opt(bool()),
});
true satisfies Same<Static<typeof UpdateSpaceRequestSchema>, UpdateSpaceRequest>;

export const SpaceMutateRequestSchema = obj({
  requestId: str({ minLength: 1, maxLength: 120 }),
  baseRevision: int({ minimum: 1 }),
  op: SpaceDataOpKindSchema,
  path: str({ minLength: 1, maxLength: 500 }),
  value: opt(unknown()),
  clearPath: opt(str({ minLength: 1, maxLength: 500 })),
});
true satisfies Same<Static<typeof SpaceMutateRequestSchema>, SpaceMutateRequest>;

export const SpaceMutateResponseSchema = obj({ space: SpaceDetailSchema });
true satisfies Same<Static<typeof SpaceMutateResponseSchema>, SpaceMutateResponse>;

export const SpaceActionRequestSchema = obj({
  requestId: str({ minLength: 1, maxLength: 120 }),
  revision: int({ minimum: 1 }),
  action: A2uiActionSchema,
  dataModel: DataModelSchema,
});
true satisfies Same<Static<typeof SpaceActionRequestSchema>, SpaceActionRequest>;

export const SpaceActionResponseSchema = obj({
  sessionId: str(),
  messageId: str(),
  runId: str(),
});
true satisfies Same<Static<typeof SpaceActionResponseSchema>, SpaceActionResponse>;

export const RestoreSpaceRevisionRequestSchema = obj({
  revision: int({ minimum: 1 }),
});
true satisfies Same<Static<typeof RestoreSpaceRevisionRequestSchema>, RestoreSpaceRevisionRequest>;

export const PurgeSpaceRequestSchema = obj({
  confirm: opt(bool()),
});
true satisfies Same<Static<typeof PurgeSpaceRequestSchema>, PurgeSpaceRequest>;

export const SpaceAccessEntrySchema = named(
  "SpaceAccessEntry",
  obj({
    agentId: str(),
    agentName: str(),
    agentAvatar: str(),
    capability: ReadWriteAccessSchema,
    scopeMode: oneOf(["all", "selected"]),
    hasAccess: bool(),
  }),
);
true satisfies Same<Static<typeof SpaceAccessEntrySchema>, SpaceAccessEntry>;

export const SpaceAccessResponseSchema = obj({
  agents: arr(SpaceAccessEntrySchema),
});
true satisfies Same<Static<typeof SpaceAccessResponseSchema>, SpaceAccessResponse>;

export const UpdateSpaceAccessRequestSchema = obj({
  updates: arr(obj({ agentId: str(), allow: bool() })),
});
true satisfies Same<Static<typeof UpdateSpaceAccessRequestSchema>, UpdateSpaceAccessRequest>;

export const SpaceFeedsResponseSchema = obj({
  feeds: arr(SpaceFeedSchema),
});
true satisfies Same<Static<typeof SpaceFeedsResponseSchema>, SpaceFeedsResponse>;

export const CreateSpaceFeedRequestSchema = obj({
  targetPath: str({ minLength: 1, maxLength: 500 }),
  sourceKind: oneOf(["connector_tool", "worker_session"]),
  config: SpaceFeedConfigSchema,
  intervalSec: opt(nullable(int({ minimum: 60, maximum: 86_400 }))),
});
true satisfies Same<Static<typeof CreateSpaceFeedRequestSchema>, CreateSpaceFeedRequest>;

export const SpaceBlueprintSummarySchema = named(
  "SpaceBlueprintSummary",
  obj({
    id: str(),
    source: oneOf(["builtin", "skill"]),
    skillId: opt(str()),
    name: str(),
    description: str(),
    viewKind: SpaceViewKindSchema,
    tags: arr(str()),
  }),
);
true satisfies Same<Static<typeof SpaceBlueprintSummarySchema>, SpaceBlueprintSummary>;

export const SpaceBlueprintsResponseSchema = obj({
  blueprints: arr(SpaceBlueprintSummarySchema),
});
true satisfies Same<Static<typeof SpaceBlueprintsResponseSchema>, SpaceBlueprintsResponse>;

export const SpaceFeedResponseSchema = obj({
  feed: SpaceFeedSchema,
});
true satisfies Same<Static<typeof SpaceFeedResponseSchema>, SpaceFeedResponse>;

export const EnsureSpacePairedSessionRequestSchema = obj({
  agentId: opt(str()),
});
true satisfies Same<Static<typeof EnsureSpacePairedSessionRequestSchema>, EnsureSpacePairedSessionRequest>;

export const SpacePairedSessionResponseSchema = obj({
  sessionId: str(),
  agentId: str(),
});
true satisfies Same<Static<typeof SpacePairedSessionResponseSchema>, SpacePairedSessionResponse>;

export const listSpacesRoute = defineRoute({
  method: "GET",
  path: "/api/spaces",
  tag: "spaces",
  summary: "List live Spaces filtered by status, search query, or tag.",
  query: SpaceListQuerySchema,
  response: SpaceListResponseSchema,
});
export const listSpaceBlueprintsRoute = defineRoute({
  method: "GET",
  path: "/api/spaces/blueprints",
  tag: "spaces",
  summary: "List built-in and skill-provided Space starter blueprints.",
  response: SpaceBlueprintsResponseSchema,
});
export const spaceTrashRoute = defineRoute({
  method: "GET",
  path: "/api/spaces/trash",
  tag: "spaces",
  summary: "List trashed Spaces.",
  response: SpaceTrashResponseSchema,
});
export const spaceTagsRoute = defineRoute({
  method: "GET",
  path: "/api/spaces/tags",
  tag: "spaces",
  summary: "List distinct tags across live Spaces.",
  response: SpaceTagsResponseSchema,
});
export const createSpaceRoute = defineRoute({
  method: "POST",
  path: "/api/spaces",
  tag: "spaces",
  summary: "Create a new Space.",
  body: CreateSpaceRequestSchema,
  response: SpaceResponseSchema,
  status: 201,
});
export const getSpaceRoute = defineRoute({
  method: "GET",
  path: "/api/spaces/:id",
  tag: "spaces",
  summary: "Get one Space with its components, dataModel, fallback, revisions, and feeds.",
  response: SpaceResponseSchema,
});
export const getSpaceCanvasFrameRoute = defineRoute({
  method: "GET",
  path: "/api/spaces/:id/canvas",
  tag: "spaces",
  summary: "Render a Canvas Space document with isolated HTTP CSP for sandboxed iframe embedding.",
  query: obj({
    nonce: str({ minLength: 8, maxLength: 120 }),
    k: opt(str({ maxLength: 120 })),
    scheme: opt(oneOf(["light", "dark"])),
  }),
  raw: { kind: "binary", contentType: "text/html; charset=utf-8" },
});
export const exportSpaceRoute = defineRoute({
  method: "GET",
  path: "/api/spaces/:id/export",
  tag: "spaces",
  summary: "Export a Space as a Markdown document or standalone offline HTML snapshot.",
  query: obj({ format: opt(oneOf(["md", "html"])) }),
  raw: { kind: "binary", contentType: "application/octet-stream" },
});
export const getSpaceRevisionRoute = defineRoute({
  method: "GET",
  path: "/api/spaces/:id/revisions/:revision",
  tag: "spaces",
  summary: "Inspect one historical revision of a Space.",
  response: SpaceRevisionResponseSchema,
});
export const updateSpaceRoute = defineRoute({
  method: "PATCH",
  path: "/api/spaces/:id",
  tag: "spaces",
  summary: "Update Space metadata, status, pinning, or paired agent.",
  body: UpdateSpaceRequestSchema,
  response: SpaceResponseSchema,
});
export const mutateSpaceRoute = defineRoute({
  method: "POST",
  path: "/api/spaces/:id/mutate",
  tag: "spaces",
  summary: "Apply a direct zero-LLM user data mutation against baseRevision.",
  body: SpaceMutateRequestSchema,
  response: SpaceMutateResponseSchema,
});
export const spaceActionRoute = defineRoute({
  method: "POST",
  path: "/api/spaces/:id/actions",
  tag: "spaces",
  summary: "Dispatch an interactive A2UI action to the Space's paired chat session.",
  body: SpaceActionRequestSchema,
  response: SpaceActionResponseSchema,
});
export const markSpaceViewedRoute = defineRoute({
  method: "POST",
  path: "/api/spaces/:id/viewed",
  tag: "spaces",
  summary: "Mark the Space's current revision as viewed.",
  response: SpaceResponseSchema,
});
export const restoreSpaceRevisionRoute = defineRoute({
  method: "POST",
  path: "/api/spaces/:id/restore-revision",
  tag: "spaces",
  summary: "Restore a previous Space revision as a new head revision.",
  body: RestoreSpaceRevisionRequestSchema,
  response: SpaceResponseSchema,
});
export const trashSpaceRoute = defineRoute({
  method: "POST",
  path: "/api/spaces/:id/trash",
  tag: "spaces",
  summary: "Move a Space to Trash.",
  response: SpaceResponseSchema,
});
export const restoreSpaceRoute = defineRoute({
  method: "POST",
  path: "/api/spaces/:id/restore",
  tag: "spaces",
  summary: "Restore a Space from Trash.",
  response: SpaceResponseSchema,
});
export const purgeSpaceRoute = defineRoute({
  method: "DELETE",
  path: "/api/spaces/:id",
  tag: "spaces",
  summary: "Permanently delete a Space.",
  body: PurgeSpaceRequestSchema,
  response: OkSchema,
});
export const getSpaceAccessRoute = defineRoute({
  method: "GET",
  path: "/api/spaces/:id/access",
  tag: "spaces",
  summary: "List per-agent visibility settings for this Space.",
  response: SpaceAccessResponseSchema,
});
export const updateSpaceAccessRoute = defineRoute({
  method: "PATCH",
  path: "/api/spaces/:id/access",
  tag: "spaces",
  summary: "Update per-agent visibility for this Space.",
  body: UpdateSpaceAccessRequestSchema,
  response: SpaceAccessResponseSchema,
});
export const listSpaceFeedsRoute = defineRoute({
  method: "GET",
  path: "/api/spaces/:id/feeds",
  tag: "spaces",
  summary: "List feeds attached to a Space.",
  response: SpaceFeedsResponseSchema,
});
export const createSpaceFeedRoute = defineRoute({
  method: "POST",
  path: "/api/spaces/:id/feeds",
  tag: "spaces",
  summary: "Attach a zero-LLM read-only connector feed to a Space.",
  body: CreateSpaceFeedRequestSchema,
  response: SpaceFeedResponseSchema,
  status: 201,
});
export const deleteSpaceFeedRoute = defineRoute({
  method: "DELETE",
  path: "/api/spaces/:id/feeds/:feedId",
  tag: "spaces",
  summary: "Remove a feed from a Space.",
  response: OkSchema,
});
export const refreshSpaceFeedRoute = defineRoute({
  method: "POST",
  path: "/api/spaces/:id/feeds/:feedId/refresh",
  tag: "spaces",
  summary: "Run a connector feed immediately.",
  response: SpaceFeedResponseSchema,
});
export const ensureSpacePairedSessionRoute = defineRoute({
  method: "POST",
  path: "/api/spaces/:id/paired-session",
  tag: "spaces",
  summary: "Create or return the Space's paired chat session.",
  body: EnsureSpacePairedSessionRequestSchema,
  response: SpacePairedSessionResponseSchema,
});

export const spaceRoutes = [
  listSpacesRoute,
  listSpaceBlueprintsRoute,
  spaceTrashRoute,
  spaceTagsRoute,
  createSpaceRoute,
  getSpaceRoute,
  getSpaceCanvasFrameRoute,
  exportSpaceRoute,
  getSpaceRevisionRoute,
  updateSpaceRoute,
  mutateSpaceRoute,
  spaceActionRoute,
  markSpaceViewedRoute,
  restoreSpaceRevisionRoute,
  trashSpaceRoute,
  restoreSpaceRoute,
  purgeSpaceRoute,
  getSpaceAccessRoute,
  updateSpaceAccessRoute,
  listSpaceFeedsRoute,
  createSpaceFeedRoute,
  deleteSpaceFeedRoute,
  refreshSpaceFeedRoute,
  ensureSpacePairedSessionRoute,
] as const;
