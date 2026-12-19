import {
  createTriggerRoute,
  deleteTriggerRoute,
  type DeviceWorkspace,
  eventSourcesRoute,
  receiveEventRoute,
  runTriggerRoute,
  triggerRoute,
  triggersRoute,
  updateTriggerRoute,
} from "@rei/protocol";
import type { Context, Hono } from "hono";
import { EVENT_LIMITS, readLimited } from "../events/receive.ts";
import type { AppDeps } from "../http/app.ts";
import { type ContractOptions, mountRoute } from "../http/contract.ts";
import type { SkillStore } from "../skills/store.ts";
import { badRequest, HttpError, notFound } from "../util/errors.ts";
import { createTrigger, patchTrigger } from "./api.ts";

const param = (c: Context, name: string): string => c.req.param(name) ?? "";

/** Triggers and the event sources that start them: receive an event, list, create, edit, run and delete triggers. */
export function triggerRoutes(app: Hono, deps: AppDeps, contract: ContractOptions) {
  const { store, adapter } = deps;
  /** A workspace from a request, checked against what the device lends now (the owner's own choice only). */
  const checkWorkspace = (workspace: DeviceWorkspace | null, agentId: string) => {
    if (workspace === null) return null;
    if (!deps.workspaceBinding) throw badRequest("bad_workspace", "Device folders are not available.");
    return deps.workspaceBinding.check(workspace, agentId);
  };
  const triggers = () => {
    if (!deps.triggers) throw new HttpError(404, "not_found", "Triggers are not available.");
    return deps.triggers;
  };
  const skills = (): SkillStore => {
    if (!deps.skills) throw new HttpError(404, "not_found", "Skills are not available.");
    return deps.skills;
  };
  const triggerOr404 = (id: string) => {
    const trigger = triggers().store.get(id);
    if (!trigger) throw notFound("That trigger does not exist.");
    return trigger;
  };
  mountRoute(app, receiveEventRoute, contract, async (c) => {
    const receiver = deps.events;
    const source = param(c, "source");
    // The same answer for a server that takes no events as for a source it does not know.
    const answer = receiver
      ? await receiver.receive({
          source,
          webhookId: c.req.header("webhook-id") ?? null,
          timestamp: c.req.header("webhook-timestamp") ?? null,
          signature: c.req.header("webhook-signature") ?? null,
          body: await readLimited(c.req.raw, EVENT_LIMITS.bodyBytes),
        })
      : { status: 404 as const, code: "unknown_source" as const };
    if (answer.body) return c.json(answer.body, answer.status as 200);
    if (answer.retryAfterSeconds) c.header("retry-after", String(answer.retryAfterSeconds));
    return c.json(
      { error: { code: answer.code ?? "bad_event", message: answer.code ?? "bad_event" } },
      answer.status as 400,
    );
  });
  mountRoute(app, eventSourcesRoute, contract, () => ({
    sources: (deps.eventSources?.list() ?? []).map(({ id, name, status, lastEventAt, types }) => ({
      id,
      name,
      status,
      lastEventAt,
      types,
    })),
  }));
  mountRoute(app, triggersRoute, contract, () => ({ triggers: triggers().store.list() }));
  mountRoute(app, createTriggerRoute, contract, (_c, { body }) => {
    const t = triggers();
    return { trigger: createTrigger({ app: store, triggers: t.store, catalog: t.catalog, skills: skills() }, body) };
  });
  mountRoute(app, triggerRoute, contract, (c, { query }) => {
    const trigger = triggerOr404(param(c, "id"));
    const page = triggers().store.runsPage(trigger.id, query.before);
    return { trigger, runs: page.runs, next: page.next };
  });
  mountRoute(app, updateTriggerRoute, contract, async (c, { body }) => {
    const t = triggers();
    if (body.workspace !== undefined) {
      const row = t.store.row(param(c, "id"));
      if (!row) throw notFound("That trigger does not exist.");
      const stored = checkWorkspace(body.workspace, row.agent_id);
      // An ongoing trigger's chat moves with it.
      const ongoing = row.ongoing_session_id ? store.sessions.getSessionRow(row.ongoing_session_id) : undefined;
      if (ongoing && deps.workspaceBinding) await deps.workspaceBinding.setForTree(ongoing.tree_id, stored);
      t.store.setWorkspace(row.id, stored);
    }
    const trigger = patchTrigger(
      { app: store, triggers: t.store, catalog: t.catalog, skills: skills() },
      param(c, "id"),
      body as Record<string, unknown>,
    );
    return { trigger };
  });
  mountRoute(app, runTriggerRoute, contract, (c) => ({ run: triggers().scheduler.runNow(param(c, "id")) }));
  mountRoute(app, deleteTriggerRoute, contract, async (c, { query }) => {
    const removed = triggers().store.remove(param(c, "id"));
    if (!removed) throw notFound("That trigger does not exist.");
    if (query.withSessions === "1")
      for (const id of removed.sessionIds) await adapter.deleteSession(id, false).catch(() => undefined);
    return { ok: true } as const;
  });
}
