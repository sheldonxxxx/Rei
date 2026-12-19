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
});
