import { describe, expect, it } from "vitest";
import { embeddingCheck } from "../src/checks/embedding.ts";
import type { RunOptions } from "../src/io.ts";
import { makeRig } from "./fakes.ts";

const answering = (stdout: string, code = 0) => {
  const rig = makeRig({});
  const original = rig.stack.run.bind(rig.stack);
  rig.stack.run = async (cmd: string, args: string[], opts?: RunOptions) =>
    args.some((a) => a.endsWith("embedding-cli.ts")) ? { code, stdout, stderr: "" } : original(cmd, args, opts);
  return rig;
};

describe("the embeddings check of doctor", () => {
  it("warns with the reason and how long while the provider fails, and passes otherwise", async () => {
    const rig = answering("");
    const failing = {
      since: rig.clock.now() - 45 * 60_000,
      failures: 30,
      error: "The embedding provider timed out after 30 s.",
    };
    const result = await embeddingCheck(answering(JSON.stringify({ failing })).ctx);
    expect(result.status).toBe("warn");
    expect(result.detail).toContain("45 min");
    expect(result.detail).toContain("timed out after 30 s. Keyword search still works.");
    expect((await embeddingCheck(answering(JSON.stringify({ failing: null })).ctx)).status).toBe("ok");
  });

  it("skips when the control plane cannot say", async () => {
    expect((await embeddingCheck(answering("", 1).ctx)).status).toBe("skip");
    expect((await embeddingCheck(answering("not json").ctx)).status).toBe("skip");
  });
});
