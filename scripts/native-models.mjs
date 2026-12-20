// Generates the native clients' API models from the published contract, so a field the server adds, renames or
// drops shows up as a compile or decode failure instead of a hand-copied model that quietly reads null.
//   node scripts/native-models.mjs          writes the generated files
//   node scripts/native-models.mjs --check  fails when they are stale (part of `npm run check:static`)
// Input: packages/protocol/generated/openapi.json (`npm run contract` writes it). Output: one Kotlin file of
// @Serializable data classes and one Swift file of Decodable structs (inside `enum APIModels`, so they never clash with
// the Mac app's own types), one per named schema in `components.schemas`. Enums are kept as strings, so a value a
// newer server adds still decodes; inline objects and unions other than "T or null" are kept as raw JSON. Both files
// also carry the protocol they were generated for and the oldest server protocol they read (version.ts), which the
// apps compare with a server's health answer.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const OPENAPI = `${root}packages/protocol/generated/openapi.json`;
export const KOTLIN_OUT = `${root}apps/android/app/src/main/java/dev/rei/android/data/api/ApiModels.kt`;
export const SWIFT_OUT = `${root}apps/macos/Rei/Generated/APIModels.swift`;

// Kotlin's hard keywords, which a property name must escape with backticks.
const HARD_KEYWORDS = "as break class continue do else false for fun if in interface is null object package return";
const MORE_KEYWORDS = "super this throw true try typealias typeof val var when while";
const KOTLIN_KEYWORDS = new Set(`${HARD_KEYWORDS} ${MORE_KEYWORDS}`.split(" "));

const refName = (ref) => ref.replace("#/components/schemas/", "");

/** The non-null alternative of a `T | null` union, or undefined for any other schema. */
function nullableOf(schema) {
  const alternatives = schema.anyOf;
  if (!Array.isArray(alternatives) || alternatives.length !== 2) return undefined;
  const rest = alternatives.filter((alternative) => alternative.type !== "null");
  return rest.length === 1 && rest.length < alternatives.length ? rest[0] : undefined;
}

/** The Kotlin type for a schema, without nullability. */
export function kotlinType(schema) {
  if (schema.$ref) return refName(schema.$ref);
  const inner = nullableOf(schema);
  if (inner) return kotlinType(inner);
  if (schema.anyOf || schema.oneOf || schema.allOf) return "JsonElement";
  if (schema.enum || schema.const !== undefined) {
    const sample = schema.enum ? schema.enum[0] : schema.const;
    return typeof sample === "string" ? "String" : "JsonElement";
  }
  switch (schema.type) {
    case "string":
      return "String";
    case "integer":
      return "Long";
    case "number":
      return "Double";
    case "boolean":
      return "Boolean";
    case "array":
      return `List<${kotlinType(schema.items ?? {})}>`;
    case "object":
      if (!schema.properties && schema.additionalProperties && typeof schema.additionalProperties === "object")
        return `Map<String, ${kotlinType(schema.additionalProperties)}>`;
      return "JsonObject";
    default:
      return "JsonElement";
  }
}

