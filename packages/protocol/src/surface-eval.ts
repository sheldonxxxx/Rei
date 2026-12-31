// Evaluates A2UI dynamic values and checks against a surface's data model: bindings (`{"@path": ...}`), Rei's catalog
// functions (required, regex, length, numeric, email, formatString, and, or, not) and the `@index` system function.
// Pure and renderer-local, so the web renderer and the server's action check give the same answer.

import { testPattern } from "./linear-regex.ts";

export type SurfaceData = Record<string, unknown>;

export interface EvalContext {
  data: SurfaceData;
  /** The data path of the template item being drawn; relative paths resolve against it. */
  scope?: string;
  /** The template item's index, for `@index`. */
  index?: number;
}

type Json = Record<string, unknown>;

const unescapeToken = (k: string) => k.replace(/~1/g, "/").replace(/~0/g, "~");

/** The absolute path of `path` in `scope` (a path inside a template is relative to its item). */
export function absolutePath(path: string, scope?: string): string {
  if (path.startsWith("/")) return path;
  if (path === "" || path === ".") return scope ?? "/";
  return `${scope && scope !== "/" ? scope : ""}/${path}`;
}

/** The value at a JSON Pointer, or undefined. */
export function pointerGet(data: unknown, pointer: string): unknown {
  if (pointer === "" || pointer === "/") return data;
  if (!pointer.startsWith("/")) return undefined;
  let node: unknown = data;
  for (const raw of pointer.slice(1).split("/")) {
    if (node === null || typeof node !== "object") return undefined;
    node = (node as Record<string, unknown>)[unescapeToken(raw)];
  }
  return node;
}

/** A copy of `data` with `value` at `pointer` (intermediate objects are created). */
export function pointerSet(data: SurfaceData, pointer: string, value: unknown): SurfaceData {
  if (pointer === "" || pointer === "/")
    return value && typeof value === "object" && !Array.isArray(value) ? { ...(value as SurfaceData) } : data;
  const keys = pointer.slice(1).split("/").map(unescapeToken);
  if (keys.some((k) => k === "__proto__" || k === "constructor" || k === "prototype")) return data;
  const copy = (node: unknown, i: number): unknown => {
    const key = keys[i] as string;
    const base: Record<string, unknown> | unknown[] = Array.isArray(node)
      ? [...node]
      : node && typeof node === "object"
        ? { ...(node as Record<string, unknown>) }
        : key === "0" // a list starts at 0; "2026" is a name
          ? []
          : {};
    (base as Record<string, unknown>)[key] =
      i === keys.length - 1 ? value : copy((node as Record<string, unknown> | undefined)?.[key], i + 1);
    return base;
  };
  return copy(data, 0) as SurfaceData;
}

const isBinding = (v: unknown): v is { "@path": string } =>
  !!v && typeof v === "object" && !Array.isArray(v) && typeof (v as Json)["@path"] === "string";
const isCall = (v: unknown): v is { "@call": string; args?: Json } =>
  !!v && typeof v === "object" && !Array.isArray(v) && typeof (v as Json)["@call"] === "string";

export interface CheckResult {
  valid: boolean;
  message?: string;
}

const asResult = (v: unknown): CheckResult => {
  if (v && typeof v === "object" && typeof (v as Json).valid === "boolean")
    return {
      valid: (v as Json).valid as boolean,
      ...(typeof (v as Json).message === "string" ? { message: (v as Json).message as string } : {}),
    };
  return { valid: v === true };
};

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function toText(v: unknown): string {
  if (v === undefined || v === null) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return JSON.stringify(v);
}

/** formatString's `${...}` interpolation: data paths only (a nested function call yields nothing). */
export function interpolate(template: string, ctx: EvalContext): string {
  return template.replace(/(\\)?\$\{([^}]*)\}/g, (match, escaped: string | undefined, expr: string) => {
    if (escaped) return match.slice(1);
    const path = expr.trim();
    if (/^[A-Za-z_@][\w]*\(/.test(path)) return "";
    return toText(pointerGet(ctx.data, absolutePath(path, ctx.scope)));
  });
}

/** Resolves a dynamic value: a literal as it is, a binding looked up, a function called. */
export function resolveDynamic(value: unknown, ctx: EvalContext): unknown {
  if (isBinding(value)) return pointerGet(ctx.data, absolutePath(value["@path"], ctx.scope));
  if (isCall(value)) return callFunction(value["@call"], value.args ?? {}, ctx);
  return value;
}

