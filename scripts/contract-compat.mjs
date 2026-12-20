// Fails when the published contract changes in a way an older client or a supported older server cannot live with
// (docs/contract.md#changing-the-contract). It compares the generated contract with:
//   - every frozen server in packages/protocol/fixtures/servers/<version>/ (its openapi.json and stream.schema.json);
//   - the contract on the base branch: CONTRACT_BASE (a git revision; CI sets it), else the merge base with origin/main.
//     Without either it says so and checks only the frozen servers.
//   node scripts/contract-compat.mjs   (part of `npm run check:static`)
//
// A frozen server may list breaks it accepts in accepted-breaks.json (each with its reason): changes made before this
// check existed. Every listed break must still happen, so the list never outlives its reason.
//
// Two kinds of break, each checked only while that side is still supported:
//   - older clients: an app built against the older contract, talking to this server. Checked while the older
//     contract's protocol is at least MIN_CLIENT_PROTOCOL (older ones are refused with client_outdated anyway).
//   - newer clients: an app built against this contract, talking to the older server. Checked while the older
//     contract's protocol is at least MIN_SERVER_PROTOCOL (older servers get "update the server" from the app).
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
export const SERVERS_DIR = join(root, "packages/protocol/fixtures/servers");
const GENERATED = join(root, "packages/protocol/generated");
const METHODS = ["get", "put", "post", "patch", "delete"];

const OLD = "older clients";
const NEW = "newer clients";

