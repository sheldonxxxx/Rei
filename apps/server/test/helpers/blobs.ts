import { join } from "node:path";
import { FolderBlobStore } from "../../src/node/blob-store.ts";
import { fromUtf8 } from "../../src/util/encoding.ts";
import type { TestServer } from "./server.ts";

/** The text of a trace blob of a test server, in whichever form it is stored; undefined when it is not there. */
export function blobText(s: TestServer, ref: string): string | undefined {
  const bytes = new FolderBlobStore(join(s.dir, "blobs")).read(ref);
  return bytes && fromUtf8(bytes);
}
