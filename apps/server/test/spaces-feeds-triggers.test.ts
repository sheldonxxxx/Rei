import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeMcpGateway, tool as mcpTool } from "./helpers/fake-mcp.ts";
import { startSignedIn, type TestServer } from "./helpers/server.ts";
import { settled } from "./helpers/sessions.ts";

let server: (TestServer & { totpSecret: string }) | undefined;
afterEach(async () => {
  await server?.destroy();
  server = undefined;
});

describe("Space Phase 2: triggers targeting Spaces & zero-LLM connector feeds", () => {
  it("runs read-only connector feeds without LLM calls, deduplicates hashes, and enforces read-only tools", async () => {
    const fakeMcp = new FakeMcpGateway();
    fakeMcp.add("con_news", "News", [
      mcpTool("fetch_headlines", "Fetch latest headlines", { readOnlyHint: true }),
      mcpTool("post_comment", "Post a comment", { readOnlyHint: false }),
    ]);
    let count = 1;
    fakeMcp.callReply = () => ({
      json: {
        isError: false,
        text: "",
        structured: { headlines: [`Headline #${count}`], updated: count },
        truncated: false,
      },
    });

    server = await startSignedIn({ fetchImpl: fakeMcp.fetch, mcp: { gatewayUrl: "http://gateway.test" } });
    const createRes = await server.client.post("/api/spaces", {
      title: "Market Watch",
      components: [
        { id: "root", component: "Column", children: ["txt"] },
        { id: "txt", component: "Text", text: { "@path": "/feedData/0" } },
      ],
      dataModel: { feedData: [] },
    });
    const spaceId = createRes.body.space.space.id as string;

    // Refuses non-read-only connector tool
    const badFeed = await server.client.post(`/api/spaces/${spaceId}/feeds`, {
      targetPath: "/feedData",
      sourceKind: "connector_tool",
      config: { connectorId: "con_news", tool: "post_comment" },
    });
    expect(badFeed.status).toBe(400);

    // Creates read-only feed and syncs manually
    const feedRes = await server.client.post(`/api/spaces/${spaceId}/feeds`, {
      targetPath: "/feedData",
      sourceKind: "connector_tool",
      config: { connectorId: "con_news", tool: "fetch_headlines", transformPath: "/headlines" },
      intervalSec: 300,
    });
    expect(feedRes.status).toBe(201);
    const feedId = feedRes.body.feed.id as string;

    const refresh1 = await server.client.post(`/api/spaces/${spaceId}/feeds/${feedId}/refresh`, {});
    expect(refresh1.status).toBe(200);
    expect(refresh1.body.feed.status).toBe("idle");

    let detail = (await server.client.get(`/api/spaces/${spaceId}`)).body.space;
    expect(detail.space.revision).toBe(2);
    expect(detail.dataModel.feedData).toEqual(["Headline #1"]);
    expect(detail.revisions[0].actor.kind).toBe("feed");
    expect(detail.revisions[0].hadOutsideContent).toBe(true);

    // Second refresh with identical payload does not create a duplicate revision
    const refresh2 = await server.client.post(`/api/spaces/${spaceId}/feeds/${feedId}/refresh`, {});
    expect(refresh2.status).toBe(200);
    detail = (await server.client.get(`/api/spaces/${spaceId}`)).body.space;
    expect(detail.space.revision).toBe(2);

    // Changed payload writes revision 3
    count = 2;
    await server.client.post(`/api/spaces/${spaceId}/feeds/${feedId}/refresh`, {});
    detail = (await server.client.get(`/api/spaces/${spaceId}`)).body.space;
    expect(detail.space.revision).toBe(3);
    expect(detail.dataModel.feedData).toEqual(["Headline #2"]);

    // Archiving pauses feeds
    await server.client.call("PATCH", `/api/spaces/${spaceId}`, { body: { status: "archived" } });
    const feedsAfterArchive = (await server.client.get(`/api/spaces/${spaceId}/feeds`)).body.feeds;
    expect(feedsAfterArchive[0].status).toBe("paused");
  });

  it("attaches triggers to Spaces, checks agent scope, and injects Space context into trigger runs", async () => {
    server = await startSignedIn();
    const { store, spaces } = server.host.plane;
    const agent = store.agents.listAgents()[0]!;

    const s = spaces.create({
      title: "Weekly Review",
      context: { actorKind: "user", actorId: null },
    });

    const trgRes = await server.client.post("/api/triggers", {
      agentId: agent.id,
      name: "Space Updater",
      start: { kind: "schedule", schedule: { kind: "daily", times: ["09:00"], timeZone: "UTC" } },
      action: {
        kind: "prompt",
        prompt: `[tool: space_update ${JSON.stringify({
          spaceId: s.space.id,
          baseRevision: 1,
          dataOps: [{ op: "set", path: "/lastChecked", value: "monday" }],
          summary: "Trigger check",
        })}]`,
      },
      spaceId: s.space.id,
    });
    expect(trgRes.status).toBe(201);
    const triggerId = trgRes.body.trigger.id as string;
    expect(trgRes.body.trigger.spaceId).toBe(s.space.id);

    const runRes = await server.client.post(`/api/triggers/${triggerId}/run`, {});
    expect(runRes.status).toBe(200);
    const sessionId = runRes.body.run.sessionId as string;
    await settled(server, sessionId, 1);

    const updated = spaces.get(s.space.id);
    expect(updated.space.revision).toBe(2);
    expect(updated.dataModel.lastChecked).toBe("monday");
    expect(updated.revisions[0]?.actor.kind).toBe("trigger");
    expect(updated.revisions[0]?.actor.id).toBe(triggerId);
  });

  it("supports agentic worker_session feeds, enforces >= 300s interval & access scope, and skips busy paired sessions", async () => {
    server = await startSignedIn();
    const { store, spaces } = server.host.plane;
    const defaultAgent = store.agents.listAgents()[0]!;

    const secondRes = await server.client.post("/api/agents", { name: "ReaderOnly", avatar: "bot:default" });
    expect(secondRes.status).toBe(200);
    const readerAgentId = secondRes.body.agent.id as string;
    const patchReader = await server.client.call("PATCH", `/api/agents/${readerAgentId}`, {
      body: { capabilities: { spaces: "read" } },
    });
    expect(patchReader.status).toBe(200);

    const spaceRes = await server.client.post("/api/spaces", {
      title: "Agent Feed Board",
      components: [
        { id: "root", component: "Column", children: ["txt"] },
        { id: "txt", component: "Text", text: { "@path": "/status" } },
      ],
      dataModel: { status: "waiting" },
      pairedAgentId: defaultAgent.id,
    });
    const spaceId = spaceRes.body.space.space.id as string;

    // Interval below 300s is rejected
    const tooFast = await server.client.post(`/api/spaces/${spaceId}/feeds`, {
      targetPath: "/status",
      sourceKind: "worker_session",
      config: { prompt: "Update board" },
      intervalSec: 120,
    });
    expect(tooFast.status).toBe(400);

    // Read-only agent is rejected for worker feed
    const readOnlyAgent = await server.client.post(`/api/spaces/${spaceId}/feeds`, {
      targetPath: "/status",
      sourceKind: "worker_session",
      config: { prompt: "Update board", agentId: readerAgentId },
      intervalSec: 600,
    });
    expect(readOnlyAgent.status).toBe(400);

    // Valid worker_session feed
    const workerRes = await server.client.post(`/api/spaces/${spaceId}/feeds`, {
      targetPath: "/status",
      sourceKind: "worker_session",
      config: { prompt: "Review checklist and summarize progress." },
      intervalSec: 600,
    });
    expect(workerRes.status).toBe(201);
    const feedId = workerRes.body.feed.id as string;
    expect(workerRes.body.feed.sourceKind).toBe("worker_session");

    // Refresh creates/uses paired session and dispatches worker turn
    const refresh1 = await server.client.post(`/api/spaces/${spaceId}/feeds/${feedId}/refresh`, {});
    expect(refresh1.status).toBe(200);
    const updatedSpace = spaces.get(spaceId);
    const pairedSessionId = updatedSpace.space.pairedSessionId!;
    expect(pairedSessionId).toBeTruthy();
    await settled(server, pairedSessionId, 1);

    // Overlap protection: if session already has a running run, feed skips cleanly
    const runningSpy = vi.spyOn(store, "runningRun").mockReturnValueOnce({ id: "run_busy" } as never);
    try {
      const refreshWhileBusy = await server.client.post(`/api/spaces/${spaceId}/feeds/${feedId}/refresh`, {});
      expect(refreshWhileBusy.status).toBe(200);
      expect(refreshWhileBusy.body.feed.status).toBe("idle");
      expect(refreshWhileBusy.body.feed.lastError).toBeNull();
    } finally {
      runningSpy.mockRestore();
    }
  });
});
