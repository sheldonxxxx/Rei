import type { SpaceDataOp } from "@rei/protocol";
import { ApiError } from "../api/client.ts";

/** Whether a removed list item moves (or was) what the later edit points at: /items/2 after removing /items/1. */
function shifts(removed: string, later: string): boolean {
  const cut = removed.lastIndexOf("/");
  const index = removed.slice(cut + 1);
  if (!/^\d+$/.test(index) || !later.startsWith(removed.slice(0, cut + 1))) return false;
  const other = later.slice(cut + 1).split("/")[0] as string;
  return /^\d+$/.test(other) && Number(other) >= Number(index);
}

/**
 * The reader's direct edits to one Space, saved one after another. Each edit names the revision the reader saw; when the
 * only changes since are the reader's own earlier edits, it is sent with the revision the last of them made. Without
 * this the second of two quick ticks is refused as out of date. A change by anyone else still refuses the edit.
 */
export class SpaceEdits {
  #last: Promise<unknown> = Promise.resolve();
  /** The reader's own saved edits, oldest first: each took the Space from one revision to the next. */
  #saved: { from: number; to: number; op: SpaceDataOp }[] = [];

  /** Runs `save` with the revision to base the edit on, once the edits before it are done. Returns the new revision. */
  run(seen: number, op: SpaceDataOp, save: (baseRevision: number) => Promise<number>): Promise<number> {
    const result = this.#last.then(async () => {
      let base = seen;
      for (const edit of this.#saved) {
        if (edit.from !== base) continue;
        if (edit.op.op === "remove" && shifts(edit.op.path, op.path))
          throw new ApiError(409, "stale_revision", "This changed since you saw it.");
        base = edit.to;
      }
      const to = await save(base);
      if (to !== base) this.#saved = [...this.#saved.slice(-49), { from: base, to, op }];
      return to;
    });
    this.#last = result.catch(() => undefined);
    return result;
  }
}
