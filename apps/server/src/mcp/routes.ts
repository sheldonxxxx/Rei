import {
  connectorOAuthFinishRoute,
  connectorOAuthStartRoute,
  connectorsRoute,
  connectorToolsRoute,
  createConnectorRoute,
  deleteConnectorRoute,
  mcpOAuthCallbackRoute,
  type ResponseOf,
  setConnectorProfileRoute,
  setConnectorToolRoute,
  updateConnectorRoute,
} from "@rei/protocol";
import type { Context, Hono } from "hono";
import type { AppDeps } from "../http/app.ts";
import { type ContractOptions, mountRoute } from "../http/contract.ts";
import { appOrigin } from "../http/origin.ts";
import { badRequest, notFound } from "../util/errors.ts";
import type { McpService } from "./service.ts";

const param = (c: Context, name: string): string => c.req.param(name) ?? "";

/** MCP connectors: list, add, edit and remove them, their tools and trust, and the OAuth sign-in round trip. */
export function connectorRoutes(app: Hono, deps: AppDeps, contract: ContractOptions) {
  const { store } = deps;
  const mcp = (): McpService => {
    if (!deps.mcp) throw notFound("Connectors are not available.");
    return deps.mcp;
  };
  const text = (value: unknown, what: string, max: number, required = true): string | undefined => {
    if (value === undefined && !required) return undefined;
    if (typeof value !== "string" || value.trim() === "" || value.length > max)
      throw badRequest("bad_request", `${what} must be text of 1 to ${max} characters.`);
    return value.trim();
  };
  mountRoute(app, connectorsRoute, contract, async () => ({
    connectors: (await mcp().list()).map((c) => ({ ...c, plugin: deps.plugins?.owner("connection", c.id) ?? null })),
  }));
  mountRoute(app, createConnectorRoute, contract, async (_c, { body: b }) => {
    const token = b.token === undefined || b.token === "" ? undefined : text(b.token, "token", 4_000);
    const connector = await mcp().create({
      name: text(b.name, "name", 80)!,
      url: text(b.url, "url", 2_000)!,
      ...(b.requestId !== undefined ? { ownerKey: `connector-create/${text(b.requestId, "request ID", 80)!}` } : {}),
      ...(token !== undefined ? { token } : {}),
      ...(b.tokenHeader !== undefined ? { tokenHeader: text(b.tokenHeader, "token header", 128)! } : {}),
    });
    return { connector };
  });
  mountRoute(app, updateConnectorRoute, contract, async (c, { body: b }) => {
    if (b.token !== undefined && b.token !== null) text(b.token, "token", 4_000);
    const name = text(b.name, "name", 80, false);
    return {
      connector: await mcp().update(param(c, "id"), {
        ...(name !== undefined ? { name } : {}),
        ...(b.token !== undefined ? { token: b.token } : {}),
        ...(b.tokenHeader !== undefined
          ? { tokenHeader: b.tokenHeader === null ? null : text(b.tokenHeader, "token header", 128)! }
          : {}),
        ...(b.holdsPrivate !== undefined ? { holdsPrivate: b.holdsPrivate } : {}),
      }),
    };
  });
  mountRoute(app, deleteConnectorRoute, contract, async (c) => {
    await mcp().remove(param(c, "id"));
    deps.plugins?.removeComponent("connection", param(c, "id"));
    return undefined;
  });
  mountRoute(app, setConnectorProfileRoute, contract, async (c, { body: b }) => ({
    connector: await mcp().setProfile(
      param(c, "id"),
      b.profile,
      b.providerIdentity,
      b.expectedRevision,
      b.confirmYolo === true,
    ),
  }));
  // A tool's JSON Schemas are objects the gateway passes through as they came.
  mountRoute(
    app,
    connectorToolsRoute,
    contract,
    async (c, { query }) =>
      (await mcp().tools(param(c, "id"), query.refresh === "1")) as ResponseOf<typeof connectorToolsRoute>,
  );
  mountRoute(app, setConnectorToolRoute, contract, async (c, { body: b }) => {
    if (
      b.actionClass === "read_external" &&
      (typeof b.definitionFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(b.definitionFingerprint))
    )
      throw badRequest(
        "bad_request",
        "Read trust requires the definitionFingerprint of the tool you inspected. Refresh the tools first.",
      );
    const id = param(c, "id");
    const tool = param(c, "tool");
    const { tools } = await mcp().tools(id, false);
    if (!tools.some((t) => t.name === tool)) throw notFound("That connector has no such tool.");
    await mcp().setOverride(id, tool, b.actionClass, b.definitionFingerprint);
    return { ok: true } as const;
  });
  mountRoute(app, connectorOAuthStartRoute, contract, async (c, { body: b }) => {
    const clientId = b.clientId === undefined || b.clientId === "" ? undefined : text(b.clientId, "clientId", 500);
    const clientSecret =
      b.clientSecret === undefined || b.clientSecret === "" ? undefined : text(b.clientSecret, "clientSecret", 2_000);
    const origin =
      appOrigin(c) ??
      store.db.get<{ app_url: string | null }>("SELECT app_url FROM notification_settings WHERE id = 1")?.app_url ??
      undefined;
    if (!origin)
      throw badRequest(
        "no_app_origin",
        "The app's address isn't known here. Open the app from its own address and try again.",
      );
    const authorizationUrl = await mcp().oauthStart(param(c, "id"), {
      redirectUri: `${origin.replace(/\/+$/, "")}/api/mcp/oauth/callback`,
      ...(clientId ? { clientId } : {}),
      ...(clientSecret ? { clientSecret } : {}),
    });
    return { authorizationUrl };
  });
  // The provider sends the browser back here. The session cookie is SameSite=Strict, so this cross-site return carries
  // none: the route needs no sign-in and does nothing but hand the parameters to the app, which finishes signed in.
  mountRoute(app, mcpOAuthCallbackRoute, contract, (c, { query: q }) => {
    const params = new URLSearchParams();
    if (q.error) params.set("oauth_error", String(q.error_description ?? q.error).slice(0, 200));
    else if (q.state && q.code) {
      params.set("state", q.state.slice(0, 500));
      params.set("code", q.code.slice(0, 4_000));
      if (q.iss) params.set("iss", q.iss.slice(0, 500));
    } else params.set("oauth_error", "The sign-in did not come back with a code.");
    c.header("cache-control", "no-store");
    c.header("referrer-policy", "no-referrer");
    return c.redirect(`/settings/connectors?${params.toString()}`, 302);
  });
  mountRoute(app, connectorOAuthFinishRoute, contract, async (_c, { body: b }) => {
    const iss = b.iss === undefined || b.iss === "" ? undefined : text(b.iss, "iss", 500);
    return {
      connector: await mcp().oauthFinish({
        state: text(b.state, "state", 500)!,
        code: text(b.code, "code", 4_000)!,
        ...(iss ? { iss } : {}),
      }),
    };
  });
}