// A doc comment may not open or close a comment inside it: Kotlin nests block comments.
const docText = (text) => text.replace(/\*\//g, "* /").replace(/\/\*/g, "/ *").replace(/\s+/g, " ").trim();

function kotlinProperty(name, schema, required) {
  const nullable = !required || nullableOf(schema) !== undefined || schema.type === "null";
  const type = schema.type === "null" ? "JsonElement" : kotlinType(schema);
  const id = /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : name.replace(/[^A-Za-z0-9_]/g, "_");
  const lines = [];
  const notes = [schema.description, schema.enum ? `One of: ${schema.enum.join(", ")}.` : undefined].filter(Boolean);
  if (notes.length) lines.push(`    /** ${docText(notes.join(" "))} */`);
  if (id !== name) lines.push(`    @SerialName(${JSON.stringify(name)})`);
  const field = KOTLIN_KEYWORDS.has(id) ? `\`${id}\`` : id;
  lines.push(`    val ${field}: ${type}${nullable ? "?" : ""}${required ? "" : " = null"},`);
  return lines.join("\n");
}

/** The protocol numbers the apps compare with a server's health: `{ version, minServer }`. */
const protocolOf = (openapi, protocol) => ({
  version: protocol?.version ?? Number(openapi.info?.version ?? 1),
  minServer: protocol?.minServer ?? 1,
});

/** The generated Kotlin source for every named schema. */
export function kotlinModels(openapi, protocol) {
  const { version, minServer } = protocolOf(openapi, protocol);
  const schemas = openapi.components?.schemas ?? {};
  const blocks = Object.keys(schemas)
    .sort()
    .map((name) => {
      const schema = schemas[name];
      const doc = schema.description ? `/** ${docText(schema.description)} */\n` : "";
      if (!schema.properties) return `${doc}typealias ${name} = ${kotlinType(schema)}`;
      const required = new Set(schema.required ?? []);
      const fields = Object.entries(schema.properties).map(([key, value]) =>
        kotlinProperty(key, value, required.has(key)),
      );
      return `${doc}@Serializable\ndata class ${name}(\n${fields.join("\n")}\n)`;
    });
  return `// Generated by scripts/native-models.mjs from packages/protocol/generated/openapi.json. Do not edit.
@file:Suppress("unused")

package dev.rei.android.data.api

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/** The contract these models were generated from (docs/contract.md#versions). */
object ApiProtocol {
    /** The protocol this app speaks: sent as x-rei-client, and compared with a server's minClientProtocol. */
    const val VERSION = ${version}
    /** The oldest server protocolVersion these models read; an older server is asked to update. */
    const val MIN_SERVER = ${minServer}
}

${blocks.join("\n\n")}
`;
}

// Swift keywords a property name must escape with backticks.
const SWIFT_DECLARATION_KEYWORDS = "associatedtype class deinit enum extension func import init inout internal let";
const SWIFT_MORE_KEYWORDS = "operator private protocol public static struct subscript typealias var break case";
const SWIFT_STATEMENT_KEYWORDS = "continue default defer do else fallthrough for guard if in repeat return switch";
const SWIFT_EXPRESSION_KEYWORDS = "where while as catch false is nil rethrows super self throw throws true try";
const SWIFT_KEYWORDS = new Set(`${SWIFT_DECLARATION_KEYWORDS} ${SWIFT_MORE_KEYWORDS}`.split(" "));
for (const word of `${SWIFT_STATEMENT_KEYWORDS} ${SWIFT_EXPRESSION_KEYWORDS}`.split(" ")) SWIFT_KEYWORDS.add(word);

/** The Swift type for a schema, without optionality. Raw JSON is the app's own `Value` (Shared/Value.swift). */
export function swiftType(schema) {
  if (schema.$ref) return refName(schema.$ref);
  const inner = nullableOf(schema);
  if (inner) return swiftType(inner);
  if (schema.anyOf || schema.oneOf || schema.allOf) return "Value";
  if (schema.enum || schema.const !== undefined) {
    const sample = schema.enum ? schema.enum[0] : schema.const;
    return typeof sample === "string" ? "String" : "Value";
  }
  switch (schema.type) {
    case "string":
      return "String";
    case "integer":
      return "Int";
    case "number":
      return "Double";
    case "boolean":
      return "Bool";
    case "array":
      return `[${swiftType(schema.items ?? {})}]`;
    case "object":
      if (!schema.properties && schema.additionalProperties && typeof schema.additionalProperties === "object")
        return `[String: ${swiftType(schema.additionalProperties)}]`;
      return "Value";
    default:
      return "Value";
  }
}

function swiftProperty(name, schema, required) {
  const optional = !required || nullableOf(schema) !== undefined || schema.type === "null";
  const type = schema.type === "null" ? "Value" : swiftType(schema);
  const lines = [];
  const notes = [schema.description, schema.enum ? `One of: ${schema.enum.join(", ")}.` : undefined].filter(Boolean);
  if (notes.length) lines.push(`    /// ${docText(notes.join(" "))}`);
  const field = SWIFT_KEYWORDS.has(name) ? `\`${name}\`` : name;
  lines.push(`    let ${field}: ${type}${optional ? "?" : ""}`);
  return lines.join("\n");
}

/** The generated Swift source for every named schema, inside `enum APIModels`. */
export function swiftModels(openapi, protocol) {
  const { version, minServer } = protocolOf(openapi, protocol);
  const schemas = openapi.components?.schemas ?? {};
  const blocks = Object.keys(schemas)
    .sort()
    .map((name) => {
      const schema = schemas[name];
      const doc = schema.description ? `  /// ${docText(schema.description)}\n` : "";
      if (!schema.properties) return `${doc}  typealias ${name} = ${swiftType(schema)}`;
      const required = new Set(schema.required ?? []);
      const fields = Object.entries(schema.properties).map(([key, value]) =>
        swiftProperty(key, value, required.has(key)),
      );
      return `${doc}  struct ${name}: Decodable, Sendable {\n${fields.join("\n")}\n  }`;
    });
  return `// Generated by scripts/native-models.mjs from packages/protocol/generated/openapi.json. Do not edit.

import Foundation

/// The published contract's shapes. Missing optional fields decode as nil; required ones must be present.
enum APIModels {
  /// The protocol this app speaks: sent as x-rei-client, and compared with a server's minClientProtocol.
  static let protocolVersion = ${version}
  /// The oldest server protocolVersion these models read; an older server is asked to update.
  static let minServerProtocol = ${minServer}

${blocks.join("\n\n")}
}
`;
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  const { PROTOCOL_VERSION, MIN_SERVER_PROTOCOL } = await import("../packages/protocol/src/contract/version.ts");
  const openapi = JSON.parse(readFileSync(OPENAPI, "utf8"));
  const protocol = { version: PROTOCOL_VERSION, minServer: MIN_SERVER_PROTOCOL };
  const outputs = [
    [KOTLIN_OUT, kotlinModels(openapi, protocol)],
    [SWIFT_OUT, swiftModels(openapi, protocol)],
  ];
  for (const [path, source] of outputs) {
    if (process.argv.includes("--check")) {
      const current = existsSync(path) ? readFileSync(path, "utf8") : "";
      if (current !== source) {
        console.error(`${path} is stale. Run \`npm run models\` and commit the result.`);
        process.exitCode = 1;
      }
    } else {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, source);
      console.log(`Wrote ${path}`);
    }
  }
}