export function resolveText(value: unknown, ctx: EvalContext): string {
  return toText(resolveDynamic(value, ctx));
}

function callFunction(name: string, args: Json, ctx: EvalContext): unknown {
  const arg = (k: string) => resolveDynamic(args[k], ctx);
  switch (name) {
    case "required": {
      const v = arg("value");
      return !(v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0));
    }
    case "regex": {
      const v = toText(arg("value"));
      return testPattern(typeof args.pattern === "string" ? args.pattern : "", v);
    }
    case "length": {
      const n = toText(arg("value")).length;
      const min = typeof args.min === "number" ? args.min : undefined;
      const max = typeof args.max === "number" ? args.max : undefined;
      return (min === undefined || n >= min) && (max === undefined || n <= max);
    }
    case "numeric": {
      const raw = arg("value");
      const n =
        typeof raw === "number" ? raw : raw === "" || raw === undefined || raw === null ? Number.NaN : Number(raw);
      if (Number.isNaN(n)) return false;
      const min = typeof args.min === "number" ? args.min : undefined;
      const max = typeof args.max === "number" ? args.max : undefined;
      return (min === undefined || n >= min) && (max === undefined || n <= max);
    }
    case "email":
      return EMAIL.test(toText(arg("value")));
    case "formatString": {
      const raw = arg("value");
      return typeof raw === "string" ? interpolate(raw, ctx) : "";
    }
    case "and":
      return Array.isArray(args.values) && args.values.every((v) => asResult(resolveDynamic(v, ctx)).valid);
    case "or":
      return Array.isArray(args.values) && args.values.some((v) => asResult(resolveDynamic(v, ctx)).valid);
    case "not":
      return !asResult(arg("value")).valid;
    case "@index":
      return (ctx.index ?? 0) + (typeof args.offset === "number" ? args.offset : 0);
    default:
      return undefined;
  }
}

/** The messages of a component's failing `@checks` (empty when it passes). */
export function failingChecks(component: Json, ctx: EvalContext): string[] {
  const checks = component["@checks"];
  if (!Array.isArray(checks)) return [];
  const out: string[] = [];
  for (const rule of checks as Json[]) {
    const result = asResult(resolveDynamic(rule.condition, ctx));
    if (!result.valid)
      out.push(typeof rule.message === "string" ? rule.message : (result.message ?? "This value is not valid."));
  }
  return out;
}

/** Resolves an action event's context: each value resolved against the data model. */
export function resolveContext(context: unknown, ctx: EvalContext): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!context || typeof context !== "object") return out;
  for (const [k, v] of Object.entries(context as Json)) out[k] = resolveDynamic(v, ctx);
  return out;
}

interface ComponentNode {
  id: string;
  child?: unknown;
  children?: unknown;
  tabs?: unknown;
  steps?: unknown;
}

function staticChildRefs(c: ComponentNode): string[] {
  const out: string[] = [];
  if (typeof c.child === "string") out.push(c.child);
  if (Array.isArray(c.children)) {
    for (const x of c.children) if (typeof x === "string") out.push(x);
  } else if (c.children && typeof c.children === "object" && typeof (c.children as Json).componentId === "string") {
    out.push((c.children as Json).componentId as string);
  }
  if (Array.isArray(c.tabs)) {
    for (const t of c.tabs)
      if (t && typeof t === "object" && typeof (t as Json).child === "string") out.push((t as Json).child as string);
  }
  if (Array.isArray(c.steps)) {
    for (const s of c.steps)
      if (s && typeof s === "object" && typeof (s as Json).child === "string") out.push((s as Json).child as string);
  }
  return out;
}

/**
 * Returns every live `EvalContext` at which `targetId` renders from `"root"` across static and repeated template
 * containers (`children: { componentId, path }`), bounded against runaway nesting or huge arrays.
 */
