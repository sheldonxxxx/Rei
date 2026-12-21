import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  MIN_CLIENT_PROTOCOL,
  MIN_SERVER_PROTOCOL,
  PROTOCOL_VERSION,
} from "../../packages/protocol/src/contract/version.ts";
import { applyAccepted, contractBreaks, frozenServers, protocolOf } from "../../scripts/contract-compat.mjs";
import { frozenAnswers, sampleValue, writeFrozenServer } from "../../scripts/freeze-server.mjs";

const root = new URL("../../", import.meta.url);

/** A contract with one GET route answering `answer` and one POST route taking `body`. */
function contract({ answer, body, schemas = {}, events } = {}) {
  const json = (schema) => ({ content: { "application/json": { schema } } });
  return {
    openapi: {
      info: { version: "1" },
      paths: {
        "/api/things/{id}": {
          get: { responses: { 200: json(answer ?? { $ref: "#/components/schemas/Thing" }) } },
          post: { requestBody: json(body ?? { type: "object", properties: {}, additionalProperties: false }) },
        },
      },
      components: { schemas },
    },
    stream: events ? { streams: { global: { events } } } : undefined,
  };
}

const thing = (properties, required = Object.keys(properties)) => ({
  Thing: { type: "object", properties, required, additionalProperties: false },
});
const text = { type: "string" };
const messages = (base, current, sides) =>
  contractBreaks(base, current, sides).breaks.map(({ side, where, message }) => `${side}: ${where}: ${message}`);