/** The value a local JSON pointer (`#/components/schemas/X`) names in `doc`. */
function pointer(doc, ref) {
  let value = doc;
  for (const part of ref.replace(/^#\//, "").split("/")) value = value?.[part.replace(/~1/g, "/").replace(/~0/g, "~")];
  return value;
}

/** The schema behind any chain of `$ref`s, and the last ref followed. */
function resolve(doc, schema) {
  let current = schema ?? {};
  let ref;
  for (let hops = 0; current.$ref && hops < 32; hops++) {
    ref = current.$ref;
    current = pointer(doc, ref) ?? {};
  }
  return { schema: current, ref };
}

/** A union's non-null alternatives and whether null is allowed. A plain schema is a one-alternative union. */
function alternatives(doc, schema) {
  const { schema: resolved } = resolve(doc, schema);
  if (resolved.type === "null") return { variants: [], nullable: true };
  if (Array.isArray(resolved.type)) {
    const types = resolved.type.filter((type) => type !== "null");
    return {
      variants: types.map((type) => ({ ...resolved, type })),
      nullable: types.length < resolved.type.length,
    };
  }
  const list = resolved.anyOf ?? resolved.oneOf;
  if (!list) return { variants: [schema], nullable: false };
  const variants = [];
  let nullable = false;
  for (const variant of list) {
    const inner = alternatives(doc, variant);
    variants.push(...inner.variants);
    nullable ||= inner.nullable;
  }
  return { variants, nullable };
}

function kindOf(schema) {
  if (schema.const !== undefined || schema.enum) {
    const values = schema.enum ?? [schema.const];
    const type = typeof values[0];
    return type === "number" ? (values.every(Number.isInteger) ? "integer" : "number") : type;
  }
  if (typeof schema.type === "string") return schema.type;
  if (schema.properties || schema.additionalProperties !== undefined) return "object";
  if (schema.items) return "array";
  return "any";
}

const valuesOf = (schema) => schema.enum ?? (schema.const !== undefined ? [schema.const] : undefined);

class Comparison {
  constructor(base, current, breaks) {
    this.base = base;
    this.current = current;
    this.breaks = breaks;
    this.seen = new Set();
    /** Current named schema → the base schema found at the same place, for freezing an older server's answers. */
    this.shapes = new Map();
  }

  report(side, where, message) {
    this.breaks.push({ side, where, message });
  }

  /**
   * Compares one value's schema. `direction` is "response" (the server writes it) or "request" (a client writes it).
   * `optional` marks a response field that is not required on both sides: the generated models read such a field as
   * nullable, so its own nullability does not matter.
   */
  compare(baseSchema, currentSchema, where, direction, optional = false) {
    const base = resolve(this.base, baseSchema);
    const current = resolve(this.current, currentSchema);
    if (current.ref?.startsWith("#/components/schemas/")) {
      const name = current.ref.slice("#/components/schemas/".length);
      if (!this.shapes.has(name)) this.shapes.set(name, baseSchema);
    }
    if (base.ref && current.ref) {
      const key = `${direction}|${base.ref}|${current.ref}|${optional}`;
      if (this.seen.has(key)) return;
      this.seen.add(key);
    }
    const before = alternatives(this.base, baseSchema);
    const after = alternatives(this.current, currentSchema);
    if (before.nullable !== after.nullable && !optional) {
      if (direction === "response" && after.nullable) this.report(OLD, where, "can now be null");
      if (direction === "response" && before.nullable) this.report(NEW, where, "could be null on the older server");
      if (direction === "request" && before.nullable) this.report(OLD, where, "no longer accepts null");
    }
    if (before.variants.length === 0 || after.variants.length === 0) {
      if (before.variants.length !== after.variants.length) this.report(OLD, where, "changed to or from null only");
      return;
    }
    if (before.variants.length === 1 && after.variants.length === 1) {
      this.compareOne(before.variants[0], after.variants[0], where, direction);
      return;
    }
    this.compareUnion(before.variants, after.variants, where, direction);
  }

  /** Matches a union's alternatives by their discriminator constant, their schema name or their position. */
  compareUnion(before, after, where, direction) {
    const keyed = (doc, variants) => {
      const resolved = variants.map((variant) => resolve(doc, variant));
      const discriminator = Object.keys(resolved[0]?.schema.properties ?? {}).find((name) =>
        resolved.every(({ schema }) => schema.properties?.[name]?.const !== undefined),
      );
      return new Map(
        resolved.map(({ schema, ref }, index) => [
          discriminator ? `${discriminator}=${schema.properties[discriminator].const}` : (ref ?? `#${index}`),
          variants[index],
        ]),
      );
    };
    const left = keyed(this.base, before);
    const right = keyed(this.current, after);
    if (before.length === 1 && direction === "response") {
      this.report(OLD, where, "became a union: an older client reads only one shape");
    }
    for (const [key, schema] of left) {
      const match = right.get(key);
      if (match) this.compare(schema, match, `${where}<${key}>`, direction);
      else if (direction === "request") this.report(OLD, where, `no longer accepts the ${key} alternative`);
    }
  }

  compareOne(baseSchema, currentSchema, where, direction) {
    const base = resolve(this.base, baseSchema).schema;
    const current = resolve(this.current, currentSchema).schema;
    const before = kindOf(base);
    const after = kindOf(current);
    if (before === "any" || after === "any") return;
    const beforeValues = valuesOf(base);
    const afterValues = valuesOf(current);
    if (before !== after) {
      const widened = before === "integer" && after === "number";
      const narrowed = before === "number" && after === "integer";
      if (widened && direction === "response") this.report(OLD, where, "integer became number");
      else if (narrowed && direction === "request") this.report(OLD, where, "number became integer");
      else if (!widened && !narrowed) this.report(OLD, where, `type changed from ${before} to ${after}`);
      return;
    }
    if (afterValues && direction === "request") {
      const lost = beforeValues ? beforeValues.filter((value) => !afterValues.includes(value)) : ["any value"];
      if (lost.length) this.report(OLD, where, `no longer accepts ${lost.map((v) => JSON.stringify(v)).join(", ")}`);
    }
    if (base.const !== undefined && current.const !== undefined && base.const !== current.const) {
      this.report(
        OLD,
        where,
        `constant changed from ${JSON.stringify(base.const)} to ${JSON.stringify(current.const)}`,
      );
    }
    if (before === "array") this.compare(base.items ?? {}, current.items ?? {}, `${where}[]`, direction);
    if (before === "object") this.compareObject(base, current, where, direction);
  }

  compareObject(base, current, where, direction) {
    const beforeProps = base.properties ?? {};
    const afterProps = current.properties ?? {};
    const beforeRequired = new Set(base.required ?? []);
    const afterRequired = new Set(current.required ?? []);
    const closed = current.additionalProperties === false;
    for (const [name, schema] of Object.entries(beforeProps)) {
      const at = `${where}.${name}`;
      if (!(name in afterProps)) {
        if (direction === "response") this.report(OLD, at, "field removed");
        else if (closed) this.report(OLD, at, "field removed: the server refuses fields it does not know");
        continue;
      }
      const wasRequired = beforeRequired.has(name);
      const isRequired = afterRequired.has(name);
      if (direction === "response" && wasRequired && !isRequired) this.report(OLD, at, "no longer required");
      if (direction === "response" && !wasRequired && isRequired)
        this.report(NEW, at, "became required: the older server may leave it out");
      if (direction === "request" && !wasRequired && isRequired) this.report(OLD, at, "became required");
      const optional = direction === "response" && !(wasRequired && isRequired);
      this.compare(schema, afterProps[name], at, direction, optional);
    }
    for (const name of Object.keys(afterProps)) {
      if (name in beforeProps || !afterRequired.has(name)) continue;
      if (direction === "response") this.report(NEW, `${where}.${name}`, "new field is required: add it as optional");
      else this.report(OLD, `${where}.${name}`, "new request field is required: add it as optional");
    }
    const beforeMap = typeof base.additionalProperties === "object" ? base.additionalProperties : undefined;
    const afterMap = typeof current.additionalProperties === "object" ? current.additionalProperties : undefined;
    if (beforeMap && afterMap) this.compare(beforeMap, afterMap, `${where}{}`, direction);
  }
}

const normalizePath = (path) => path.replace(/\{[^}]+\}/g, "{}");

/** A route's query parameters as one object schema, so they compare like a body. */
function querySchema(operation) {
  const params = (operation.parameters ?? []).filter((param) => param.in === "query");
  return {
    type: "object",
    properties: Object.fromEntries(params.map((param) => [param.name, param.schema ?? {}])),
    required: params.filter((param) => param.required).map((param) => param.name),
    additionalProperties: false,
  };
}

const jsonAnswers = (operation) =>
  Object.entries(operation.responses ?? {}).filter(
    ([status, answer]) => /^2/.test(status) && answer.content?.["application/json"],
  );

function compareRoutes(comparison, base, current) {
  const currentRoutes = new Map();
  for (const [path, item] of Object.entries(current.paths ?? {})) currentRoutes.set(normalizePath(path), item);
  for (const [path, item] of Object.entries(base.paths ?? {})) {
    const currentItem = currentRoutes.get(normalizePath(path));
    for (const method of METHODS) {
      const before = item[method];
      if (!before) continue;
      const name = `${method.toUpperCase()} ${path}`;
      const after = currentItem?.[method];
      if (!after) {
        comparison.report(OLD, name, "route removed");
        continue;
      }
      for (const [type, content] of Object.entries(before.requestBody?.content ?? {})) {
        const match = after.requestBody?.content?.[type];
        if (match) comparison.compare(content.schema ?? {}, match.schema ?? {}, `${name} body`, "request");
        else comparison.report(OLD, `${name} body`, `no longer accepts ${type}`);
      }
      if (!before.requestBody && after.requestBody?.required) comparison.report(OLD, `${name} body`, "now required");
      comparison.compare(querySchema(before), querySchema(after), `${name} query`, "request");
      for (const [status, answer] of jsonAnswers(before)) {
        const match = after.responses?.[status]?.content?.["application/json"];
        const at = `${name} ${status}`;
        if (match)
          comparison.compare(answer.content["application/json"].schema ?? {}, match.schema ?? {}, at, "response");
        else comparison.report(OLD, at, "no longer answers with JSON at this status");
      }
    }
  }
}

function compareStreams(comparison, base, current) {
  for (const [name, stream] of Object.entries(base.streams ?? {})) {
    const match = current.streams?.[name];
    if (!match) {
      comparison.report(OLD, `stream ${name}`, "stream removed");
      continue;
    }
    for (const [event, schema] of Object.entries(stream.events ?? {})) {
      const after = match.events?.[event];
      const at = `stream ${name} event ${event}`;
      if (after) comparison.compare(schema, after, at, "response");
      else comparison.report(OLD, at, "event removed");
    }
  }
}

/**
 * The breaks between an older contract and the current one. `base` and `current` are `{ openapi, stream }`.
 * `sides` picks which kinds to report (both by default). Also returns `shapes`: for each current named schema an
 * answer uses, the base schema found at the same place (or undefined when the older server never sends it).
 */
export function contractBreaks(base, current, sides = { olderClients: true, newerClients: true }) {
  const breaks = [];
  const routes = new Comparison(base.openapi, current.openapi, breaks);
  compareRoutes(routes, base.openapi, current.openapi);
  if (base.stream && current.stream)
    compareStreams(new Comparison(base.stream, current.stream, breaks), base.stream, current.stream);
  const wanted = breaks.filter(
    ({ side }) => (side === OLD && sides.olderClients !== false) || (side === NEW && sides.newerClients !== false),
  );
  return { breaks: wanted, shapes: routes.shapes };
}

/** The protocol an older contract speaks (its OpenAPI `info.version`). */
export const protocolOf = (contract) => Number(contract.openapi.info?.version ?? 1);

function readContract(dir) {
  return {
    openapi: JSON.parse(readFileSync(join(dir, "openapi.json"), "utf8")),
    stream: existsSync(join(dir, "stream.schema.json"))
      ? JSON.parse(readFileSync(join(dir, "stream.schema.json"), "utf8"))
      : undefined,
  };
}

/** Every frozen server, oldest name first: `{ name, dir, contract, accepted }`. */
export function frozenServers(dir = SERVERS_DIR) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(dir, entry.name, "openapi.json")))
    .map((entry) => {
      const at = join(dir, entry.name);
      const acceptedFile = join(at, "accepted-breaks.json");
      const accepted = existsSync(acceptedFile) ? JSON.parse(readFileSync(acceptedFile, "utf8")).breaks : [];
      return { name: entry.name, dir: at, contract: readContract(at), accepted };
    })
    .sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }));
}

