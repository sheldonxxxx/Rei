// The "spaces" and "spaces_write" extensions: persistent, cross-session A2UI v1.0 workspaces.
// Reads are read_internal (propagating "external" taint when a Space holds outside content).
// Writes are write_internal: immediate, revisioned, idempotent by toolCallId, and strictly scoped
// per agent (`capabilities.spaces` and `allowedSpaceIds`).

import type { JsonValue } from "@earendil-works/chord/json";
import { StringEnum } from "@earendil-works/pi-ai";
import type { Extension } from "@earendil-works/pi-durable";
import { defineExtension, section } from "@earendil-works/pi-durable";
import { arr, bool, int, map, obj, opt, str, unknown } from "@earendil-works/pi-schema";
import {
  type A2uiComponent,
  pointerGet,
  SPACE_CANVAS_CDN_ORIGINS,
  type SpaceDataOp,
  type SpaceDetail,
  type SpaceStatus,
  type SpaceSummary,
  type SpaceViewKind,
  type SurfaceDataModel,
  type TaintLabel,
} from "@rei/protocol";
import type { HtmlPreviewOptions, HtmlPreviewResult } from "../browser/driver.ts";
import type { LibraryService } from "../library/service.ts";
import { MODEL_AND_SCRIPTS } from "../pi/callers.ts";
import { policyTool, type ToolCatalog } from "../pi/policy-ext.ts";
import { toJson } from "../pi/structured.ts";
import type { AppStore, SessionRow } from "../store/store.ts";
import { catalogNote } from "../surfaces/tools.ts";
import { HttpError } from "../util/errors.ts";
import { renderCanvasPreviewDocument } from "./canvas.ts";
import { preloadCanvasLibraryImages } from "./canvas-files.ts";
import {
  inaccessibleSpace,
  SpaceConflictError,
  type SpaceScope,
  type SpaceService,
  SpaceValidationError,
  type SpaceWriteContext,
} from "./service.ts";

export const SPACES_CONNECTOR = "spaces";

export const SPACES_NOTE = [
  "Spaces are persistent, interactive workspaces across chats (trip planners, project trackers, calculators, dashboards).",
  'A Space renders either as structured A2UI (`viewKind: "a2ui"`) or as a sandboxed HTML/CSS/JS Canvas (`viewKind: "canvas"`).',
  "Use space_list or space_search before creating a Space so you update an existing one instead of duplicating.",
  "Load the rei-spaces skill before creating or restructuring a Space.",
  "Prefer surgical dataOps updates on space_update over rewriting components or canvasHtml, and pass baseRevision from your last space_read.",
  'After creating or updating a Canvas Space (`viewKind: "canvas"`), call space_preview to inspect its rendered screenshot, layout overflow, and console/JS errors before finishing.',
].join(" ");

export const SPACES_READ_ONLY_NOTE = [
  "Spaces are persistent, interactive A2UI workspaces across chats. You have read-only access to Spaces.",
  "Use space_list, space_search, and space_read to inspect accessible Spaces.",
].join(" ");

type ToolPart = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
type ToolText = { output: ToolPart[]; isError?: true; structuredOutput?: JsonValue };
const ok = (text: string, structuredOutput?: unknown): ToolText => ({
  output: [{ type: "text", text }],
  ...(structuredOutput !== undefined ? { structuredOutput: toJson(structuredOutput) } : {}),
});
const fail = (text: string): ToolText => ({ isError: true, output: [{ type: "text", text }] });

const clip = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
const flat = (s: string): string => s.replace(/\s+/g, " ").trim();

export interface SpaceToolsDeps {
  treeId: string;
  store: AppStore;
  spaces: SpaceService;
  catalog: ToolCatalog;
  library?: LibraryService;
  previewHtml?: (opts: HtmlPreviewOptions) => Promise<HtmlPreviewResult>;
}

function formatSpaceLine(s: SpaceSummary): string {
  const flags = [
    s.viewKind === "canvas" ? "canvas" : "",
    s.pinned ? "pinned" : "",
    s.status === "archived" ? "archived" : "",
    s.taint.includes("external") ? "outside content" : "",
  ]
    .filter(Boolean)
    .join(", ");
  const desc = s.description ? ` — ${clip(flat(s.description), 80)}` : "";
  return `- ${flat(s.title)} (${s.id}, r${s.revision}${flags ? `, ${flags}` : ""})${desc}`;
}

