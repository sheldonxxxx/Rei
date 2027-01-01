import { afterEach, describe, expect, it, vi } from "vitest";
import { SpaceFeedRunner } from "../src/spaces/feeds.ts";
import { nullLogger } from "../src/util/log.ts";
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

  it("waits longer after each failed try, pauses a feed that keeps failing, and starts it again on a refresh that works", async () => {
    const MINUTE = 60_000;
    const fakeMcp = new FakeMcpGateway();
    fakeMcp.add("con_news", "News", [mcpTool("fetch_headlines", "Fetch", { readOnlyHint: true })]);
    let down = false;
    let calls = 0;
    fakeMcp.callReply = () => {
      calls++;
      return {
        json: down
          ? { isError: true, text: "The news site is down.", truncated: false }
          : { isError: false, text: "", structured: { headlines: ["One"] }, truncated: false },
      };
    };
    server = await startSignedIn({ fetchImpl: fakeMcp.fetch, mcp: { gatewayUrl: "http://gateway.test" } });
    const { store, spaces } = server.host.plane;
    let now = Date.now();
    vi.spyOn(store.clock, "now").mockImplementation(() => now);
    const feeds = new SpaceFeedRunner({
      store,
      spaces,
      mcp: server.host.plane.mcp,
      log: nullLogger,
    });
    const { space } = spaces.create({
      title: "Market Watch",
      dataModel: { headlines: [] },
      context: { actorKind: "user", actorId: null },
    });
    const DAY = 24 * 60 * MINUTE;
    const feed = await feeds.create(space.id, {
      targetPath: "/headlines",
      sourceKind: "connector_tool",
      config: { connectorId: "con_news", tool: "fetch_headlines", transformPath: "/headlines" },
      intervalSec: 86_400,
    });
    const current = () => feeds.list(space.id)[0]!;
    const appended = vi.spyOn(store.events, "append");
    const changes = () => appended.mock.calls.filter(([, event]) => event.type === "spaces.changed").length;
    /** What the runner does by itself: a look every 30 seconds. Returns the minutes at which it called the source. */
    const run = async (ms: number) => {
      const start = now;
      const at: number[] = [];
      for (; now < start + ms; now += MINUTE / 2) {
        const before = calls;
        await feeds.tickDue();
        if (calls > before) at.push((now - start) / MINUTE);
      }
      return at;
    };

    expect(await run(MINUTE)).toEqual([0]);
    // A daily feed whose source is down for a day: a few tries further and further apart, not one every 30 seconds.
    down = true;
    now += DAY - MINUTE;
    const before = changes();
    expect(await run(DAY)).toEqual([0, 1, 5, 21, 85, 341, 1365]);
    expect(current()).toMatchObject({ status: "error", lastError: "The news site is down." });
    expect(changes() - before).toBe(1);

    // A refresh by hand that fails shows the error and changes nothing else.
    await feeds.refresh(space.id, feed.id);
    expect(current().status).toBe("error");

    // The eighth failure in a row pauses it and says so once.
    expect(await run(2 * DAY)).toEqual([1365]);
    expect(current().status).toBe("paused");
    const notices = store.db.all<{ payload: string }>("SELECT payload FROM outbox WHERE kind = 'notify'");
    expect(notices.map((n) => (JSON.parse(n.payload) as { title: string }).title)).toEqual(["A Space feed is paused"]);

    // Still down: a refresh leaves it paused. Back up: a refresh puts it back on its interval.
    await feeds.refresh(space.id, feed.id);
    expect(current().status).toBe("paused");
    down = false;
    await feeds.refresh(space.id, feed.id);
    expect(current()).toMatchObject({ status: "idle", lastError: null });
    const quiet = changes();
    expect(await run(DAY + MINUTE)).toEqual([1440]);
    expect(changes()).toBe(quiet);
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

  it("resumes eligible feeds on unarchive/restore, restores undone feed values, and runs due feeds without doubling", async () => {
    server = await startSignedIn();
    const { spaces, store } = server.host.plane;
    const created = spaces.create({
      title: "Feed Lifecycle",
      components: [
        { id: "root", component: "Column", children: ["t"] },
        { id: "t", component: "Text", text: { "@path": "/val" } },
      ],
      dataModel: { val: "initial" },
      context: { actorKind: "user", actorId: null },
    });
    const spaceId = created.space.id;

    let fetchCount = 0;
    let slowRelease: (() => void) | undefined;
    const slowGate = new Promise<void>((resolve) => {
      slowRelease = resolve;
    });
    const origCall = server.host.plane.mcp.call.bind(server.host.plane.mcp);
    const listSpy = vi.spyOn(server.host.plane.mcp, "list").mockResolvedValue([{ id: "c1", name: "Mock" } as never]);
    const toolsSpy = vi.spyOn(server.host.plane.mcp, "tools").mockResolvedValue({
      tools: [
        {
          name: "read",
          description: "read",
          inputSchema: {},
          annotations: { readOnlyHint: true },
          effectiveClass: "read_external",
        },
        {
          name: "fast",
          description: "fast",
          inputSchema: {},
          annotations: { readOnlyHint: true },
          effectiveClass: "read_external",
        },
      ],
    } as never);
    const feeds = server.host.plane.spaceFeeds!;
    try {
      store.db.run(
        `INSERT INTO space_feeds (id, space_id, target_path, source_kind, config_json, interval_sec, status, failures, created_at, updated_at)
         VALUES ('fd_ok', ?, '/val', 'connector_tool', ?, 60, 'idle', 0, 1, 1),
                ('fd_broken', ?, '/broken', 'connector_tool', ?, 60, 'paused', 8, 1, 1)`,
        spaceId,
        JSON.stringify({ connectorId: "c1", tool: "read", args: {} }),
        spaceId,
        JSON.stringify({ connectorId: "c1", tool: "read", args: {} }),
      );
      // Archive pauses both; unarchive resumes only the healthy feed.
      spaces.updateMetadata(spaceId, { status: "archived" });
      expect(store.db.get<{ status: string }>("SELECT status FROM space_feeds WHERE id = 'fd_ok'")?.status).toBe(
        "paused",
      );
      spaces.updateMetadata(spaceId, { status: "active" });
      expect(store.db.get<{ status: string }>("SELECT status FROM space_feeds WHERE id = 'fd_ok'")?.status).toBe(
        "idle",
      );
      expect(store.db.get<{ status: string }>("SELECT status FROM space_feeds WHERE id = 'fd_broken'")?.status).toBe(
        "paused",
      );

      // Trash pauses healthy feed; restore resumes it.
      spaces.trash(spaceId);
      expect(store.db.get<{ status: string }>("SELECT status FROM space_feeds WHERE id = 'fd_ok'")?.status).toBe(
        "paused",
      );
      spaces.restore(spaceId);
      expect(store.db.get<{ status: string }>("SELECT status FROM space_feeds WHERE id = 'fd_ok'")?.status).toBe(
        "idle",
      );

      // Undo restores data to "initial"; refreshing with the same upstream value puts "synced" back.
      server.host.plane.mcp.call = async () => ({
        isError: false,
        text: '"synced"',
        structured: "synced",
        truncated: false,
      });
      await feeds.refresh(spaceId, "fd_ok");
      expect(spaces.get(spaceId).dataModel.val).toBe("synced");
      spaces.restoreRevision(spaceId, 1, { actorKind: "user", actorId: null });
      expect(spaces.get(spaceId).dataModel.val).toBe("initial");
      await feeds.refresh(spaceId, "fd_ok");
      expect(spaces.get(spaceId).dataModel.val).toBe("synced");

      // Overlapping tickDue with a slow feed runs sibling feed exactly once.
      store.db.run(
        `INSERT INTO space_feeds (id, space_id, target_path, source_kind, config_json, interval_sec, status, failures, created_at, updated_at)
         VALUES ('fd_fast', ?, '/fast', 'connector_tool', ?, 60, 'idle', 0, 1, 1)`,
        spaceId,
        JSON.stringify({ connectorId: "c1", tool: "fast", args: {} }),
      );
      store.db.run("UPDATE space_feeds SET last_synced_at = 0, next_attempt_at = 0 WHERE id IN ('fd_ok', 'fd_fast')");
      const counts = { ok: 0, fast: 0 };
      server.host.plane.mcp.call = async (_id, toolName) => {
        if (toolName === "read") {
          counts.ok++;
          fetchCount++;
          await slowGate;
          return { isError: false, text: '"slow"', structured: "slow", truncated: false };
        }
        counts.fast++;
        return { isError: false, text: '"fast"', structured: "fast", truncated: false };
      };
      const tick1 = feeds.tickDue();
      await new Promise((r) => setTimeout(r, 20));
      await feeds.tickDue();
      slowRelease!();
      await tick1;
      expect(counts).toEqual({ ok: 1, fast: 1 });
      expect(fetchCount).toBe(1);
    } finally {
      server.host.plane.mcp.call = origCall;
      listSpy.mockRestore();
      toolsSpy.mockRestore();
    }
  });

  it("syncs feeds that fall due together a few at a time, and each once", async () => {
    server = await startSignedIn();
    const { store, spaces, mcp } = server.host.plane;
    const space = spaces.create({ title: "Many", dataModel: {}, context: { actorKind: "user", actorId: null } }).space;
    for (let i = 0; i < 12; i++)
      store.db.run(
        `INSERT INTO space_feeds (id, space_id, target_path, source_kind, config_json, interval_sec, status, failures, created_at, updated_at)
         VALUES (?, ?, ?, 'connector_tool', ?, 60, 'idle', 0, 1, 1)`,
        `fd_${i}`,
        space.id,
        `/v${i}`,
        JSON.stringify({ connectorId: "c1", tool: "read", args: {} }),
      );
    let going = 0;
    let most = 0;
    let calls = 0;
    const list = vi.spyOn(mcp, "list").mockImplementation(async () => {
      calls++;
      most = Math.max(most, ++going);
      await new Promise((resolve) => setTimeout(resolve, 10));
      going--;
      return [];
    });
    const feeds = new SpaceFeedRunner({ store, spaces, mcp, log: nullLogger });
    await Promise.all([feeds.tickDue(), feeds.tickDue()]);
    list.mockRestore();
    expect(calls).toBe(12);
    expect(most).toBe(4);
  });
});
