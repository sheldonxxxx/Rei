import { describe, expect, it } from "vitest";
import { kotlinModels, kotlinType, swiftModels, swiftType } from "../../scripts/native-models.mjs";

describe("the native model generator", () => {
  it.each([
    [{ type: "string" }, "String"],
    [{ type: "integer" }, "Long"],
    [{ type: "number" }, "Double"],
    [{ type: "boolean" }, "Boolean"],
    [{ enum: ["a", "b"] }, "String"],
    [{ const: "x" }, "String"],
    [{ $ref: "#/components/schemas/ForkPoint" }, "ForkPoint"],
    [{ anyOf: [{ $ref: "#/components/schemas/ForkPoint" }, { type: "null" }] }, "ForkPoint"],
    [{ anyOf: [{ type: "string" }, { type: "integer" }] }, "JsonElement"],
    [{ type: "array", items: { type: "string" } }, "List<String>"],
    [{ type: "object", additionalProperties: { type: "integer" } }, "Map<String, Long>"],
    [{ type: "object", properties: { a: { type: "string" } } }, "JsonObject"],
    [{}, "JsonElement"],
  ])("maps %j to %s", (schema, type) => {
    expect(kotlinType(schema)).toBe(type);
  });

  it("keeps required fields required, gives optional ones a null default and escapes keywords", () => {
    const source = kotlinModels({
      components: {
        schemas: {
          Thing: {
            type: "object",
            properties: {
              id: { type: "string" },
              parent: { anyOf: [{ type: "string" }, { type: "null" }] },
              note: { type: "string", description: "Ends */ here and opens /* there." },
              package: { type: "object", properties: {} },
            },
            required: ["id", "parent", "package"],
          },
        },
      },
    });
    expect(source).toContain("@Serializable\ndata class Thing(");
    expect(source).toContain("    val id: String,\n");
    expect(source).toContain("    val parent: String?,\n");
    expect(source).toContain("    val note: String? = null,\n");
    expect(source).toContain("    val `package`: JsonObject,\n");
    expect(source).toContain("/** Ends * / here and opens / * there. */");
  });

  it.each([
    [{ type: "integer" }, "Int"],
    [{ type: "boolean" }, "Bool"],
    [{ anyOf: [{ $ref: "#/components/schemas/ForkPoint" }, { type: "null" }] }, "ForkPoint"],
    [{ type: "array", items: { type: "string" } }, "[String]"],
    [{ type: "object", additionalProperties: { type: "number" } }, "[String: Double]"],
    [{ anyOf: [{ type: "string" }, { type: "integer" }] }, "Value"],
  ])("maps %j to Swift %s", (schema, type) => {
    expect(swiftType(schema)).toBe(type);
  });

  it("puts the Swift models inside enum APIModels and escapes keywords", () => {
    const source = swiftModels({
      components: {
        schemas: {
          Thing: {
            type: "object",
            properties: { id: { type: "string" }, internal: { type: "boolean" } },
            required: ["id"],
          },
        },
      },
    });
    expect(source).toContain("enum APIModels {\n");
    expect(source).toContain("\n  struct Thing: Decodable, Sendable {\n");
    expect(source).toContain("    let id: String\n");
    expect(source).toContain("    let `internal`: Bool?\n");
  });

  it("carries the app's protocol and the oldest server protocol it reads into both languages", () => {
    const openapi = { info: { version: "3" }, components: { schemas: {} } };
    expect(kotlinModels(openapi, { version: 3, minServer: 2 })).toContain(
      "object ApiProtocol {\n    /** The protocol this app speaks",
    );
    expect(kotlinModels(openapi, { version: 3, minServer: 2 })).toMatch(
      /const val VERSION = 3\n[\s\S]*const val MIN_SERVER = 2\n/,
    );
    expect(swiftModels(openapi, { version: 3, minServer: 2 })).toMatch(
      /static let protocolVersion = 3\n[\s\S]*static let minServerProtocol = 2\n/,
    );
    expect(swiftModels(openapi)).toContain("static let protocolVersion = 3\n");
  });
});