export function buildSpacesPointer(spaces: SpaceService, scope: SpaceScope): string {
  if (scope.access === "off") return "";
  if (scope.allowedIds && scope.allowedIds.size === 0) return "";
  const listed = spaces.list({
    status: "active",
    allowedSpaceIds: scope.allowedIds,
    limit: 12,
  }).spaces;
  if (listed.length === 0) return "";
  const lines = ["Accessible Spaces:"];
  let chars = lines[0]!.length;
  for (const s of listed) {
    const line = formatSpaceLine(s);
    if (chars + line.length + 1 > 1_100) break;
    lines.push(line);
    chars += line.length + 1;
  }
  return lines.join("\n");
}

function readIntoSession(store: AppStore, session: SessionRow, space: SpaceSummary): void {
  if (space.taint.length > 0) store.sessions.addTaint(session.id, space.taint);
}

function writeContextOf(store: AppStore, session: SessionRow, toolCallId: string | undefined): SpaceWriteContext {
  const run = store.runningRun(session.id);
  let taint: TaintLabel[] = [];
  try {
    taint = JSON.parse(session.taint) as TaintLabel[];
  } catch {
    taint = [];
  }
  const isTrigger = session.origin === "trigger" && session.trigger_id;
  return {
    actorKind: isTrigger ? "trigger" : "agent",
    actorId: isTrigger ? session.trigger_id : session.agent_id,
    sessionId: session.id,
    runId: run?.id ?? null,
    toolCallId: toolCallId ?? null,
    hadOutsideContent: taint.includes("external"),
  };
}

function explainError(error: unknown): ToolText {
  if (error instanceof SpaceValidationError) {
    return fail(`The Space was not saved. Fix these and retry:\n${error.errors.map((e) => `- ${e}`).join("\n")}`);
  }
  if (error instanceof SpaceConflictError) {
    const dataPreview = clip(JSON.stringify(error.current.dataModel), 2_000);
    return fail(
      `${error.message}\nCurrent dataModel (r${error.revision}): ${dataPreview}\nRetry with baseRevision: ${error.revision}.`,
    );
  }
  if (error instanceof HttpError) return fail(error.message);
  throw error;
}

