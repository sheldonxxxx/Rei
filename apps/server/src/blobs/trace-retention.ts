import type { AppStore } from "../store/store.ts";
import type { BlobStore } from "./blob-store.ts";

const BATCH = 100;

/**
 * Removes the files no step names: what a crash left between writing a file and linking it. Runs at start, before
 * anything records a step, so a file that is about to be linked is never seen. Returns how many went.
 */
export async function removeUnlinkedTraces(store: AppStore, blobs: BlobStore): Promise<number> {
  const linked = new Set(
    store.db
      .all<{ ref: string }>(
        `SELECT payload_blob AS ref FROM steps WHERE payload_blob IS NOT NULL
         UNION SELECT response_blob FROM steps WHERE response_blob IS NOT NULL
         UNION SELECT blob FROM step_images`,
      )
      .map((row) => row.ref),
  );
  let removed = 0;
  for (const ref of await blobs.refs()) {
    if (linked.has(ref)) continue;
    await blobs.delete(ref);
    removed++;
  }
  return removed;
}

/**
 * Forgets what model and tool calls from before `before` sent and received. The steps stay, with their times, tokens,
 * decisions and summaries, and so do the chats: only the stored requests, answers, tool data and pictures go. Works in
 * small batches so the server keeps answering. Returns how many steps it emptied.
 */
export async function expireTraces(
  store: AppStore,
  blobs: BlobStore,
  before: number,
  stopped: () => boolean,
): Promise<number> {
  const { db } = store;
  let emptied = 0;
  try {
    while (!stopped()) {
      // From here to the deletes nothing yields: a recorder that wrote the same bytes again has linked them by now, or
      // writes them after they are gone.
      await new Promise((resolve) => setTimeout(resolve, 0));
      const rows = db.all<{ id: string; payload_blob: string | null; response_blob: string | null }>(
        `SELECT id, payload_blob, response_blob FROM steps
         WHERE type IN ('llm.call', 'tool.call') AND status <> 'running' AND started_at < ?
           AND (payload_blob IS NOT NULL OR response_blob IS NOT NULL)
         LIMIT ?`,
        before,
        BATCH,
      );
      if (rows.length === 0) break;
      const refs = new Set<string>();
      store.tx(() => {
        for (const row of rows) {
          for (const ref of [row.payload_blob, row.response_blob]) if (ref) refs.add(ref);
          for (const image of db.all<{ blob: string }>("SELECT blob FROM step_images WHERE step_id = ?", row.id))
            refs.add(image.blob);
          db.run("DELETE FROM step_images WHERE step_id = ?", row.id);
          db.run("UPDATE steps SET payload_blob = NULL, response_blob = NULL WHERE id = ?", row.id);
        }
      });
      const unused = [...refs].filter(
        (ref) =>
          !db.get("SELECT 1 FROM steps WHERE payload_blob = ? OR response_blob = ? LIMIT 1", ref, ref) &&
          !db.get("SELECT 1 FROM step_images WHERE blob = ? LIMIT 1", ref),
      );
      await Promise.all(unused.map((ref) => blobs.delete(ref)));
      emptied += rows.length;
    }
  } finally {
    if (emptied > 0) await blobs.collect();
  }
  return emptied;
}
