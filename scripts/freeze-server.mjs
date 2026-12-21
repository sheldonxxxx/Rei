// Freezes a server release's contract and sample answers into packages/protocol/fixtures/servers/<version>/, so the
// contract check, the server test and the Mac and Android tests keep reading answers the way that release sends them
// (docs/contract.md#changing-the-contract).
//   node scripts/freeze-server.mjs v0.4.0                  the contract in packages/protocol/generated (a release PR)
//   node scripts/freeze-server.mjs v0.3.1 --from v0.3.1    the contract a git revision published
// It writes openapi.json and stream.schema.json as that release published them, and responses.json: a full and a
// minimal answer, built from that release's own schemas, for every type packages/protocol/fixtures/responses.json
// names. The minimal answer leaves out every field that release does not require, which is what an app built from a
// newer contract must still read. A type that release never sends is listed under `_notSent`.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { contractBreaks, SERVERS_DIR } from "./contract-compat.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const GENERATED = join(root, "packages/protocol/generated");
const RESPONSES = join(root, "packages/protocol/fixtures/responses.json");
const MAX_DEPTH = 8;

function pointer(doc, ref) {
  let value = doc;
  for (const part of ref.replace(/^#\//, "").split("/")) value = value?.[part];
  return value;
}

function resolve(doc, schema) {
  let current = schema ?? {};
  for (let hops = 0; current.$ref && hops < 32; hops++) current = pointer(doc, current.$ref) ?? {};
  return current;
}

/** The first non-null alternative of a schema, and whether null is allowed. */
function firstAlternative(doc, schema) {
  const resolved = resolve(doc, schema);
  if (resolved.type === "null") return { schema: undefined, nullable: true };
  const list = resolved.anyOf ?? resolved.oneOf;
  if (!list) return { schema: resolved, nullable: false };
  let nullable = false;
  let first;
  for (const variant of list) {
    const inner = firstAlternative(doc, variant);
    nullable ||= inner.nullable;
    first ??= inner.schema;
  }
  return { schema: first, nullable };
}

/**
 * A sample value for `schema` in `doc`. `full` fills every field and one item per list; minimal (`full` false) gives
 * only required fields, empty lists and maps, and null where null is allowed.
 */
export function sampleValue(doc, schema, full, state = { n: 0 }, depth = 0, hint = "value") {
  const { schema: shape, nullable } = firstAlternative(doc, schema);
  if (!shape || (!full && nullable)) return null;
  if (shape.const !== undefined) return shape.const;
  if (shape.enum) return shape.enum[0];
  const type = Array.isArray(shape.type) ? shape.type.find((t) => t !== "null") : shape.type;
  const deeper = depth >= MAX_DEPTH ? false : full;
  switch (type) {
    case "string": {
      if (shape.format === "date-time") return "2026-12-20T00:00:00.000Z";
      state.n += 1;
      const fit = (text) => text.padEnd(shape.minLength ?? 0, "x").slice(0, shape.maxLength ?? Number.MAX_SAFE_INTEGER);
      const candidates = [`${hint}-${state.n}`, `${hint.toLowerCase()}-${state.n}`, `${state.n}`, "a"].map(fit);
      const pattern = shape.pattern ? new RegExp(shape.pattern, "u") : undefined;
      return candidates.find((text) => !pattern || pattern.test(text)) ?? candidates[0];
    }
    case "integer":
      return Math.min(Math.max(shape.minimum ?? 1, 1), shape.maximum ?? Number.MAX_SAFE_INTEGER);
    case "number":
      return Math.min(Math.max(shape.minimum ?? 1.5, 1.5), shape.maximum ?? Number.MAX_SAFE_INTEGER);
    case "boolean":
      return true;
    case "array": {
      const count = Math.max(deeper ? 1 : 0, shape.minItems ?? 0);
      return Array.from({ length: count }, () => sampleValue(doc, shape.items ?? {}, deeper, state, depth + 1, hint));
    }
    default: {
      if (!shape.properties && typeof shape.additionalProperties === "object") {
        return deeper ? { key: sampleValue(doc, shape.additionalProperties, deeper, state, depth + 1, "key") } : {};
      }
      if (!shape.properties) return {};
      const required = new Set(shape.required ?? []);
      const out = {};
      for (const [name, property] of Object.entries(shape.properties)) {
        if (!required.has(name) && !deeper) continue;
        out[name] = sampleValue(doc, property, deeper, state, depth + 1, name);
      }
      return out;
    }
  }
}

/** The frozen answers for `names`: `{ name: [full, minimal] }` from the older contract, plus `_notSent`. */
export function frozenAnswers(older, current, names) {
  const { shapes } = contractBreaks(older, current);
  const answers = {};
  const notSent = [];
  const state = { n: 0 };
  for (const name of names) {
    const shape = shapes.get(name);
    if (!shape) {
      notSent.push(name);
      continue;
    }
    answers[name] = [sampleValue(older.openapi, shape, true, state), sampleValue(older.openapi, shape, false, state)];
  }
  return { answers, notSent };
}

/** Writes a frozen server to `dir`: the older contract and its answers for `names` (see the top of this file). */
export function writeFrozenServer(dir, version, older, current, names) {
  const { answers, notSent } = frozenAnswers(older, current, names);
  mkdirSync(dir, { recursive: true });
  const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
  writeFileSync(join(dir, "openapi.json"), json(older.openapi));
  writeFileSync(join(dir, "stream.schema.json"), json(older.stream));
  writeFileSync(
    join(dir, "responses.json"),
    json({
      _note: `Answers as Rei ${version} sends them, built from its own contract by scripts/freeze-server.mjs: a full and a minimal one per type the apps decode. The server test checks them against the current contract; the Mac checks and the Android tests decode them with the generated models.`,
      _notSent: notSent,
      ...answers,
    }),
  );
  return { answers, notSent };
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  const version = process.argv[2];
  const fromIndex = process.argv.indexOf("--from");
  const revision = fromIndex > 0 ? process.argv[fromIndex + 1] : undefined;
  if (!version || !/^v\d+\.\d+\.\d+(-[\w.]+)?$/.test(version) || (fromIndex > 0 && !revision)) {
    console.error("Usage: node scripts/freeze-server.mjs vX.Y.Z [--from <git revision>]");
    process.exit(2);
  }
  const read = (name) =>
    revision
      ? execFileSync("git", ["show", `${revision}:packages/protocol/generated/${name}`], {
          cwd: root,
          encoding: "utf8",
          maxBuffer: 64 * 1024 * 1024,
        })
      : readFileSync(join(GENERATED, name), "utf8");
  const older = { openapi: JSON.parse(read("openapi.json")), stream: JSON.parse(read("stream.schema.json")) };
  const current = {
    openapi: JSON.parse(readFileSync(join(GENERATED, "openapi.json"), "utf8")),
    stream: JSON.parse(readFileSync(join(GENERATED, "stream.schema.json"), "utf8")),
  };
  const names = Object.keys(JSON.parse(readFileSync(RESPONSES, "utf8"))).filter((name) => !name.startsWith("_"));
  const dir = join(SERVERS_DIR, version);
  const { answers, notSent } = writeFrozenServer(dir, version, older, current, names);
  console.log(`Froze ${version} in ${dir}: ${Object.keys(answers).length} answer types, ${notSent.length} not sent.`);
}
