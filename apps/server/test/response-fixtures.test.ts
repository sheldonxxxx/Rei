import { compile } from "@earendil-works/pi-schema";
import { openApiDocument, PROTOCOL_VERSION } from "@rei/protocol";
import fixtures from "@rei/protocol/fixtures/responses.json" with { type: "json" };
import { describe, expect, it } from "vitest";

// packages/protocol/fixtures/responses.json holds sample answers that the Mac checks and the Android tests decode with
// the generated models. Each must match its named schema in the published contract, so the apps test real shapes.
describe("response fixtures", () => {
  const { components } = openApiDocument(PROTOCOL_VERSION) as { components: { schemas: Record<string, unknown> } };
  const named = Object.entries(fixtures).filter(([name]) => !name.startsWith("_")) as [string, unknown[]][];

  it("name only schemas the contract has, each with a full and a minimal answer", () => {
    expect(named.length).toBeGreaterThan(0);
    for (const [name, examples] of named) {
      expect(components.schemas[name], name).toBeDefined();
      expect(examples, name).toHaveLength(2);
    }
  });

  it("match their schemas", () => {
    for (const [name, examples] of named) {
      const check = compile({ $ref: `#/components/schemas/${name}`, components });
      for (const [i, example] of examples.entries()) expect(check.errors(example), `${name}[${i}]`).toEqual([]);
    }
  });

  it("fail when a required field is missing", () => {
    for (const [name, examples] of named) {
      const check = compile({ $ref: `#/components/schemas/${name}`, components });
      const [first] = Object.keys(examples[1] as Record<string, unknown>);
      if (!first) continue;
      const { [first]: _dropped, ...rest } = examples[1] as Record<string, unknown>;
      expect(check.check(rest), `${name} without ${first}`).toBe(false);
    }
  });
});