export function componentEvalContexts(
  components: readonly ComponentNode[],
  data: SurfaceData,
  targetId: string,
  limits: { maxDepth?: number; maxInstances?: number } = {},
): EvalContext[] {
  const byId = new Map(components.map((c) => [c.id, c]));
  if (!byId.has(targetId)) return [];
  const parents = new Map<string, string[]>();
  for (const c of components) {
    for (const ref of staticChildRefs(c)) {
      const list = parents.get(ref);
      if (list) list.push(c.id);
      else parents.set(ref, [c.id]);
    }
  }
  const canReach = new Set<string>([targetId]);
  const stack = [targetId];
  while (stack.length > 0) {
    const id = stack.pop()!;
    for (const p of parents.get(id) ?? []) {
      if (!canReach.has(p)) {
        canReach.add(p);
        stack.push(p);
      }
    }
  }
  if (!canReach.has("root")) return [];

  const maxDepth = limits.maxDepth ?? 40;
  const maxInstances = limits.maxInstances ?? 5_000;
  const out: EvalContext[] = [];
  let visited = 0;

  const walk = (id: string, scope: string | undefined, index: number | undefined, depth: number) => {
    if (depth > maxDepth || !canReach.has(id) || out.length >= maxInstances || ++visited > maxInstances * 4) return;
    const c = byId.get(id);
    if (!c) return;
    if (id === targetId) {
      out.push({
        data,
        ...(scope !== undefined ? { scope } : {}),
        ...(index !== undefined ? { index } : {}),
      });
    }
    if (typeof c.child === "string") walk(c.child, scope, index, depth + 1);
    if (Array.isArray(c.children)) {
      for (const x of c.children) if (typeof x === "string") walk(x, scope, index, depth + 1);
    } else if (
      c.children &&
      typeof c.children === "object" &&
      typeof (c.children as Json).componentId === "string" &&
      typeof (c.children as Json).path === "string"
    ) {
      const childId = (c.children as Json).componentId as string;
      const base = absolutePath((c.children as Json).path as string, scope);
      const items = pointerGet(data, base);
      if (Array.isArray(items) && canReach.has(childId)) {
        for (let i = 0; i < items.length && out.length < maxInstances && visited <= maxInstances * 4; i++) {
          walk(childId, `${base === "/" ? "" : base}/${i}`, i, depth + 1);
        }
      }
    }
    if (Array.isArray(c.tabs)) {
      for (const t of c.tabs)
        if (t && typeof t === "object" && typeof (t as Json).child === "string")
          walk((t as Json).child as string, scope, index, depth + 1);
    }
    if (Array.isArray(c.steps)) {
      for (const s of c.steps)
        if (s && typeof s === "object" && typeof (s as Json).child === "string")
          walk((s as Json).child as string, scope, index, depth + 1);
    }
  };

  walk("root", undefined, undefined, 0);
  return out;
}

/** A component whose checks fail, where it is drawn. */
export interface FailingComponent {
  id: string;
  ctx: EvalContext;
  messages: string[];
}

/**
 * The components in a subtree whose `@checks` fail, in reading order. A repeated template is checked once per item with
 * that item's scope, exactly as it is drawn, so a field bound to `qty` is looked up in its own row.
 */
export function failingInside(
  components: readonly ComponentNode[],
  rootId: string,
  ctx: EvalContext,
  limits: { maxDepth?: number; maxInstances?: number } = {},
): FailingComponent[] {
  const byId = new Map(components.map((c) => [c.id, c]));
  const maxDepth = limits.maxDepth ?? 40;
  const maxInstances = limits.maxInstances ?? 20_000;
  const out: FailingComponent[] = [];
  let visited = 0;
  const walk = (id: string, at: EvalContext, depth: number) => {
    const c = byId.get(id);
    if (!c || depth > maxDepth || ++visited > maxInstances) return;
    const messages = failingChecks(c as unknown as Json, at);
    if (messages.length > 0) out.push({ id, ctx: at, messages });
    const template = c.children && !Array.isArray(c.children) ? (c.children as Json) : undefined;
    if (template && typeof template.componentId === "string" && typeof template.path === "string") {
      const base = absolutePath(template.path, at.scope);
      const items = pointerGet(at.data, base);
      if (Array.isArray(items))
        for (let i = 0; i < items.length; i++)
          walk(template.componentId, { data: at.data, scope: `${base === "/" ? "" : base}/${i}`, index: i }, depth + 1);
    }
    for (const ref of staticChildRefs(template ? { ...c, children: undefined } : c)) walk(ref, at, depth + 1);
  };
  walk(rootId, ctx, 0);
  return out;
}
