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
});
