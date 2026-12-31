import { type A2uiComponent, absolutePath, pointerGet, pointerSet, type SurfaceData } from "@rei/protocol";

/** What the reader typed or picked on a surface and has not sent: which input, and where its value goes. */
export interface LocalInput {
  componentId: string;
  /** The binding as the component writes it, to see that the input still means the same value. */
  binding: string;
  /** The input as the surface draws it (its row and id), whose check messages show. */
  key: string;
}
export type LocalInputs = ReadonlyMap<string, LocalInput>;

const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);

/** Whether every list row on the way to `path` is still the row it was, by its content or its id. */
function sameRows(path: string, before: SurfaceData, after: SurfaceData): boolean {
  const parts = path.split("/");
  for (let i = 2; i < parts.length; i++) {
    if (!Array.isArray(pointerGet(before, parts.slice(0, i).join("/") || "/"))) continue;
    const row = parts.slice(0, i + 1).join("/");
    const [was, is] = [pointerGet(before, row), pointerGet(after, row)];
    const id = (v: unknown) => (v && typeof v === "object" ? (v as Record<string, unknown>).id : undefined);
    if (!same(was, is) && (id(was) === undefined || id(was) !== id(is))) return false;
  }
  return true;
}

/**
 * A surface's data after a new revision: the new data, with the reader's unsent input put back where its component is
 * still there and nobody else changed that value (the contract in packages/protocol/src/surfaces.ts, `Surface`).
 */
export function keepLocalInput(
  inputs: LocalInputs,
  shown: SurfaceData,
  before: SurfaceData,
  after: SurfaceData,
  components: ReadonlyMap<string, A2uiComponent>,
): { data: SurfaceData; inputs: LocalInputs } {
  let data = after;
  const kept = new Map<string, LocalInput>();
  for (const [path, input] of inputs) {
    const value = components.get(input.componentId)?.value as { "@path"?: unknown } | undefined;
    if (value?.["@path"] !== input.binding) continue;
    if (!same(pointerGet(before, path), pointerGet(after, path)) || !sameRows(path, before, after)) continue;
    data = pointerSet(data, path, pointerGet(shown, path));
    kept.set(path, input);
  }
  return { data, inputs: kept };
}

/** The data paths an action sends (its context's bindings), so the reader's input there counts as sent. */
export function sentPaths(context: unknown, scope?: string): string[] {
  if (!context || typeof context !== "object") return [];
  if (Array.isArray(context)) return context.flatMap((v) => sentPaths(v, scope));
  const record = context as Record<string, unknown>;
  if (typeof record["@path"] === "string") return [absolutePath(record["@path"], scope)];
  return Object.values(record).flatMap((v) => sentPaths(v, scope));
}

/** The inputs left when everything at, above or under `paths` is sent. */
export function withoutSent(inputs: LocalInputs, paths: readonly string[]): LocalInputs {
  const sent = (path: string) =>
    paths.some((p) => p === "/" || p === path || path.startsWith(`${p}/`) || p.startsWith(`${path}/`));
  return new Map([...inputs].filter(([path]) => !sent(path)));
}
