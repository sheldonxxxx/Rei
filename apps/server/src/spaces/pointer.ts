// Safe JSON-Pointer operations for Space dataModel updates and direct zero-LLM mutations.
import { pointerGet, type SpaceDataOp, type SurfaceDataModel } from "@rei/protocol";
import { Invalid } from "../util/errors.ts";

const FORBIDDEN_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

const unescapeToken = (token: string) => token.replace(/~1/g, "/").replace(/~0/g, "~");

export function parsePointer(pointer: string): string[] {
  if (!pointer.startsWith("/")) {
    throw new Invalid(`JSON Pointer path must start with "/": ${JSON.stringify(pointer)}`);
  }
  if (pointer === "/") return [];
  const segments = pointer.slice(1).split("/").map(unescapeToken);
  for (const segment of segments) {
    if (FORBIDDEN_SEGMENTS.has(segment)) {
      throw new Invalid(`Forbidden JSON Pointer segment: ${JSON.stringify(segment)}`);
    }
  }
  return segments;
}

function cloneData(data: SurfaceDataModel): SurfaceDataModel {
  return structuredClone(data);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isArrayIndex(segment: string): boolean {
  return /^(0|[1-9]\d*)$/.test(segment);
}

/** Whether a missing parent of this segment is a list: one starts at its first item, and "2026" is a name. */
const startsList = (segment: string) => segment === "0" || segment === "-";

function setAt(root: SurfaceDataModel, segments: string[], value: unknown): SurfaceDataModel {
  if (segments.length === 0) {
    if (!isObject(value)) throw new Invalid('Setting "/" requires a JSON object.');
    return structuredClone(value);
  }
  const next = cloneData(root);
  let cur: Record<string, unknown> | unknown[] = next;
  for (let i = 0; i < segments.length - 1; i++) {
    const key = segments[i]!;
    const childKey = segments[i + 1]!;
    if (Array.isArray(cur)) {
      if (!isArrayIndex(key)) throw new Invalid(`Invalid array index ${JSON.stringify(key)} in path.`);
      const idx = Number(key);
      if (idx > cur.length) throw new Invalid(`Array index ${idx} out of bounds.`);
      const existing = cur[idx];
      if (!isObject(existing) && !Array.isArray(existing)) {
        cur[idx] = startsList(childKey) ? [] : {};
      }
      cur = cur[idx] as Record<string, unknown> | unknown[];
    } else {
      const existing = cur[key];
      if (!isObject(existing) && !Array.isArray(existing)) {
        cur[key] = startsList(childKey) ? [] : {};
      }
      cur = cur[key] as Record<string, unknown> | unknown[];
    }
  }
  const leaf = segments[segments.length - 1]!;
  if (Array.isArray(cur)) {
    if (leaf === "-") {
      cur.push(structuredClone(value));
    } else {
      if (!isArrayIndex(leaf)) throw new Invalid(`Invalid array index ${JSON.stringify(leaf)} in path.`);
      const idx = Number(leaf);
      if (idx > cur.length) throw new Invalid(`Array index ${idx} out of bounds.`);
      cur[idx] = structuredClone(value);
    }
  } else {
    cur[leaf] = structuredClone(value);
  }
  return next;
}

function removeAt(root: SurfaceDataModel, segments: string[]): SurfaceDataModel {
  if (segments.length === 0) throw new Invalid('Cannot remove root "/".');
  const next = cloneData(root);
  let cur: Record<string, unknown> | unknown[] = next;
  for (let i = 0; i < segments.length - 1; i++) {
    const key = segments[i]!;
    const child: unknown = Array.isArray(cur) ? (isArrayIndex(key) ? cur[Number(key)] : undefined) : cur[key];
    if (!isObject(child) && !Array.isArray(child)) {
      return next;
    }
    cur = child;
  }
  const leaf = segments[segments.length - 1]!;
  if (Array.isArray(cur)) {
    if (!isArrayIndex(leaf)) throw new Invalid(`Invalid array index ${JSON.stringify(leaf)} in path.`);
    const idx = Number(leaf);
    if (idx < cur.length) cur.splice(idx, 1);
  } else {
    delete cur[leaf];
  }
  return next;
}

export function applyDataOp(
  dataModel: SurfaceDataModel,
  op: SpaceDataOp,
): { dataModel: SurfaceDataModel; changedPaths: string[] } {
  const segments = parsePointer(op.path);
  const changedPaths = [op.path];
  let next: SurfaceDataModel;

  switch (op.op) {
    case "set": {
      if (op.value === undefined) throw new Invalid('The "set" operation requires a value.');
      next = setAt(dataModel, segments, op.value);
      break;
    }
    case "toggle": {
      const current = pointerGet(dataModel, op.path);
      if (current !== undefined && typeof current !== "boolean") {
        throw new Invalid(`Cannot toggle non-boolean value at ${op.path}.`);
      }
      next = setAt(dataModel, segments, !(current === true));
      break;
    }
    case "append": {
      if (op.value === undefined) throw new Invalid('The "append" operation requires a value.');
      const current = pointerGet(dataModel, op.path);
      const list = Array.isArray(current) ? [...current] : current === undefined ? [] : null;
      if (list === null) throw new Invalid(`Target at ${op.path} is not an array.`);
      list.push(structuredClone(op.value));
      next = setAt(dataModel, segments, list);
      break;
    }
    case "remove": {
      next = removeAt(dataModel, segments);
      break;
    }
  }

  if (op.clearPath) {
    const clearSegments = parsePointer(op.clearPath);
    const existing = pointerGet(next, op.clearPath);
    const cleared = typeof existing === "boolean" ? false : Array.isArray(existing) ? [] : "";
    next = setAt(next, clearSegments, cleared);
    if (!changedPaths.includes(op.clearPath)) changedPaths.push(op.clearPath);
  }

  return { dataModel: next, changedPaths };
}

export function applyDataOps(
  dataModel: SurfaceDataModel,
  ops: readonly SpaceDataOp[],
): { dataModel: SurfaceDataModel; changedPaths: string[] } {
  let current = cloneData(dataModel);
  const changed: string[] = [];
  for (const op of ops) {
    const applied = applyDataOp(current, op);
    current = applied.dataModel;
    for (const p of applied.changedPaths) {
      if (!changed.includes(p)) changed.push(p);
    }
  }
  return { dataModel: current, changedPaths: changed };
}
