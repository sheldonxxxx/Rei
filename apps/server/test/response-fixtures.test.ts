import { existsSync, readdirSync, readFileSync } from "node:fs";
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

/** The schemas with every object opened: an app ignores fields it does not know, so only missing or mistyped ones fail. */
function opened(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(opened);
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value))
    if (!(key === "additionalProperties" && inner === false)) out[key] = opened(inner);
  return out;
}

// packages/protocol/fixtures/servers/<version>/responses.json holds answers as each supported older server sends them
// (scripts/freeze-server.mjs). The current contract must still describe them, apart from fields it added as optional.
describe("older servers' answers", () => {
  const { components } = openApiDocument(PROTOCOL_VERSION) as { components: { schemas: Record<string, unknown> } };
  const lenient = opened(components) as typeof components;
  const dir = new URL("../../../packages/protocol/fixtures/servers/", import.meta.url);
  const versions = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(new URL(`${entry.name}/responses.json`, dir)))
    .map((entry) => entry.name);
  const decoded = new Set(Object.keys(fixtures).filter((name) => !name.startsWith("_")));
  type Answers = Record<string, unknown>;
  // Every frozen server, plus this build's own answers (the fixtures above) frozen as they are. While no released server
  // speaks a supported protocol (fixtures/servers/README.md) the folder is empty, and the current answers keep this check
  // and its negative case running, so a broken check shows before the next release is frozen.
  const sources: [string, Answers][] = [
    ...versions.map((version): [string, Answers] => [
      version,
      JSON.parse(readFileSync(new URL(`${version}/responses.json`, dir), "utf8")) as Answers,
    ]),
    ["this build", fixtures as Answers],
  ];

  it.each(sources)("from %s match the current contract", (version, answers) => {
    const named = Object.entries(answers).filter(([name]) => !name.startsWith("_")) as [string, unknown[]][];
    expect(named.length).toBeGreaterThan(0);
    for (const [name, examples] of named) {
      expect(decoded.has(name), `${version} ${name} is a type the apps decode`).toBe(true);
      expect(examples, `${version} ${name}`).toHaveLength(2);
      const check = compile({ $ref: `#/components/schemas/${name}`, components: lenient });
      for (const [i, example] of examples.entries())
        expect(check.errors(example), `${version} ${name}[${i}]`).toEqual([]);
    }
  });

  it.each(sources)("from %s fail when the current contract requires a field they leave out", (_version, answers) => {
    const required = structuredClone(lenient) as {
      schemas: Record<string, { properties?: object; required?: string[] }>;
    };
    const schema = required.schemas.Grant;
    expect(schema).toBeDefined();
    if (!schema) return;
    const minimal = (answers.Grant as unknown[] | undefined)?.[1];
    expect(minimal).toBeDefined();
    const check = (components: typeof required) =>
      compile({ $ref: "#/components/schemas/Grant", components }).check(minimal);
    // A positive control first, so the failure below comes from the added field and not from an unreadable answer.
    expect(check(required)).toBe(true);
    schema.properties = { ...schema.properties, addedLater: { type: "string" } };
    schema.required = [...(schema.required ?? []), "addedLater"];
    expect(check(required)).toBe(false);
  });
});
