import { describe, expect, it } from "vitest";
import { kotlinModels, kotlinType } from "../../scripts/native-models.mjs";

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
});
