import { afterEach, describe, expect, it } from "vitest";
import { startSignedIn, type TestServer } from "./helpers/server.ts";
import { settled } from "./helpers/sessions.ts";

let server: (TestServer & { totpSecret: string }) | undefined;
afterEach(async () => {
  await server?.destroy();
  server = undefined;
});

describe("Space HTTP routes, direct mutations, paired chat dispatch & access API", () => {
  it("supports full Space lifecycle, zero-LLM mutate, paired-session actions, and access control", async () => {
    server = await startSignedIn();
    const { store } = server.host.plane;
    const defaultAgent = store.agents.listAgents()[0]!;

    // Create a second agent so we can test access toggles
    const secondRes = await server.client.post("/api/agents", { name: "Planner", avatar: "bot:default" });
    expect(secondRes.status).toBe(200);
    const secondId = secondRes.body.agent.id as string;

    // Create Space via HTTP
    const createRes = await server.client.post("/api/spaces", {
      title: "Home Renovation",
      description: "Kitchen remodel tracker",
      tags: ["home"],
      pinned: true,
      components: [
        { id: "root", component: "Column", children: ["title", "doneBox", "askBtn"] },
        { id: "title", component: "Text", text: { "@path": "/statusText" } },
        { id: "doneBox", component: "CheckBox", label: "Order tiles", value: { "@path": "/ordered" } },
        { id: "askBtn", component: "Button", child: "askLbl", action: { event: { name: "estimate_cost" } } },
        { id: "askLbl", component: "Text", text: "Estimate cost" },
      ],
      dataModel: { statusText: "Planning phase", ordered: false },
    });
    expect(createRes.status).toBe(201);
    const spaceId = createRes.body.space.space.id as string;
    expect(createRes.body.space.space.revision).toBe(1);

    // List, tags, and get
    const listRes = await server.client.get("/api/spaces?status=active");
    expect(listRes.status).toBe(200);
    expect(listRes.body.spaces).toHaveLength(1);
    const tagsRes = await server.client.get("/api/spaces/tags");
    expect(tagsRes.body.tags).toEqual(["home"]);

    // Direct zero-LLM mutation
    const mutRes = await server.client.post(`/api/spaces/${spaceId}/mutate`, {
      requestId: "mut_1",
      baseRevision: 1,
      op: "toggle",
      path: "/ordered",
    });
    expect(mutRes.status).toBe(200);
    expect(mutRes.body.space.space.revision).toBe(2);
    expect(mutRes.body.space.dataModel.ordered).toBe(true);

    // Stale baseRevision returns 409 stale_revision
    const staleMut = await server.client.post(`/api/spaces/${spaceId}/mutate`, {
      requestId: "mut_2",
      baseRevision: 1,
      op: "set",
      path: "/statusText",
      value: "Nope",
    });
    expect(staleMut.status).toBe(409);
    expect(staleMut.body.error.code).toBe("stale_revision");

    // Dispatch an agentic action -> lazily creates paired session and starts a run
    const actRes = await server.client.post(`/api/spaces/${spaceId}/actions`, {
      requestId: "act_1",
      revision: 2,
      action: {
        version: "1.0",
        action: {
          name: "estimate_cost",
          surfaceId: spaceId,
          sourceComponentId: "askBtn",
          timestamp: new Date().toISOString(),
          context: {},
        },
      },
      dataModel: { statusText: "Planning phase", ordered: true },
    });
    expect(actRes.status).toBe(200);
    const pairedSessionId = actRes.body.sessionId as string;
    expect(pairedSessionId).toMatch(/^ses_/);
    await settled(server, pairedSessionId, 1);

    // Replay same action requestId is idempotent
    const actReplay = await server.client.post(`/api/spaces/${spaceId}/actions`, {
      requestId: "act_1",
      revision: 2,
      action: {
        version: "1.0",
        action: {
          name: "estimate_cost",
          surfaceId: spaceId,
          sourceComponentId: "askBtn",
          timestamp: new Date().toISOString(),
          context: {},
        },
      },
      dataModel: { statusText: "Planning phase", ordered: true },
    });
    expect(actReplay.status).toBe(200);
    expect(actReplay.body.runId).toBe(actRes.body.runId);

    // Agent access endpoint lists and toggles per-agent visibility
    const accRes = await server.client.get(`/api/spaces/${spaceId}/access`);
    expect(accRes.status).toBe(200);
    expect(accRes.body.agents.find((a: { agentId: string }) => a.agentId === secondId)?.hasAccess).toBe(true);

    const denyRes = await server.client.call("PATCH", `/api/spaces/${spaceId}/access`, {
      body: { updates: [{ agentId: secondId, allow: false }] },
    });
    expect(denyRes.status).toBe(200);
    expect(denyRes.body.agents.find((a: { agentId: string }) => a.agentId === secondId)?.hasAccess).toBe(false);
    expect(store.agents.agentAllowedSpaceIds(secondId)).toEqual([]);
    expect(store.agents.agentAllowedSpaceIds(defaultAgent.id)).toBeNull();

    // Restore revision 1
    const revRes = await server.client.post(`/api/spaces/${spaceId}/restore-revision`, { revision: 1 });
    expect(revRes.status).toBe(200);
    expect(revRes.body.space.space.revision).toBe(3);
    expect(revRes.body.space.dataModel.ordered).toBe(false);

    // Archive blocks direct mutations until unarchived
    const archRes = await server.client.call("PATCH", `/api/spaces/${spaceId}`, {
      body: { status: "archived" },
    });
    expect(archRes.status).toBe(200);
    const archivedMut = await server.client.post(`/api/spaces/${spaceId}/mutate`, {
      requestId: "mut_3",
      baseRevision: 3,
      op: "toggle",
      path: "/ordered",
    });
    expect(archivedMut.status).toBe(409);

    // Trash -> Restore -> Trash -> Purge (confirm required)
    expect((await server.client.post(`/api/spaces/${spaceId}/trash`, {})).status).toBe(200);
    expect((await server.client.get("/api/spaces/trash")).body.spaces).toHaveLength(1);
    expect((await server.client.post(`/api/spaces/${spaceId}/restore`, {})).status).toBe(200);
    expect((await server.client.post(`/api/spaces/${spaceId}/trash`, {})).status).toBe(200);

    const noConfirm = await server.client.call("DELETE", `/api/spaces/${spaceId}`, { body: {} });
    expect(noConfirm.status).toBe(400);
    const purged = await server.client.call("DELETE", `/api/spaces/${spaceId}`, { body: { confirm: true } });
    expect(purged.status).toBe(200);
    expect((await server.client.get(`/api/spaces/${spaceId}`)).status).toBe(404);
  });

  it("accepts an action from an older revision while the layout is the same, and refuses it once the layout changed", async () => {
    server = await startSignedIn();
    const components = (label: string) => [
      { id: "root", component: "Column", children: ["doneBox", "askBtn"] },
      { id: "doneBox", component: "CheckBox", label: "Order tiles", value: { "@path": "/ordered" } },
      { id: "askBtn", component: "Button", child: "askLbl", action: { event: { name: "estimate_cost" } } },
      { id: "askLbl", component: "Text", text: label },
    ];
    const created = await server.client.post("/api/spaces", {
      title: "Home Renovation",
      components: components("Estimate cost"),
      dataModel: { ordered: false },
    });
    const spaceId = created.body.space.space.id as string;
    const act = (requestId: string) =>
      server!.client.post(`/api/spaces/${spaceId}/actions`, {
        requestId,
        revision: 1,
        action: {
          version: "1.0",
          action: {
            name: "estimate_cost",
            surfaceId: spaceId,
            sourceComponentId: "askBtn",
            timestamp: new Date().toISOString(),
            context: {},
          },
        },
        dataModel: { ordered: false },
      });

    const ticked = await server.client.post(`/api/spaces/${spaceId}/mutate`, {
      requestId: "mut_1",
      baseRevision: 1,
      op: "toggle",
      path: "/ordered",
    });
    expect(ticked.body.space.space.revision).toBe(2);
    const accepted = await act("act_same_layout");
    expect(accepted.status).toBe(200);
    await settled(server, accepted.body.sessionId as string, 1);

    server.host.plane.spaces.update(spaceId, {
      baseRevision: 2,
      components: components("Ask for a price"),
      context: { actorKind: "user", actorId: null },
    });
    const refused = await act("act_new_layout");
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe("stale_surface");
  });

  it("compares action context independent of JSON key order and guards reserved prefixes and Canvas action loops", async () => {
    server = await startSignedIn();
    const formRes = await server.client.post("/api/spaces", {
      title: "Key Order Space",
      components: [
        { id: "root", component: "Column", children: ["btn"] },
        {
          id: "btn",
          component: "Button",
          child: "lbl",
          action: {
            event: {
              name: "submit",
              context: { a: { "@path": "/a" }, b: { "@path": "/b" } },
            },
          },
        },
        { id: "lbl", component: "Text", text: "Go" },
      ],
      dataModel: { a: "first", b: "second" },
    });
    const formId = formRes.body.space.space.id as string;

    const reserved = await server.client.post(`/api/spaces/${formId}/actions`, {
      requestId: "approval:spoofed",
      revision: 1,
      action: {
        version: "1.0",
        action: {
          name: "submit",
          surfaceId: formId,
          sourceComponentId: "btn",
          timestamp: new Date().toISOString(),
          context: { b: "second", a: "first" },
        },
      },
      dataModel: { b: "second", a: "first" },
    });
    expect(reserved.status).toBe(400);

    const reversed = await server.client.post(`/api/spaces/${formId}/actions`, {
      requestId: "act_reversed_keys",
      revision: 1,
      action: {
        version: "1.0",
        action: {
          name: "submit",
          surfaceId: formId,
          sourceComponentId: "btn",
          timestamp: new Date().toISOString(),
          context: { b: "second", a: "first" },
        },
      },
      dataModel: { b: "second", a: "first" },
    });
    expect(reversed.status).toBe(200);
    await settled(server, reversed.body.sessionId as string, 1);

    // An empty value may be null in one and left out in the other.
    const empty = await server.client.post(`/api/spaces/${formId}/actions`, {
      requestId: "act_empty_value",
      revision: 1,
      action: {
        version: "1.0",
        action: {
          name: "submit",
          surfaceId: formId,
          sourceComponentId: "btn",
          timestamp: new Date().toISOString(),
          context: { a: "first" },
        },
      },
      dataModel: { a: "first", b: null },
    });
    expect(empty.status).toBe(200);
    await settled(server, empty.body.sessionId as string, 2);

    // Pruned revision returns 409 stale_surface instead of 404.
    server.host.plane.spaces.update(formId, {
      baseRevision: 1,
      dataModel: { a: "changed", b: "second" },
      context: { actorKind: "user", actorId: null },
    });
    server.host.plane.store.db.run("DELETE FROM space_revisions WHERE space_id = ? AND revision = 1", formId);
    const pruned = await server.client.post(`/api/spaces/${formId}/actions`, {
      requestId: "act_pruned_rev",
      revision: 1,
      action: {
        version: "1.0",
        action: {
          name: "submit",
          surfaceId: formId,
          sourceComponentId: "btn",
          timestamp: new Date().toISOString(),
          context: { a: "changed", b: "second" },
        },
      },
      dataModel: { a: "changed", b: "second" },
    });
    expect(pruned.status).toBe(409);
    expect(pruned.body.error.code).toBe("stale_surface");

    // Canvas rate limit rejects rapid repeated actions.
    const canvasRes = await server.client.post("/api/spaces", {
      title: "Canvas Flood",
      viewKind: "canvas",
      canvasHtml: "<div>hi</div>",
      dataModel: {},
      fallback: "Canvas Flood",
    });
    const canvasId = canvasRes.body.space.space.id as string;
    let sessionId = "";
    for (let i = 0; i < 6; i++) {
      const r = await server.client.post(`/api/spaces/${canvasId}/actions`, {
        requestId: `cf_${i}`,
        revision: 1,
        action: {
          version: "1.0",
          action: {
            name: "ping",
            surfaceId: canvasId,
            sourceComponentId: "canvas",
            timestamp: new Date().toISOString(),
            context: {},
          },
        },
        dataModel: {},
      });
      expect(r.status).toBe(200);
      sessionId = r.body.sessionId as string;
      await settled(server, sessionId, i + 1);
    }
    const flooded = await server.client.post(`/api/spaces/${canvasId}/actions`, {
      requestId: "cf_overflow",
      revision: 1,
      action: {
        version: "1.0",
        action: {
          name: "ping",
          surfaceId: canvasId,
          sourceComponentId: "canvas",
          timestamp: new Date().toISOString(),
          context: {},
        },
      },
      dataModel: {},
    });
    expect(flooded.status).toBe(429);
  });

  it("propagates a Space's taint labels into its paired chat on Space actions", async () => {
    server = await startSignedIn();
    const created = await server.client.post("/api/spaces", {
      title: "Tainted Canvas",
      viewKind: "canvas",
      canvasHtml: "<div>ok</div>",
      dataModel: {},
      fallback: "Tainted Canvas",
    });
    const spaceId = created.body.space.space.id as string;
    server.host.plane.store.db.run(
      "UPDATE spaces SET taint_json = ? WHERE id = ?",
      JSON.stringify(["external", "private"]),
      spaceId,
    );
    const res = await server.client.post(`/api/spaces/${spaceId}/actions`, {
      requestId: "taint_act_1",
      revision: 1,
      action: {
        version: "1.0",
        action: {
          name: "ping",
          surfaceId: spaceId,
          sourceComponentId: "canvas",
          timestamp: new Date().toISOString(),
          context: {},
        },
      },
      dataModel: {},
    });
    expect(res.status).toBe(200);
    const sessionId = res.body.sessionId as string;
    const taint = JSON.parse(server.host.plane.store.sessions.getSessionRow(sessionId)!.taint) as string[];
    expect(taint.sort()).toEqual(["external", "private"]);
  });

  it("accepts button actions inside repeated templates and rejects forged contexts", async () => {
    server = await startSignedIn();
    const created = await server.client.post("/api/spaces", {
      title: "Repeated List",
      components: [
        { id: "root", component: "Column", children: ["list"] },
        { id: "list", component: "Column", children: { componentId: "pick", path: "/items" } },
        {
          id: "pick",
          component: "Button",
          child: "lbl",
          action: { event: { name: "pick", context: { id: { "@path": "id" }, idx: { "@call": "@index" } } } },
        },
        { id: "lbl", component: "Text", text: { "@path": "name" } },
      ],
      dataModel: {
        items: [
          { id: "a", name: "Alpha" },
          { id: "b", name: "Beta" },
        ],
      },
    });
    const spaceId = created.body.space.space.id as string;
    const ok = await server.client.post(`/api/spaces/${spaceId}/actions`, {
      requestId: "act_repeat_ok",
      revision: 1,
      action: {
        version: "1.0",
        action: {
          name: "pick",
          surfaceId: spaceId,
          sourceComponentId: "pick",
          timestamp: new Date().toISOString(),
          context: { id: "b", idx: 1 },
        },
      },
      dataModel: {
        items: [
          { id: "a", name: "Alpha" },
          { id: "b", name: "Beta" },
        ],
      },
    });
    expect(ok.status).toBe(200);
    const bad = await server.client.post(`/api/spaces/${spaceId}/actions`, {
      requestId: "act_repeat_bad",
      revision: 1,
      action: {
        version: "1.0",
        action: {
          name: "pick",
          surfaceId: spaceId,
          sourceComponentId: "pick",
          timestamp: new Date().toISOString(),
          context: { id: "b", idx: 0 },
        },
      },
      dataModel: {
        items: [
          { id: "a", name: "Alpha" },
          { id: "b", name: "Beta" },
        ],
      },
    });
    expect(bad.status).toBe(400);
  });

  it("sends the form of a step with a field per list item, and refuses one with an empty row", async () => {
    server = await startSignedIn();
    const created = await server.client.post("/api/spaces", {
      title: "Order",
      components: [
        {
          id: "root",
          component: "Steps",
          steps: [{ title: "Quantities", child: "rows" }],
          action: { event: { name: "order", context: { items: { "@path": "/items" } } } },
        },
        { id: "rows", component: "Column", children: { componentId: "qty", path: "/items" } },
        {
          id: "qty",
          component: "TextField",
          label: { "@path": "name" },
          value: { "@path": "qty" },
          "@checks": [
            { condition: { "@call": "required", args: { value: { "@path": "qty" } } }, message: "Enter one" },
          ],
        },
      ],
      dataModel: { items: [{ name: "Tea", qty: "" }] },
    });
    const spaceId = created.body.space.space.id as string;
    const send = (requestId: string, qty: string) => {
      const items = [{ name: "Tea", qty }];
      return server!.client.post(`/api/spaces/${spaceId}/actions`, {
        requestId,
        revision: 1,
        action: {
          version: "1.0",
          action: {
            name: "order",
            surfaceId: spaceId,
            sourceComponentId: "root",
            timestamp: new Date().toISOString(),
            context: { items },
          },
        },
        dataModel: { items },
      });
    };
    expect((await send("order_empty", "")).status).toBe(400);
    expect((await send("order_full", "2")).status).toBe(200);
  });

  it("starts another paired chat when the Space gets another agent", async () => {
    server = await startSignedIn();
    const other = (await server.client.post("/api/agents", { name: "Second", avatar: "bot:default" })).body.agent
      .id as string;
    const spaceId = (await server.client.post("/api/spaces", { title: "Shared" })).body.space.space.id as string;
    const pair = async () => (await server!.client.post(`/api/spaces/${spaceId}/paired-session`, {})).body;
    const first = await pair();
    expect(first.agentId).not.toBe(other);
    expect((await pair()).sessionId).toBe(first.sessionId);

    const same = await server.client.call("PATCH", `/api/spaces/${spaceId}`, {
      body: { pairedAgentId: first.agentId, tags: ["x"] },
    });
    expect(same.body.space.space.pairedSessionId).toBe(first.sessionId);

    const changed = await server.client.call("PATCH", `/api/spaces/${spaceId}`, { body: { pairedAgentId: other } });
    expect(changed.body.space.space.pairedSessionId).toBeNull();
    const second = await pair();
    expect(second.agentId).toBe(other);
    expect(second.sessionId).not.toBe(first.sessionId);

    // A Space left with the old agent's chat (changed before this was fixed) moves to the chosen agent too.
    server.host.plane.store.db.run("UPDATE spaces SET paired_session_id = ? WHERE id = ?", first.sessionId, spaceId);
    expect((await pair()).agentId).toBe(other);
  });
});
