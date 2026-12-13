// The embedding provider, seen from the control plane's own database: whether calls to it are failing. A warning, never a
// failure: keyword search works without it.
import type { Ctx } from "../ctx.ts";
import type { CheckResult } from "../format.ts";
import { firstLine, ok, skip, warn } from "../format.ts";

interface Health {
  failing: { since: number; failures: number; error: string } | null;
}

export async function embeddingCheck(ctx: Ctx): Promise<CheckResult> {
  const read = await ctx.compose
    .exec("control", ["node", "src/node/embedding-cli.ts", "status"], { timeoutMs: 30_000 })
    .catch(() => undefined);
  if (read?.code !== 0) return skip("the control plane could not be asked");
  let health: Health;
  try {
    health = JSON.parse(firstLine(read.stdout, 4000)) as Health;
  } catch {
    return skip("the control plane gave no answer");
  }
  const failing = health.failing;
  if (!failing) return ok("no failures recorded");
  const minutes = Math.max(0, Math.round((ctx.clock.now() - failing.since) / 60_000));
  const span = minutes < 120 ? `${minutes} min` : `${Math.round(minutes / 60)} hours`;
  return warn(
    `failing for ${span} (${failing.failures} call${failing.failures === 1 ? "" : "s"}): ${firstLine(failing.error, 160)} Keyword search still works.`,
    "check Settings > Providers > Embeddings",
  );
}
