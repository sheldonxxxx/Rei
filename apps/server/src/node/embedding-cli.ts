// `node src/node/embedding-cli.ts status`: for `./rei doctor`, one JSON line from the database alone.
import { join } from "node:path";
import { readEmbeddingFailure } from "../memory/embedder-health.ts";
import { openSqliteDb } from "./sqlite-db.ts";

const db = openSqliteDb(join(process.env.REI_DATA || "/data", "app.sqlite"));
try {
  process.stdout.write(`${JSON.stringify({ failing: readEmbeddingFailure(db) })}\n`);
} finally {
  db.close();
}
