import type { AppStore } from "../store/store.ts";
import { fromUtf8 } from "../util/encoding.ts";
import type { Logger } from "../util/log.ts";
import { type BlobStore, blobRefFor, concatBytes } from "./blob-store.ts";
import { requestParts } from "./request-parts.ts";

const DONE = "trace_requests_packed";
const CURSOR = "trace_requests_packed_through";
const BATCH = 50;

/**
 * Changes the model requests that older releases stored whole into shared parts, once. It works through them in the
 * background, one at a time, and resumes where it stopped after a restart.
 */
export async function packStoredRequests(
  store: AppStore,
  blobs: BlobStore,
  log: Logger,
  stopped: () => boolean,
): Promise<void> {
  // Also frees what a crash between a delete and its collection left.
  await blobs.collect();
  if (store.metaGet(DONE)) return;
  let after = store.metaGet(CURSOR) ?? "";
  let requests = 0;
  for (;;) {
    const rows = store.db.all<{ id: string; ref: string }>(
      "SELECT id, payload_blob AS ref FROM steps WHERE type = 'llm.call' AND payload_blob IS NOT NULL AND id > ? ORDER BY id LIMIT ?",
      after,
      BATCH,
    );
    if (rows.length === 0) break;
    for (const row of rows) {
      // Lets requests and streams run between two large files.
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (stopped()) return;
      if (await pack(store, blobs, row.ref)) requests++;
      after = row.id;
    }
    store.metaSet(CURSOR, after);
  }
  store.metaSet(DONE, "1");
  store.metaSet(CURSOR, null);
  if (requests > 0) log.info("trace.requests_packed", { requests });
}

async function pack(store: AppStore, blobs: BlobStore, ref: string): Promise<boolean> {
  const bytes = await blobs.get(ref);
  if (!bytes) return false;
  let payload: unknown;
  try {
    payload = JSON.parse(fromUtf8(bytes));
  } catch {
    return false;
  }
  const parts = requestParts(payload);
  // Only a request whose parts give back the recorded bytes changes form.
  if ((await blobRefFor(concatBytes(parts))) !== ref) return false;
  await blobs.putParts(parts);
  // The chat may have been deleted while this ran: then nothing refers to what was just written.
  if (!store.db.get("SELECT 1 FROM steps WHERE payload_blob = ? OR response_blob = ? LIMIT 1", ref, ref)) {
    await blobs.delete(ref);
    await blobs.collect();
  }
  return true;
}