const sameBreak = (a, b) => a.side === b.side && a.where === b.where && a.message === b.message;

/** Splits breaks into those not accepted, and accepted entries that no longer happen (`stale`). */
export function applyAccepted(breaks, accepted = []) {
  return {
    breaks: breaks.filter((found) => !accepted.some((entry) => sameBreak(entry, found))),
    stale: accepted.filter((entry) => !breaks.some((found) => sameBreak(entry, found))),
  };
}

const git = (...args) =>
  execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });

/** The base branch's contract, or a reason it was skipped. */
function baseContract() {
  const named = process.env.CONTRACT_BASE;
  let revision;
  if (named) {
    revision = git("rev-parse", "--verify", `${named}^{commit}`).trim();
  } else {
    for (const attempt of [
      ["merge-base", "HEAD", "origin/main"],
      ["rev-parse", "--verify", "origin/main^{commit}"],
    ]) {
      try {
        revision = git(...attempt).trim();
        break;
      } catch {}
    }
    if (!revision) return { skipped: "no origin/main to compare with (set CONTRACT_BASE)" };
  }
  try {
    const show = (name) => JSON.parse(git("show", `${revision}:packages/protocol/generated/${name}`));
    return {
      name: `base ${revision.slice(0, 7)}`,
      contract: { openapi: show("openapi.json"), stream: show("stream.schema.json") },
    };
  } catch {
    return { skipped: `${revision.slice(0, 7)} has no generated contract` };
  }
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  const { MIN_CLIENT_PROTOCOL, MIN_SERVER_PROTOCOL } = await import("../packages/protocol/src/contract/version.ts");
  const current = readContract(GENERATED);
  const baselines = frozenServers().map(({ name, contract, accepted }) => ({
    name: `server ${name}`,
    contract,
    accepted,
  }));
  const base = baseContract();
  if (base.contract) baselines.push(base);
  else console.log(`Skipped the base branch: ${base.skipped}.`);
  let failed = 0;
  for (const { name, contract, accepted } of baselines) {
    const protocol = protocolOf(contract);
    const sides = { olderClients: protocol >= MIN_CLIENT_PROTOCOL, newerClients: protocol >= MIN_SERVER_PROTOCOL };
    const { breaks, stale } = applyAccepted(contractBreaks(contract, current, sides).breaks, accepted);
    for (const { side, where, message } of breaks)
      console.error(`${name} (protocol ${protocol}), ${side}: ${where}: ${message}`);
    for (const { where, message } of stale)
      console.error(
        `${name}: accepted break no longer happens, remove it from accepted-breaks.json: ${where}: ${message}`,
      );
    failed += breaks.length + stale.length;
  }
  if (failed > 0) {
    console.error(
      `\n${failed} breaking contract change(s). Add fields as optional, never rename or remove one, and keep old shapes until their protocol is unsupported (docs/contract.md#changing-the-contract).`,
    );
    process.exit(1);
  }
  console.log(
    `The contract is compatible with ${baselines.map(({ name }) => name).join(", ") || "nothing to compare"}.`,
  );
}