describe("the contract compatibility check", () => {
  it("accepts a new optional field and a new route", () => {
    const before = contract({ schemas: thing({ id: text }) });
    const after = contract({ schemas: thing({ id: text, note: text }, ["id"]) });
    after.openapi.paths["/api/other"] = { get: { responses: {} } };
    expect(messages(before, after)).toEqual([]);
  });

  it("refuses a new required answer field: an older server leaves it out", () => {
    const before = contract({ schemas: thing({ id: text }) });
    const after = contract({ schemas: thing({ id: text, note: text }) });
    expect(messages(before, after)).toEqual([
      "newer clients: GET /api/things/{id} 200.note: new field is required: add it as optional",
    ]);
  });

  it("refuses removing, renaming or loosening a required answer field", () => {
    const before = contract({ schemas: thing({ id: text, name: text }) });
    const renamed = contract({ schemas: thing({ id: text, title: text }, ["id"]) });
    expect(messages(before, renamed)).toEqual(["older clients: GET /api/things/{id} 200.name: field removed"]);
    const loosened = contract({ schemas: thing({ id: text, name: text }, ["id"]) });
    expect(messages(before, loosened)).toEqual(["older clients: GET /api/things/{id} 200.name: no longer required"]);
  });

  it("refuses a changed type, and null where there was none", () => {
    const before = contract({ schemas: thing({ id: text, count: { type: "integer" } }) });
    const retyped = contract({ schemas: thing({ id: text, count: text }) });
    expect(messages(before, retyped)).toEqual([
      "older clients: GET /api/things/{id} 200.count: type changed from integer to string",
    ]);
    const nullable = contract({
      schemas: thing({ id: text, count: { anyOf: [{ type: "integer" }, { type: "null" }] } }),
    });
    expect(messages(before, nullable)).toEqual(["older clients: GET /api/things/{id} 200.count: can now be null"]);
  });

  it("refuses request changes an older app would trip over", () => {
    const body = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: false });
    const before = contract({ schemas: thing({ id: text }), body: body({ mode: { enum: ["a", "b"] }, old: text }) });
    const after = contract({
      schemas: thing({ id: text }),
      body: body({ mode: { enum: ["a"] }, need: text }, ["need"]),
    });
    expect(messages(before, after)).toEqual([
      'older clients: POST /api/things/{id} body.mode: no longer accepts "b"',
      "older clients: POST /api/things/{id} body.old: field removed: the server refuses fields it does not know",
      "older clients: POST /api/things/{id} body.need: new request field is required: add it as optional",
    ]);
  });

  it("refuses a removed route or stream event, and reads parameter renames as the same route", () => {
    const before = contract({ schemas: thing({ id: text }), events: { "thing.added": { type: "object" } } });
    const after = contract({ schemas: thing({ id: text }), events: {} });
    after.openapi.paths = { "/api/things/{thingId}": { get: before.openapi.paths["/api/things/{id}"].get } };
    expect(messages(before, after)).toEqual([
      "older clients: POST /api/things/{id}: route removed",
      "older clients: stream global event thing.added: event removed",
    ]);
  });

  it("matches union alternatives by their tag", () => {
    const variant = (kind, extra = {}) => ({
      type: "object",
      properties: { kind: { const: kind }, ...extra },
      required: ["kind", ...Object.keys(extra)],
      additionalProperties: false,
    });
    const before = contract({
      answer: { anyOf: [variant("a"), variant("b")] },
      body: { anyOf: [variant("a"), variant("b")] },
    });
    const after = contract({
      answer: { anyOf: [variant("b", { more: text }), variant("a")] },
      body: { anyOf: [variant("b")] },
    });
    expect(messages(before, after)).toEqual([
      "newer clients: GET /api/things/{id} 200<kind=b>.more: new field is required: add it as optional",
      "older clients: POST /api/things/{id} body: no longer accepts the kind=a alternative",
    ]);
  });

  it("checks only the sides that are still supported", () => {
    const before = contract({ schemas: thing({ id: text, name: text }) });
    const after = contract({ schemas: thing({ id: text, note: text }) });
    expect(messages(before, after, { olderClients: false, newerClients: true })).toEqual([
      "newer clients: GET /api/things/{id} 200.note: new field is required: add it as optional",
    ]);
    expect(messages(before, after, { olderClients: false, newerClients: false })).toEqual([]);
  });

  it("lets a frozen server accept a listed break, and flags a listed break that no longer happens", () => {
    const found = [{ side: "older clients", where: "GET /a 200.x", message: "field removed" }];
    const listed = [
      { ...found[0], reason: "why" },
      { side: "older clients", where: "GET /b", message: "route removed" },
    ];
    expect(applyAccepted(found, listed)).toEqual({ breaks: [], stale: [listed[1]] });
  });

  const generated = () => ({
    openapi: JSON.parse(readFileSync(new URL("packages/protocol/generated/openapi.json", root), "utf8")),
    stream: JSON.parse(readFileSync(new URL("packages/protocol/generated/stream.schema.json", root), "utf8")),
  });

  // The folder is empty while no released server speaks a supported protocol (packages/protocol/fixtures/servers), so
  // this loop can run over nothing; the next two tests keep the check itself and the folder honest meanwhile.
  it("finds the current contract compatible with every frozen server", () => {
    const current = generated();
    for (const server of frozenServers()) {
      const { breaks, stale } = applyAccepted(contractBreaks(server.contract, current).breaks, server.accepted);
      expect([...breaks, ...stale], server.name).toEqual([]);
    }
  });

  it("keeps a frozen server only for supported protocols, and one while an older protocol is supported", () => {
    const oldest = Math.min(MIN_CLIENT_PROTOCOL, MIN_SERVER_PROTOCOL);
    const servers = frozenServers();
    for (const server of servers)
      expect(protocolOf(server.contract), `${server.name} speaks an unsupported protocol`).toBeGreaterThanOrEqual(
        oldest,
      );
    // A supported protocol older than this build's has nothing to be compared with until a release is frozen.
    if (oldest < PROTOCOL_VERSION)
      expect(servers.length, "run npm run contract:freeze for the last release").toBeGreaterThan(0);
  });

  it("checks the real contract against a server frozen from it, and finds a break in it", () => {
    const dir = mkdtempSync(join(tmpdir(), "rei-frozen-"));
    try {
      const current = generated();
      const names = Object.keys(
        JSON.parse(readFileSync(new URL("packages/protocol/fixtures/responses.json", root), "utf8")),
      ).filter((name) => !name.startsWith("_"));
      const { answers } = writeFrozenServer(join(dir, "v0.0.1"), "v0.0.1", current, current, names);
      expect(Object.keys(answers).length).toBeGreaterThan(0);
      const [server] = frozenServers(dir);
      expect(server?.name).toBe("v0.0.1");
      expect(contractBreaks(server.contract, current).breaks).toEqual([]);

      // Take a required field out of one answer type the apps decode: the frozen server still sends it.
      const changed = structuredClone(current);
      const schemas = changed.openapi.components.schemas;
      const name = names.find((candidate) => (schemas[candidate]?.required ?? []).length > 0);
      expect(name).toBeDefined();
      const [field] = schemas[name].required;
      delete schemas[name].properties[field];
      schemas[name].required = schemas[name].required.filter((entry) => entry !== field);
      const found = contractBreaks(server.contract, changed).breaks;
      expect(found.some((entry) => entry.side === "older clients" && entry.where.endsWith(`.${field}`))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("freezing a server's answers", () => {
  const schemas = {
    Thing: {
      type: "object",
      properties: {
        id: { type: "string", pattern: "^[a-z0-9-]+$" },
        note: { anyOf: [{ type: "string" }, { type: "null" }] },
        tags: { type: "array", items: { type: "string" } },
        kind: { enum: ["x", "y"] },
        extra: { type: "integer", minimum: 3 },
      },
      required: ["id", "note", "tags", "kind"],
      additionalProperties: false,
    },
  };

  it("builds a full and a minimal answer within the schema's own bounds", () => {
    const doc = { components: { schemas } };
    const full = sampleValue(doc, { $ref: "#/components/schemas/Thing" }, true);
    const minimal = sampleValue(doc, { $ref: "#/components/schemas/Thing" }, false);
    expect(full).toEqual({
      id: expect.stringMatching(/^[a-z0-9-]+$/),
      note: expect.any(String),
      tags: [expect.any(String)],
      kind: "x",
      extra: 3,
    });
    expect(minimal).toEqual({ id: expect.stringMatching(/^[a-z0-9-]+$/), note: null, tags: [], kind: "x" });
  });

  it("takes each type's shape from the older contract, and lists types it never sends", () => {
    const older = contract({ schemas: thing({ id: text }) });
    const current = contract({ schemas: { ...thing({ id: text, note: text }, ["id"]), Other: { type: "object" } } });
    const { answers, notSent } = frozenAnswers(older, current, ["Thing", "Other"]);
    expect(answers.Thing).toEqual([{ id: expect.any(String) }, { id: expect.any(String) }]);
    expect(notSent).toEqual(["Other"]);
  });
});