export function createSpaceExtension(deps: SpaceToolsDeps): Extension {
  const { treeId, store, spaces, catalog, library, previewHtml } = deps;
  const callerOf = (conversationId: unknown): SessionRow | undefined =>
    store.sessions.sessionByConversation(treeId, String(conversationId));
  const guard = (run: () => ToolText): ToolText => {
    try {
      return run();
    } catch (error) {
      return explainError(error);
    }
  };

  const listTool = policyTool(
    catalog,
    {
      actionClass: "read_internal",
      connector: SPACES_CONNECTOR,
      operation: "list",
      summary: () => "List accessible Spaces",
    },
    {
      name: "space_list",
      callers: MODEL_AND_SCRIPTS,
      description:
        "List persistent Spaces accessible to this agent (titles, ids, descriptions, tags, status, and current revision).",
      parameters: obj({
        status: opt(StringEnum(["active", "archived", "all"])),
        limit: opt(int({ minimum: 1, maximum: 100 })),
        offset: opt(int({ minimum: 0 })),
      }),
      replay: "safe",
      execute: async (args, api) =>
        guard(() => {
          const session = callerOf(api.conversationId);
          if (!session) return fail("Session unavailable.");
          const scope = spaces.resolveScope(session.agent_id);
          if (scope.access === "off") return fail("Spaces are disabled for this agent.");
          const res = spaces.list({
            status: (args.status ?? "active") as SpaceStatus | "all",
            allowedSpaceIds: scope.allowedIds,
            ...(args.limit !== undefined ? { limit: args.limit } : {}),
            ...(args.offset !== undefined ? { offset: args.offset } : {}),
          });
          if (res.spaces.length === 0) return ok("No accessible Spaces found.", { spaces: [] });
          const text = res.spaces.map(formatSpaceLine).join("\n");
          return ok(text, { spaces: res.spaces });
        }),
    },
  );

  const readTool = policyTool(
    catalog,
    {
      actionClass: "read_internal",
      connector: SPACES_CONNECTOR,
      operation: "read",
      summary: (a: { spaceId?: string }) => `Read Space ${a.spaceId ?? ""}`.trim(),
    },
    {
      name: "space_read",
      callers: MODEL_AND_SCRIPTS,
      description:
        "Read one accessible Space: metadata (including viewKind and CDN status), revision (pass back as baseRevision to space_update), dataModel (or a JSON Pointer path), plain-text fallback, and optionally its A2UI components or Canvas HTML.",
      parameters: obj({
        spaceId: str({ description: "The Space ID (e.g. spc_...)." }),
        path: opt(str({ description: 'Optional JSON Pointer path into dataModel (e.g. "/tasks").' })),
        includeComponents: opt(bool({ description: "Include full A2UI component definitions (default false)." })),
        includeCanvas: opt(
          bool({ description: "Include full Canvas HTML source when viewKind is canvas (default false)." }),
        ),
      }),
      replay: "safe",
      execute: async (args, api) =>
        guard(() => {
          const session = callerOf(api.conversationId);
          if (!session) return fail("Session unavailable.");
          const scope = spaces.resolveScope(session.agent_id);
          if (scope.access === "off") return fail("Spaces are disabled for this agent.");
          if (!spaces.isAccessible(session.agent_id, args.spaceId)) {
            return fail(inaccessibleSpace(args.spaceId).message);
          }
          const detail: SpaceDetail = spaces.get(args.spaceId);
          readIntoSession(store, session, detail.space);
          const dataView = args.path?.startsWith("/") ? pointerGet(detail.dataModel, args.path) : detail.dataModel;
          const lines = [
            `# ${detail.space.title} (${detail.space.id}, ${detail.space.viewKind}, revision ${detail.space.revision}, ${detail.space.status})`,
            ...(detail.space.description ? [`Description: ${detail.space.description}`] : []),
            ...(detail.space.tags.length ? [`Tags: ${detail.space.tags.join(", ")}`] : []),
            ...(detail.space.viewKind === "canvas"
              ? [
                  `Canvas CDN: ${detail.space.canvasAllowCdn ? "enabled" : "blocked by default"}${detail.space.canvasCdnHosts.length ? ` (hosts: ${detail.space.canvasCdnHosts.join(", ")})` : ""}`,
                ]
              : []),
            `Link: [${flat(detail.space.title).replace(/[[\]]/g, "")}](space:${detail.space.id})`,
            "",
            `Data${args.path ? ` (${args.path})` : ""}:`,
            clip(JSON.stringify(dataView ?? null, null, 2), 16_000),
          ];
          if (args.includeComponents && detail.components.length > 0) {
            lines.push("", "Components:", clip(JSON.stringify(detail.components, null, 2), 16_000));
          }
          if (args.includeCanvas && detail.canvasHtml) {
            lines.push("", "Canvas HTML:", clip(detail.canvasHtml, 24_000));
          }
          if (!args.includeComponents && !args.includeCanvas) {
            lines.push("", "Rendered fallback:", clip(detail.fallback, 4_000));
          }
          return ok(lines.join("\n"), {
            space: detail.space,
            data: dataView ?? null,
            ...(args.includeComponents ? { components: detail.components } : {}),
            ...(args.includeCanvas ? { canvasHtml: detail.canvasHtml } : {}),
            fallback: detail.fallback,
          });
        }),
    },
  );

  const searchTool = policyTool(
    catalog,
    {
      actionClass: "read_internal",
      connector: SPACES_CONNECTOR,
      operation: "search",
      summary: (a: { query?: string }) => `Search Spaces${a.query ? `: ${clip(a.query, 40)}` : ""}`,
    },
    {
      name: "space_search",
      callers: MODEL_AND_SCRIPTS,
      description: "Search accessible Spaces by title, description, tags, and content.",
      parameters: obj({
        query: opt(str()),
        tags: opt(arr(str(), { maxItems: 10 })),
        status: opt(StringEnum(["active", "archived", "all"])),
        limit: opt(int({ minimum: 1, maximum: 50 })),
      }),
      replay: "safe",
      execute: async (args, api) =>
        guard(() => {
          const session = callerOf(api.conversationId);
          if (!session) return fail("Session unavailable.");
          const scope = spaces.resolveScope(session.agent_id);
          if (scope.access === "off") return fail("Spaces are disabled for this agent.");
          const hits = spaces.search({
            ...(args.query !== undefined ? { query: args.query } : {}),
            ...(args.tags !== undefined ? { tags: args.tags } : {}),
            status: (args.status ?? "active") as SpaceStatus | "all",
            ...(args.limit !== undefined ? { limit: args.limit } : {}),
            allowedSpaceIds: scope.allowedIds,
          });
          if (hits.length === 0) return ok("No matching Spaces found.", { hits: [] });
          return ok(hits.map(formatSpaceLine).join("\n"), { hits });
        }),
    },
  );

  const previewTool = policyTool(
    catalog,
    {
      actionClass: "read_internal",
      connector: SPACES_CONNECTOR,
      operation: "preview",
      summary: (a: { spaceId?: string; viewport?: string }) =>
        `Preview Canvas Space ${a.spaceId ?? ""}${a.viewport ? ` (${a.viewport})` : ""}`.trim(),
    },
    {
      name: "space_preview",
      callers: MODEL_AND_SCRIPTS,
      description:
        'Render a Canvas Space (viewKind: "canvas") in an isolated headless browser with zero host session access and return its screenshot plus layout/runtime diagnostics (scroll width vs viewport overflow, empty body check, console/JS errors, and blocked requests).',
      parameters: obj({
        spaceId: str({ description: "The Canvas Space ID (e.g. spc_...)." }),
        viewport: opt(
          StringEnum(["desktop", "mobile"], {
            description: 'Viewport preset: "desktop" (960x720, default) or "mobile" (390x844).',
          }),
        ),
        scheme: opt(StringEnum(["light", "dark"], { description: 'Engawa color scheme (default "light").' })),
        fullPage: opt(bool({ description: "Capture full scrollable height up to 2400px (default false)." })),
      }),
      replay: "safe",
      execute: async (args, api) => {
        try {
          const session = callerOf(api.conversationId);
          if (!session) return fail("Session unavailable.");
          const scope = spaces.resolveScope(session.agent_id);
          if (scope.access === "off") return fail("Spaces are disabled for this agent.");
          if (!spaces.isAccessible(session.agent_id, args.spaceId)) {
            return fail(inaccessibleSpace(args.spaceId).message);
          }
          const detail: SpaceDetail = spaces.get(args.spaceId);
          readIntoSession(store, session, detail.space);
          if (detail.space.viewKind !== "canvas") {
            return fail(
              `Space "${detail.space.title}" uses viewKind "a2ui"; space_preview only renders viewKind "canvas" Spaces (use space_read to inspect A2UI components).`,
            );
          }
          if (!previewHtml) {
            return ok(
              "Canvas browser preview is unavailable in this environment (no headless browser driver configured).",
              { available: false },
            );
          }
          const scheme = args.scheme === "dark" ? "dark" : "light";
          const viewportPreset = args.viewport === "mobile" ? "mobile" : "desktop";
          const width = viewportPreset === "mobile" ? 390 : 960;
          const height = viewportPreset === "mobile" ? 844 : 720;
          const { preloadedFiles, missingFiles } = await preloadCanvasLibraryImages(library, detail);
          const html = renderCanvasPreviewDocument({ detail, scheme, preloadedFiles });
          const res = await previewHtml({
            html,
            width,
            height,
            fullPage: args.fullPage === true,
            ...(detail.space.canvasAllowCdn ? { allowOrigins: SPACE_CANVAS_CDN_ORIGINS } : {}),
          });
          const lines = [
            `# Canvas Preview: ${detail.space.title} (${detail.space.id}, r${detail.space.revision})`,
            `Viewport: ${res.viewportWidth}x${res.viewportHeight} (${viewportPreset}, ${scheme}) · Content: ${res.scrollWidth}x${res.scrollHeight}px`,
            `Horizontal overflow: ${res.hasHorizontalOverflow ? "YES (content exceeds viewport width!)" : "no"} · Empty body: ${res.emptyBody ? "YES" : "no"}`,
            ...(detail.space.canvasCdnHosts.length > 0 && !detail.space.canvasAllowCdn
              ? [
                  `Note: CDN hosts (${detail.space.canvasCdnHosts.join(", ")}) were blocked because canvasAllowCdn is false.`,
                ]
              : []),
            ...(missingFiles.length > 0 ? ["", "Missing Library Files:", ...missingFiles.map((f) => `- ${f}`)] : []),
            ...(res.pageErrors.length > 0
              ? ["", "Page JS Errors:", ...res.pageErrors.map((e) => `- ${e}`)]
              : ["Page JS Errors: none"]),
            ...(res.consoleErrors.length > 0
              ? ["", "Console Errors/Warnings:", ...res.consoleErrors.map((e) => `- ${e}`)]
              : ["Console Errors/Warnings: none"]),
            ...(res.blockedRequests.length > 0
              ? ["", "Blocked Network Requests:", ...res.blockedRequests.map((r) => `- ${r}`)]
              : []),
            ...(res.failedRequests.length > 0
              ? ["", "Failed Asset Requests:", ...res.failedRequests.map((r) => `- ${r}`)]
              : []),
            ...(res.bodyText ? ["", "Visible Text Excerpt:", clip(res.bodyText, 800)] : []),
          ];
          return {
            output: [
              { type: "image", data: res.screenshotBase64, mimeType: res.mimeType },
              { type: "text", text: lines.join("\n") },
            ],
            structuredOutput: toJson({
              spaceId: detail.space.id,
              revision: detail.space.revision,
              viewport: viewportPreset,
              scheme,
              viewportWidth: res.viewportWidth,
              viewportHeight: res.viewportHeight,
              scrollWidth: res.scrollWidth,
              scrollHeight: res.scrollHeight,
              hasHorizontalOverflow: res.hasHorizontalOverflow,
              emptyBody: res.emptyBody,
              missingFiles,
              pageErrors: res.pageErrors,
              consoleErrors: res.consoleErrors,
              blockedRequests: res.blockedRequests,
              failedRequests: res.failedRequests,
            }),
          } satisfies ToolText;
        } catch (error) {
          return explainError(error);
        }
      },
    },
  );

  return defineExtension({
    name: "spaces",
    namespace: {
      name: "spaces",
      description: "Persistent A2UI & Canvas Spaces: list, read, preview, search, create, and update.",
    },
    tools: [listTool, readTool, searchTool, previewTool],
    sections: [
      section("spaces", (input) => {
        const session = callerOf(input.conversationId);
        if (!session) return undefined;
        const scope = spaces.resolveScope(session.agent_id);
        if (scope.access === "off") return undefined;
        const baseNote = scope.access === "read" ? SPACES_READ_ONLY_NOTE : SPACES_NOTE;
        const note = scope.isScoped
          ? `${baseNote} Your Space access is scoped to the allowed Spaces below${scope.access === "read_write" ? " (creating new Spaces or trashing granted Spaces is not permitted)" : ""}.`
          : baseNote;
        try {
          const pointer = buildSpacesPointer(spaces, scope);
          return pointer ? `${note}\n${pointer}` : note;
        } catch {
          return note;
        }
      }),
    ],
  });
}

