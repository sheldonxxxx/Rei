import { SURFACE_LIMITS } from "@rei/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { initializeDatabase } from "../src/db/schema.ts";
import { applyDataOp } from "../src/spaces/pointer.ts";
import { SPACE_TRASH_KEEP_MS, SpaceConflictError, SpaceService, SpaceValidationError } from "../src/spaces/service.ts";
import { startSignedIn, type TestServer } from "./helpers/server.ts";

let server: (TestServer & { totpSecret: string }) | undefined;
afterEach(async () => {
  await server?.destroy();
  server = undefined;
});

const USER = { actorKind: "user", actorId: null } as const;

describe("SpaceService & JSON-Pointer mutations", () => {
  it("applies safe JSON-Pointer ops and rejects forbidden paths", () => {
    const base = { tasks: [{ title: "Pack", done: false }], draft: "notes" };
    const toggled = applyDataOp(base, { op: "toggle", path: "/tasks/0/done" });
    expect((toggled.dataModel.tasks as { done: boolean }[])[0]?.done).toBe(true);
    expect(toggled.changedPaths).toEqual(["/tasks/0/done"]);

    const appended = applyDataOp(toggled.dataModel, {
      op: "append",
      path: "/tasks",
      value: { title: "Passport", done: false },
      clearPath: "/draft",
    });
    expect(appended.dataModel.tasks).toHaveLength(2);
    expect(appended.dataModel.draft).toBe("");

    const removed = applyDataOp(appended.dataModel, { op: "remove", path: "/tasks/0" });
    expect(removed.dataModel.tasks).toEqual([{ title: "Passport", done: false }]);

    expect(() => applyDataOp(base, { op: "set", path: "no-leading-slash", value: 1 })).toThrow();
    expect(() => applyDataOp(base, { op: "set", path: "/__proto__/polluted", value: true })).toThrow();
    expect(() => applyDataOp(base, { op: "set", path: "/constructor/prototype/polluted", value: true })).toThrow();
  });

  it("creates, validates, updates, mutates idempotently, restores revisions, trashes, and purges Spaces", async () => {
    server = await startSignedIn();
    const store = server.host.plane.store;
    // Upgrade branch idempotency check
    expect(initializeDatabase(store.db)).toBe(false);

    const spaces = new SpaceService(store);

    // Validation error rejects invalid A2UI cleanly
    expect(() =>
      spaces.create({
        title: "Invalid Space",
        components: [{ id: "not-root", component: "Text", text: "Hello" }],
        context: USER,
      }),
    ).toThrow(SpaceValidationError);

    const created = spaces.create({
      title: "Kyoto Trip",
      description: "Spring itinerary and packing checklist",
      tags: ["travel", "Japan", "travel"],
      pinned: true,
      components: [
        { id: "root", component: "Column", children: ["heading", "doneBox"] },
        { id: "heading", component: "Text", text: { "@path": "/summary" } },
        { id: "doneBox", component: "CheckBox", label: "Booked flights", value: { "@path": "/booked" } },
      ],
      dataModel: { summary: "April 10–18", booked: false, items: [] },
      context: USER,
    });

    expect(created.space.revision).toBe(1);
    expect(created.space.tags).toEqual(["travel", "Japan"]);
    expect(created.space.hasUnreadChanges).toBe(false);
    expect(created.fallback).toContain("Kyoto Trip");
    expect(created.fallback).toContain("April 10–18");

    // Direct zero-LLM mutation with requestId idempotency
    const m1 = spaces.mutate(created.space.id, {
      requestId: "req_1",
      baseRevision: 1,
      op: "toggle",
      path: "/booked",
    });
    expect(m1.space.revision).toBe(2);
    expect(m1.dataModel.booked).toBe(true);
    expect(m1.revisions[0]?.actor.kind).toBe("user");

    const m1Replay = spaces.mutate(created.space.id, {
      requestId: "req_1",
      baseRevision: 1,
      op: "toggle",
      path: "/booked",
    });
    expect(m1Replay.space.revision).toBe(2);

    // Stale baseRevision raises SpaceConflictError
    expect(() =>
      spaces.mutate(created.space.id, {
        requestId: "req_2",
        baseRevision: 1,
        op: "set",
        path: "/summary",
        value: "Stale",
      }),
    ).toThrow(SpaceConflictError);

    // Agent update with outside content taint sets unread changes & taint
    const agent = store.agents.listAgents()[0]!;
    const u1 = spaces.update(created.space.id, {
      baseRevision: 2,
      dataOps: [{ op: "set", path: "/summary", value: "April 10–19 (extended)" }],
      summary: "Extended return date",
      context: {
        actorKind: "agent",
        actorId: agent.id,
        hadOutsideContent: true,
      },
    });
    expect(u1.space.revision).toBe(3);
    expect(u1.space.hasUnreadChanges).toBe(true);
    expect(u1.space.taint).toEqual(["external"]);

    // Search via FTS5 finds updated fallback text & tags
    const found = spaces.search({ query: "extended", tags: ["japan"] });
    expect(found.map((s) => s.id)).toEqual([created.space.id]);
    expect(spaces.search({ query: "extended", allowedSpaceIds: new Set() })).toEqual([]);

    // Mark viewed clears unread indicator
    const viewed = spaces.markViewed(created.space.id);
    expect(viewed.space.hasUnreadChanges).toBe(false);
    expect(viewed.space.lastViewedRevision).toBe(3);

    // Restore revision 1
    const restoredRev = spaces.restoreRevision(created.space.id, 1, USER);
    expect(restoredRev.space.revision).toBe(4);
    expect(restoredRev.dataModel.booked).toBe(false);

    // Revision snapshot pruning past revisionsKept (50)
    let rev = restoredRev.space.revision;
    for (let i = 0; i < SURFACE_LIMITS.revisionsKept; i++) {
      const next = spaces.update(created.space.id, {
        baseRevision: rev,
        dataOps: [{ op: "set", path: "/step", value: i }],
        context: USER,
      });
      rev = next.space.revision;
    }
    const oldest = spaces.getRevision(created.space.id, 1);
    expect(oldest.components).toBeUndefined();
    expect(oldest.dataModel).toBeUndefined();
    expect(() => spaces.restoreRevision(created.space.id, 1, USER)).toThrow();

    // Trash hides from list/search and clears pin; restore brings it back
    const trashed = spaces.trash(created.space.id);
    expect(trashed.space.trashedAt).not.toBeNull();
    expect(trashed.space.pinned).toBe(false);
    expect(spaces.list().spaces).toHaveLength(0);
    expect(spaces.list().trashedCount).toBe(1);

    const untrashed = spaces.restore(created.space.id);
    expect(untrashed.space.trashedAt).toBeNull();
    expect(spaces.list().spaces).toHaveLength(1);

    // Purge cleans allowedSpaceIds on agents & removes expired trash
    store.agents.updateAgentSettings(agent.id, { allowedSpaceIds: [created.space.id] });
    expect(store.agents.agentAllowedSpaceIds(agent.id)).toEqual([created.space.id]);

    spaces.trash(created.space.id);
    server.clock.advance(SPACE_TRASH_KEEP_MS + 1000);
    expect(spaces.purgeExpiredTrash()).toBe(1);
    expect(store.agents.agentAllowedSpaceIds(agent.id)).toEqual([]);
  });

  it("stores one small row per direct edit, however large the Space, and still answers a repeated request", async () => {
    server = await startSignedIn();
    const store = server.host.plane.store;
    const spaces = new SpaceService(store);
    const notes = "A long note. ".repeat(500);
    const { space } = spaces.create({
      title: "Packing",
      components: [
        { id: "root", component: "Column", children: ["notes", "done"] },
        { id: "notes", component: "Text", text: { "@path": "/notes" } },
        { id: "done", component: "CheckBox", label: "Done", value: { "@path": "/done" } },
      ],
      dataModel: { notes, done: false },
      context: USER,
    });
    const edit = (n: number) =>
      spaces.mutate(space.id, { requestId: `req_${n}`, baseRevision: n, op: "toggle", path: "/done" });
    for (let n = 1; n <= 20; n++) edit(n);

    const saved = store.db.get<{ rows: number; chars: number }>(
      "SELECT COUNT(*) AS rows, SUM(LENGTH(result_json)) AS chars FROM space_requests WHERE space_id = ?",
      space.id,
    )!;
    expect(saved.rows).toBe(20);
    expect(saved.chars).toBeLessThan(20 * 100);

    // Repeating the first request changes nothing and shows the Space as it is now.
    const repeated = edit(1);
    expect(repeated.space.revision).toBe(21);
    expect(repeated.dataModel).toEqual({ notes, done: false });

    // A request saved by an earlier release, with its whole answer, still counts as applied.
    store.db.run(
      "UPDATE space_requests SET result_json = ? WHERE space_id = ? AND request_id = 'req_2'",
      JSON.stringify(repeated),
      space.id,
    );
    expect(edit(2).space.revision).toBe(21);
  });

  it("lists revisions without their snapshots and returns a snapshot when one revision is read", async () => {
    server = await startSignedIn();
    const spaces = new SpaceService(server.host.plane.store);
    const { space } = spaces.create({
      title: "Canvas",
      viewKind: "canvas",
      canvasHtml: "<p>First</p>",
      dataModel: { count: 1 },
      context: USER,
    });
    const detail = spaces.mutate(space.id, {
      requestId: "req_1",
      baseRevision: 1,
      op: "set",
      path: "/count",
      value: 2,
    });
    expect(detail.canvasHtml).toBe("<p>First</p>");
    expect(detail.revisions.map((r) => [r.revision, r.changedPaths])).toEqual([
      [2, ["/count"]],
      [1, expect.any(Array)],
    ]);
    for (const listed of detail.revisions) {
      expect(listed).not.toHaveProperty("components");
      expect(listed).not.toHaveProperty("dataModel");
      expect(listed).not.toHaveProperty("canvasHtml");
    }
    expect(spaces.getRevision(space.id, 1)).toMatchObject({
      revision: 1,
      dataModel: { count: 1 },
      canvasHtml: "<p>First</p>",
    });
  });

  it("makes no revision for an edit that changes nothing", async () => {
    server = await startSignedIn();
    const spaces = new SpaceService(server.host.plane.store);
    const id = spaces.create({ title: "Loop", dataModel: { n: 1 }, context: USER }).space.id;
    const again = { op: "set" as const, path: "/n", value: 1 };
    const same = spaces.mutate(id, { requestId: "same", baseRevision: 1, ...again });
    expect(same.space.revision).toBe(1);
    expect(same.revisions).toHaveLength(1);
    expect(spaces.mutate(id, { requestId: "same", baseRevision: 1, ...again }).space.revision).toBe(1);
    expect(spaces.mutate(id, { requestId: "new", baseRevision: 1, ...again, value: 2 }).space.revision).toBe(2);
  });

  it("refuses an agent's update to an archived Space unless the same update makes it active", async () => {
    server = await startSignedIn();
    const spaces = new SpaceService(server.host.plane.store);
    const AGENT = { actorKind: "agent", actorId: null } as const;
    const id = spaces.create({ title: "Frozen", dataModel: { n: 1 }, context: USER }).space.id;
    spaces.updateMetadata(id, { status: "archived" });
    expect(() => spaces.update(id, { baseRevision: 1, dataModel: { n: 2 }, context: AGENT })).toThrow(/archived/);
    expect(() => spaces.update(id, { baseRevision: 1, status: "archived", tags: ["x"], context: AGENT })).toThrow(
      /archived/,
    );
    expect(spaces.get(id).dataModel).toEqual({ n: 1 });
    const back = spaces.update(id, { baseRevision: 1, status: "active", dataModel: { n: 2 }, context: AGENT });
    expect([back.space.status, back.space.revision, back.dataModel]).toEqual(["active", 2, { n: 2 }]);
  });

  it("keeps a Canvas's written summary until another is written, and brings it back with a revision", async () => {
    server = await startSignedIn();
    const spaces = new SpaceService(server.host.plane.store);
    const canvas = { viewKind: "canvas" as const, canvasHtml: "<p>1</p>", dataModel: { n: 1 }, context: USER };
    const id = spaces.create({ title: "Budget", ...canvas, fallback: "Written summary" }).space.id;
    const fallbackAfter = (input: object) =>
      spaces.update(id, { baseRevision: spaces.get(id).space.revision, context: USER, ...input }).fallback;
    expect(fallbackAfter({ tags: ["home"] })).toBe("Written summary");
    expect(fallbackAfter({ title: "Budget 2027", canvasHtml: "<p>2</p>" })).toBe("Written summary");
    expect(fallbackAfter({ dataOps: [{ op: "set", path: "/n", value: 2 }] })).toBe("Written summary");
    expect(fallbackAfter({ fallback: "Second summary" })).toBe("Second summary");
    expect(spaces.updateMetadata(id, { title: "Budget 2028" }).fallback).toBe("Second summary");
    expect(spaces.restoreRevision(id, 2, USER).fallback).toBe("Written summary");

    // One made from the title and data follows them, in the owner's direct edits too.
    const made = spaces.create({ title: "Made", ...canvas }).space.id;
    expect(spaces.get(made).fallback).toContain('"n": 1');
    const edit = { requestId: "e", baseRevision: 1, op: "set" as const, path: "/n", value: 7 };
    expect(spaces.mutate(made, edit).fallback).toContain('"n": 7');
    const renamed = spaces.updateMetadata(made, { title: "Renamed" }).fallback;
    expect(renamed.startsWith("Renamed")).toBe(true);
    expect(renamed).toContain('"n": 7');
    expect(spaces.restoreRevision(made, 1, USER).fallback).toContain('"n": 1');
  });
});
