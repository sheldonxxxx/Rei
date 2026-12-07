// Spaces over HTTP (/api/spaces/*): CRUD, zero-LLM direct mutations, paired session action dispatch,
// revision history/restore, Trash/purge, per-agent access control, and Phase 2 feeds.

import {
  type A2uiComponent,
  createSpaceFeedRoute,
  createSpaceRoute,
  deleteSpaceFeedRoute,
  ensureSpacePairedSessionRoute,
  failingChecks,
  getSpaceAccessRoute,
  getSpaceRevisionRoute,
  getSpaceRoute,
  listSpaceFeedsRoute,
  listSpacesRoute,
  markSpaceViewedRoute,
  mutateSpaceRoute,
  purgeSpaceRoute,
  refreshSpaceFeedRoute,
  resolveContext,
  resolveText,
  restoreSpaceRevisionRoute,
  restoreSpaceRoute,
  SURFACE_LIMITS,
  spaceActionRoute,
  spaceTagsRoute,
  spaceTrashRoute,
  trashSpaceRoute,
  updateSpaceAccessRoute,
  updateSpaceRoute,
} from "@rei/protocol";
import type { Context, Hono } from "hono";
import type { AppDeps } from "../http/app.ts";
import { type ContractOptions, mountRoute } from "../http/contract.ts";
import { actionValidator, childRefs } from "../surfaces/validate.ts";
import { badRequest, HttpError } from "../util/errors.ts";
import { SpaceConflictError, type SpaceService } from "./service.ts";

const USER = { actorKind: "user", actorId: null } as const;
const param = (c: Context, name: string): string => c.req.param(name) ?? "";
const MAX_ACTION_TEXT = 4_000;

type Json = Record<string, unknown>;

function subtree(components: readonly A2uiComponent[], rootId: string): A2uiComponent[] {
  const byId = new Map(components.map((c) => [c.id, c]));
  const out: A2uiComponent[] = [];
  const seen = new Set<string>();
  const stack = [rootId];
  while (stack.length) {
    const id = stack.pop() as string;
    if (seen.has(id)) continue;
    seen.add(id);
    const c = byId.get(id);
    if (!c) continue;
    out.push(c);
    stack.push(...childRefs(c).reverse());
  }
  return out;
}

function labelOf(components: readonly A2uiComponent[], id: string, data: Json): string {
  const byId = new Map(components.map((c) => [c.id, c]));
  const walk = (cid: string, depth: number): string => {
    const c = byId.get(cid);
    if (!c || depth > 4) return "";
    if (c.component === "Text") return resolveText(c.text, { data });
    if (typeof c.child === "string") return walk(c.child, depth + 1);
    if (Array.isArray(c.children))
      return c.children
        .map((x) => walk(String(x), depth + 1))
        .filter(Boolean)
        .join(" ");
    return "";
  };
  return walk(id, 0);
}

const valueText = (v: unknown): string =>
  v === undefined || v === null ? "" : typeof v === "string" ? v : Array.isArray(v) ? v.join(", ") : JSON.stringify(v);