export function createSpaceWriteExtension(deps: SpaceToolsDeps): Extension {
  const { treeId, store, spaces, catalog } = deps;
  const callerOf = (conversationId: unknown): SessionRow | undefined =>
    store.sessions.sessionByConversation(treeId, String(conversationId));
  const guard = (run: () => ToolText): ToolText => {
    try {
      return run();
    } catch (error) {
      return explainError(error);
    }
  };
  const COMPONENTS_PARAM = arr(obj({ id: str(), component: str() }, { open: true }), {
    description: 'A2UI v1.0 components (flat list, one with id "root").',
  });
  const DATA_OP_PARAM = obj({
    op: StringEnum(["set", "toggle", "append", "remove"]),
    path: str({ description: 'JSON Pointer starting with "/".' }),
    value: opt(unknown()),
    clearPath: opt(str()),
  });

  const createTool = policyTool(
    catalog,
    {
      actionClass: "write_internal",
      connector: SPACES_CONNECTOR,
      operation: "create",
      summary: (a: { title?: string }) => `Create Space "${clip(String(a.title ?? ""), 60)}"`,
    },
    {
      name: "space_create",
      callers: MODEL_AND_SCRIPTS,
      description: `Create a new persistent Space (A2UI by default, or interactive HTML/CSS/JS Canvas when viewKind="canvas"). Load the rei-spaces skill first for layout & window.rei bridge guidance.\n\n${catalogNote()}`,
      parameters: obj({
        title: str(),
        description: opt(str()),
        tags: opt(arr(str(), { maxItems: 20 })),
        pinned: opt(bool()),
        viewKind: opt(StringEnum(["a2ui", "canvas"])),
        components: opt(COMPONENTS_PARAM),
        canvasHtml: opt(
          str({
            description: `Self-contained HTML/CSS/JS fragment or document when viewKind="canvas". Reads/writes dataModel via window.rei; window.rei.action (starts the agent) works only just after a click or tap in the Canvas. Curated CDN hosts (${SPACE_CANVAS_CDN_ORIGINS.join(", ")}) require user opt-in per Space.`,
          }),
        ),
        fallback: opt(str({ description: "Optional plain-text/Markdown summary for Canvas search & text views." })),
        dataModel: opt(map(unknown())),
      }),
      replay: "safe",
      execute: async (args, api) =>
        guard(() => {
          const session = callerOf(api.conversationId);
          if (!session) return fail("Session unavailable.");
          const scope = spaces.resolveScope(session.agent_id);
          if (scope.access !== "read_write") return fail("This agent does not have write access to Spaces.");
          if (scope.isScoped) {
            return fail("Creating new Spaces is not permitted for scoped agents; update an allowed Space instead.");
          }
          const callKey = api.callId ? `${session.id}:${api.callId}` : undefined;
          if (callKey) {
            const cached = spaces.getCachedToolCall<ToolText>(callKey);
            if (cached) return cached;
          }
          const viewKind = (args.viewKind ?? (args.canvasHtml ? "canvas" : "a2ui")) as SpaceViewKind;
          const created = spaces.create({
            title: args.title,
            ...(args.description !== undefined ? { description: args.description } : {}),
            ...(args.tags !== undefined ? { tags: args.tags } : {}),
            ...(args.pinned !== undefined ? { pinned: args.pinned } : {}),
            viewKind,
            pairedAgentId: session.agent_id,
            ...(args.components !== undefined ? { components: args.components as A2uiComponent[] } : {}),
            ...(args.canvasHtml !== undefined ? { canvasHtml: args.canvasHtml } : {}),
            ...(args.fallback !== undefined ? { fallback: args.fallback } : {}),
            canvasAllowCdn: false,
            dataModel: (args.dataModel ?? {}) as SurfaceDataModel,
            context: writeContextOf(store, session, api.callId),
          });
          const cdnNote =
            created.space.canvasCdnHosts.length > 0 && !created.space.canvasAllowCdn
              ? `\nNote: Canvas references CDN host(s) (${created.space.canvasCdnHosts.join(", ")}). They stay blocked until the user clicks "Allow CDN libraries" in the Space.`
              : "";
          const res = ok(
            `Created ${created.space.viewKind === "canvas" ? "Canvas " : ""}Space "${created.space.title}" (${created.space.id}, revision ${created.space.revision}).\nLink: [${flat(created.space.title).replace(/[[\]]/g, "")}](space:${created.space.id})${cdnNote}`,
            { space: created.space },
          );
          if (callKey) spaces.saveToolCall(callKey, created.space.id, created.space.revision, res);
          return res;
        }),
    },
  );

  const updateTool = policyTool(
    catalog,
    {
      actionClass: "write_internal",
      connector: SPACES_CONNECTOR,
      operation: "update",
      summary: (a: { spaceId?: string; summary?: string }) =>
        `Update Space ${a.spaceId ?? ""}${a.summary ? `: ${clip(a.summary, 40)}` : ""}`.trim(),
    },
    {
      name: "space_update",
      callers: MODEL_AND_SCRIPTS,
      description:
        'Update an accessible Space against baseRevision (an archived one only with status "active"). Prefer dataOps (set, toggle, append, remove by JSON Pointer) over replacing components, canvasHtml, or the entire dataModel.',
      parameters: obj({
        spaceId: str(),
        baseRevision: int({ minimum: 1 }),
        title: opt(str()),
        description: opt(str()),
        tags: opt(arr(str(), { maxItems: 20 })),
        status: opt(StringEnum(["active", "archived"])),
        viewKind: opt(StringEnum(["a2ui", "canvas"])),
        components: opt(COMPONENTS_PARAM),
        canvasHtml: opt(str({ description: "Self-contained HTML/CSS/JS source when viewKind is canvas." })),
        fallback: opt(str({ description: "Optional plain-text summary for Canvas search & fallback." })),
        dataOps: opt(arr(DATA_OP_PARAM, { maxItems: 50 })),
        dataModel: opt(map(unknown())),
        summary: opt(str({ description: "One-line summary of this revision." })),
      }),
      replay: "safe",
      execute: async (args, api) =>
        guard(() => {
          const session = callerOf(api.conversationId);
          if (!session) return fail("Session unavailable.");
          const scope = spaces.resolveScope(session.agent_id);
          if (scope.access !== "read_write") return fail("This agent does not have write access to Spaces.");
          if (!spaces.isAccessible(session.agent_id, args.spaceId)) {
            return fail(inaccessibleSpace(args.spaceId).message);
          }
          const callKey = api.callId ? `${session.id}:${api.callId}` : undefined;
          if (callKey) {
            const cached = spaces.getCachedToolCall<ToolText>(callKey);
            if (cached) return cached;
          }
          const updated = spaces.update(args.spaceId, {
            baseRevision: args.baseRevision,
            ...(args.title !== undefined ? { title: args.title } : {}),
            ...(args.description !== undefined ? { description: args.description } : {}),
            ...(args.tags !== undefined ? { tags: args.tags } : {}),
            ...(args.status !== undefined ? { status: args.status as SpaceStatus } : {}),
            ...(args.viewKind !== undefined ? { viewKind: args.viewKind as SpaceViewKind } : {}),
            ...(args.components !== undefined ? { components: args.components as A2uiComponent[] } : {}),
            ...(args.canvasHtml !== undefined ? { canvasHtml: args.canvasHtml } : {}),
            ...(args.fallback !== undefined ? { fallback: args.fallback } : {}),
            ...(args.dataOps !== undefined ? { dataOps: args.dataOps as SpaceDataOp[] } : {}),
            ...(args.dataModel !== undefined ? { dataModel: args.dataModel as SurfaceDataModel } : {}),
            ...(args.summary !== undefined ? { summary: args.summary } : {}),
            context: writeContextOf(store, session, api.callId),
          });
          const cdnNote =
            updated.space.canvasCdnHosts.length > 0 && !updated.space.canvasAllowCdn
              ? `\nNote: Canvas references CDN host(s) (${updated.space.canvasCdnHosts.join(", ")}), currently blocked until the user enables CDN libraries.`
              : "";
          const res = ok(
            `Updated "${updated.space.title}" (${updated.space.id}) to revision ${updated.space.revision}.${cdnNote}`,
            { space: updated.space },
          );
          if (callKey) spaces.saveToolCall(callKey, updated.space.id, updated.space.revision, res);
          return res;
        }),
    },
  );

  const archiveTool = policyTool(
    catalog,
    {
      actionClass: "write_internal",
      connector: SPACES_CONNECTOR,
      operation: "archive",
      summary: (a: { spaceId?: string; mode?: string }) =>
        `${a.mode === "trash" ? "Trash" : "Archive"} Space ${a.spaceId ?? ""}`.trim(),
    },
    {
      name: "space_archive",
      callers: MODEL_AND_SCRIPTS,
      description:
        'Archive ("freeze": pauses feeds and keeps read-only) or move to Trash ("trash": recoverable for 30 days; unrestricted agents only).',
      parameters: obj({
        spaceId: str(),
        mode: opt(StringEnum(["freeze", "trash"])),
      }),
      replay: "safe",
      execute: async (args, api) =>
        guard(() => {
          const session = callerOf(api.conversationId);
          if (!session) return fail("Session unavailable.");
          const scope = spaces.resolveScope(session.agent_id);
          if (scope.access !== "read_write") return fail("This agent does not have write access to Spaces.");
          if (!spaces.isAccessible(session.agent_id, args.spaceId)) {
            return fail(inaccessibleSpace(args.spaceId).message);
          }
          const mode = args.mode ?? "freeze";
          if (mode === "trash" && scope.isScoped) {
            return fail("Moving granted Spaces to Trash is not permitted for scoped agents.");
          }
          const callKey = api.callId ? `${session.id}:${api.callId}` : undefined;
          if (callKey) {
            const cached = spaces.getCachedToolCall<ToolText>(callKey);
            if (cached) return cached;
          }
          const detail =
            mode === "trash" ? spaces.trash(args.spaceId) : spaces.updateMetadata(args.spaceId, { status: "archived" });
          const res = ok(
            mode === "trash"
              ? `Moved Space "${detail.space.title}" (${detail.space.id}) to Trash.`
              : `Archived Space "${detail.space.title}" (${detail.space.id}).`,
            { space: detail.space },
          );
          if (callKey) spaces.saveToolCall(callKey, detail.space.id, detail.space.revision, res);
          return res;
        }),
    },
  );

  return defineExtension({
    name: "spaces_write",
    namespace: { name: "spaces", description: "Persistent A2UI Spaces: list, read, search, create, and update." },
    tools: [createTool, updateTool, archiveTool],
  });
}
