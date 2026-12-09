import { describe, expect, it } from "vitest";
import { createOutputValidators, type OutputValidator, outputValidator } from "../src/core/mcp/output-validator.ts";

const schema = (result: string, extra: Record<string, unknown> = {}) => ({
  type: "object",
  required: ["result"],
  properties: { result: { type: "string", const: result } },
  ...extra,
});

/** A stand-in engine that records what it was asked to compile. */
function recordingCompile() {
  const compiled: string[] = [];
  const compile = (value: object): OutputValidator => {
    const name = (value as { properties: { result: { const: string } } }).properties.result.const;
    compiled.push(name);
    return { "~standard": { vendor: "test", version: 1 } } as OutputValidator;
  };
  return { compiled, compile };
}

describe("MCP output validator cache", () => {
  it("compiles one validator for the same schema in a fresh object, whatever the key order", async () => {
    const { compiled, compile } = recordingCompile();
    const get = createOutputValidators(compile);
    const first = await get(schema("reuse", { title: "One", $defs: { inner: { type: "string" } } }));
    const second = await get({
      $defs: { inner: { type: "string" } },
      properties: { result: { const: "reuse", type: "string" } },
      required: ["result"],
      title: "One",
      type: "object",
    });
    expect(second).toBe(first);
    expect(compiled).toEqual(["reuse"]);
  });

  it("compiles a different schema separately", async () => {
    const { compiled, compile } = recordingCompile();
    const get = createOutputValidators(compile);
    await get(schema("distinct-a"));
    await get(schema("distinct-b"));
    expect(compiled).toEqual(["distinct-a", "distinct-b"]);
  });

  it("keeps the cache bounded, dropping the oldest schema first", async () => {
    const { compiled, compile } = recordingCompile();
    const get = createOutputValidators(compile, 2);
    for (const name of ["a", "b", "c"]) await get(schema(name));
    expect(compiled).toEqual(["a", "b", "c"]);
    await get(schema("a")); // evicted by "c"
    await get(schema("c")); // still cached
    expect(compiled).toEqual(["a", "b", "c", "a"]);
  });

  it("validates the structured output with the reused engine", async () => {
    const validator = await outputValidator(schema("validated"));
    const accepted = await validator["~standard"].validate({ result: "validated" });
    expect(accepted).toMatchObject({ value: { result: "validated" } });
    expect(accepted.issues).toBeUndefined();
    const mismatch = await validator["~standard"].validate({ result: "other" });
    expect(mismatch.issues).toBeDefined();
  });
});