export function spaceRoutes(app: Hono, deps: AppDeps, contract: ContractOptions) {
  const spaces = (): SpaceService => {
    if (!deps.spaces) throw new HttpError(503, "unavailable", "Spaces are unavailable.");
    return deps.spaces;
  };
  const guarded = <T>(c: Context, run: () => T): T | Response => {
    try {
      return run();
    } catch (error) {
      if (error instanceof SpaceConflictError) {
        return c.json(
          {
            error: { code: "stale_revision", message: error.message },
            revision: error.revision,
            current: error.current,
          },
          409,
        );
      }
      throw error;
    }
  };

  const canWriteSpace = (agentId: string, spaceId: string): boolean => {
    const scope = spaces().resolveScope(agentId);
    return scope.access === "read_write" && (scope.allowedIds === null || scope.allowedIds.has(spaceId));
  };

  const ensurePairedSession = (spaceId: string, preferredAgentId?: string): { sessionId: string; agentId: string } => {
    const detail = spaces().get(spaceId);
    const existingSessionId = detail.space.pairedSessionId;
    if (existingSessionId && !preferredAgentId) {
      const row = deps.store.getSessionRow(existingSessionId);
      if (row && row.deleted_at === null && canWriteSpace(row.agent_id, spaceId)) {
        return { sessionId: row.id, agentId: row.agent_id };
      }
    }

    const candidates = [
      preferredAgentId,
      detail.space.pairedAgentId,
      deps.store.companion().agentId,
      ...deps.store.listAgents().map((a) => a.id),
    ].filter((x): x is string => typeof x === "string" && x.length > 0);

    const chosenAgentId = candidates.find((aid) => Boolean(deps.store.getAgent(aid)) && canWriteSpace(aid, spaceId));
    if (!chosenAgentId) {
      throw new HttpError(
        403,
        "no_eligible_agent",
        "No agent currently has read & write access to this Space. Grant access to an agent first.",
      );
    }

    if (existingSessionId) {
      const row = deps.store.getSessionRow(existingSessionId);
      if (row && row.deleted_at === null && row.agent_id === chosenAgentId) {
        return { sessionId: row.id, agentId: row.agent_id };
      }
    }

    const session = deps.adapter.createSession(chosenAgentId);
    deps.store.setSessionTitle(session.id, detail.space.title);
    spaces().setPairedSession(spaceId, chosenAgentId, session.id);
    return { sessionId: session.id, agentId: chosenAgentId };
  };

  mountRoute(app, listSpacesRoute, contract, (_c, { query }) =>
    spaces().list({
      ...(query.status ? { status: query.status } : {}),
      ...(query.q ? { query: query.q } : {}),
      ...(query.tag ? { tag: query.tag } : {}),
    }),
  );
  mountRoute(app, spaceTrashRoute, contract, () => ({ spaces: spaces().listTrash() }));
  mountRoute(app, spaceTagsRoute, contract, () => ({ tags: spaces().tags() }));
  mountRoute(app, createSpaceRoute, contract, (_c, { body }) => ({
    space: spaces().create({ ...body, context: USER }),
  }));
  mountRoute(app, getSpaceRoute, contract, (c) => ({ space: spaces().get(param(c, "id")) }));
  mountRoute(app, getSpaceRevisionRoute, contract, (c) => ({
    revision: spaces().getRevision(param(c, "id"), Number(param(c, "revision"))),
  }));
  mountRoute(app, updateSpaceRoute, contract, (c, { body }) => ({
    space: spaces().updateMetadata(param(c, "id"), body),
  }));
  mountRoute(app, mutateSpaceRoute, contract, (c, { body }) =>
    guarded(c, () => ({ space: spaces().mutate(param(c, "id"), body) })),
  );
  mountRoute(app, markSpaceViewedRoute, contract, (c) => ({
    space: spaces().markViewed(param(c, "id")),
  }));
  mountRoute(app, restoreSpaceRevisionRoute, contract, (c, { body }) => ({
    space: spaces().restoreRevision(param(c, "id"), body.revision, USER),
  }));
  mountRoute(app, trashSpaceRoute, contract, (c) => ({
    space: spaces().trash(param(c, "id")),
  }));
  mountRoute(app, restoreSpaceRoute, contract, (c) => ({
    space: spaces().restore(param(c, "id")),
  }));
  mountRoute(app, purgeSpaceRoute, contract, (c, { body }) => {
    if (body?.confirm !== true) throw badRequest("confirmation_required", "Permanent deletion requires confirm: true.");
    spaces().purge(param(c, "id"));
    return { ok: true as const };
  });
  mountRoute(app, getSpaceAccessRoute, contract, (c) => ({
    agents: spaces().getAccess(param(c, "id")),
  }));
  mountRoute(app, updateSpaceAccessRoute, contract, (c, { body }) => ({
    agents: spaces().updateAccess(param(c, "id"), body.updates),
  }));
  mountRoute(app, ensureSpacePairedSessionRoute, contract, (c, { body }) =>
    ensurePairedSession(param(c, "id"), body.agentId),
  );

  mountRoute(app, spaceActionRoute, contract, async (c, { body }) => {
    const spaceId = param(c, "id");
    const cached = spaces().getCachedRequest<{ sessionId: string; messageId: string; runId: string }>(
      spaceId,
      "action",
      body.requestId,
    );
    if (cached) return cached;

    const detail = spaces().get(spaceId);
    if (detail.space.status === "archived") {
      throw new HttpError(409, "space_archived", "This Space is archived. Unarchive it before running actions.");
    }
    const action = body.action.action;
    if (!actionValidator().check(body.action)) {
      throw badRequest("bad_action", "The action is not a valid A2UI v1.0 action.");
    }
    if (action.surfaceId !== spaceId) {
      throw badRequest("bad_action", "The action names another Space.");
    }
    if (JSON.stringify(body.dataModel).length > SURFACE_LIMITS.dataBytes) {
      throw badRequest("bad_action", "The data model is too large.");
    }
    if (body.revision < 1 || body.revision > detail.space.revision) {
      return c.json(
        {
          error: {
            code: "stale_surface",
            message: "This Space changed since it was loaded. Refresh and try again.",
          },
        },
        409,
      );
    }
    if (body.revision < detail.space.revision) {
      const seenRev = detail.revisions.find((r) => r.revision === body.revision);
      if (!seenRev?.components || JSON.stringify(seenRev.components) !== JSON.stringify(detail.components)) {
        return c.json(
          {
            error: {
              code: "stale_surface",
              message: "This Space layout changed since it was loaded. Refresh and try again.",
            },
          },
          409,
        );
      }
    }

    const source = detail.components.find((comp) => comp.id === action.sourceComponentId);
    if (!source) throw badRequest("bad_action", "That component does not exist.");
    const event = ((source.action as Json | undefined)?.event ?? undefined) as Json | undefined;
    if ((source.component !== "Button" && source.component !== "Steps") || !event || event.name !== action.name) {
      throw badRequest("bad_action", "That component has no such action.");
    }

    const data = body.dataModel;
    const scope = subtree(detail.components, source.id);
    const failures = scope.flatMap((comp) => failingChecks(comp as Json, { data }).map((m) => `${comp.id}: ${m}`));
    if (failures.length > 0) {
      throw badRequest("bad_action", `Checks failed: ${failures.slice(0, 3).join("; ")}`);
    }
    const resolved = resolveContext(event.context, { data });
    if (JSON.stringify(resolved) !== JSON.stringify(action.context)) {
      throw badRequest("bad_action", "The action's values do not match its data model.");
    }

    const { sessionId } = ensurePairedSession(spaceId);
    const userMessage = event.userMessage !== undefined ? resolveText(event.userMessage, { data }).trim() : "";
    const isForm = source.component === "Steps";
    const values = Object.entries(resolved)
      .map(([k, v]) => `${k}: ${valueText(v)}`)
      .join("; ");
    let text =
      userMessage ||
      (isForm
        ? `Submitted "${detail.space.title}"${values ? `: ${values}` : ""}`
        : `Pressed "${labelOf(detail.components, source.id, data) || action.name}" in "${detail.space.title}"`);
    if (text.length > MAX_ACTION_TEXT) text = `${text.slice(0, MAX_ACTION_TEXT - 1)}…`;

    const modelText = `${text}\n\n<space_action>${JSON.stringify({
      spaceId,
      revision: detail.space.revision,
      name: action.name,
      sourceComponentId: action.sourceComponentId,
      context: resolved,
    })}</space_action>\nUpdate Space ${spaceId} with space_update (passing baseRevision: ${detail.space.revision}) if state should change.`;

    const admitted = await deps.adapter.commands.admit({
      sessionId,
      requestId: body.requestId,
      role: "user",
      text,
      modelText,
      surfaceAction: { surfaceId: spaceId, revision: detail.space.revision, componentId: source.id, name: action.name },
    });
    const out = { sessionId, messageId: admitted.messageId, runId: admitted.runId };
    spaces().saveRequest(spaceId, "action", body.requestId, out);
    return out;
  });

  mountRoute(app, listSpaceFeedsRoute, contract, (c) => {
    if (deps.spaceFeeds) return { feeds: deps.spaceFeeds.list(param(c, "id")) };
    return { feeds: spaces().get(param(c, "id")).feeds };
  });
  mountRoute(app, createSpaceFeedRoute, contract, async (c, { body }) => {
    if (!deps.spaceFeeds) throw new HttpError(503, "unavailable", "Space feeds are unavailable.");
    return { feed: await deps.spaceFeeds.create(param(c, "id"), body) };
  });
  mountRoute(app, deleteSpaceFeedRoute, contract, (c) => {
    if (!deps.spaceFeeds) throw new HttpError(503, "unavailable", "Space feeds are unavailable.");
    deps.spaceFeeds.remove(param(c, "id"), param(c, "feedId"));
    return { ok: true as const };
  });
  mountRoute(app, refreshSpaceFeedRoute, contract, async (c) => {
    if (!deps.spaceFeeds) throw new HttpError(503, "unavailable", "Space feeds are unavailable.");
    return { feed: await deps.spaceFeeds.refresh(param(c, "id"), param(c, "feedId")) };
  });
}
