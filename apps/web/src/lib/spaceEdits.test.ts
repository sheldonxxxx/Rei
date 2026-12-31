import type { SpaceDataOp } from "@rei/protocol";
import { describe, expect, it } from "vitest";
import { SpaceEdits } from "./spaceEdits.ts";

const set = (path: string): SpaceDataOp => ({ op: "set", path, value: 1 });
const remove = (path: string): SpaceDataOp => ({ op: "remove", path });

/** A server that refuses an edit based on another revision than its own, as Rei's does. */
function space() {
  const edits = new SpaceEdits();
  const state = { revision: 5, applied: [] as string[] };
  const edit = (seen: number, op: SpaceDataOp, changes = true) =>
    edits.run(seen, op, async (base) => {
      await Promise.resolve();
      if (base !== state.revision) throw new Error("stale");
      state.applied.push(op.path);
      if (changes) state.revision++;
      return state.revision;
    });
  return { state, edit };
}

describe("SpaceEdits", () => {
  it("saves quick edits one after another, each on the revision the last one made", async () => {
    const { state, edit } = space();
    await expect(Promise.all([edit(5, set("/a")), edit(5, set("/b"), false), edit(5, set("/c"))])).resolves.toEqual([
      6, 6, 7,
    ]);
    expect(state.applied).toEqual(["/a", "/b", "/c"]);
    await expect(edit(6, set("/d"))).resolves.toBe(8); // the screen had only the first two yet
  });

  it("still refuses an edit made before someone else's change, and goes on with the next", async () => {
    const { state, edit } = space();
    const first = edit(5, set("/a"));
    await first;
    state.revision++; // the agent
    await expect(edit(5, set("/b"))).rejects.toThrow("stale");
    await expect(edit(7, set("/b"))).resolves.toBe(8);
  });

  it("does not remove the next list item when Remove is pressed twice", async () => {
    const { state, edit } = space();
    const both = [edit(5, remove("/items/1")), edit(5, remove("/items/1"))];
    await both[0];
    await expect(both[1]).rejects.toMatchObject({ code: "stale_revision" });
    await expect(edit(5, set("/items/2/done"))).rejects.toMatchObject({ code: "stale_revision" });
    await expect(edit(5, set("/items/0/done"))).resolves.toBe(7);
    await expect(edit(5, { op: "append", path: "/items", value: 1 })).resolves.toBe(8);
    expect(state.applied).toEqual(["/items/1", "/items/0/done", "/items"]);
  });
});
