// `rei callers ...`: caller administration. The gateway's own CLI, inside its container, does the gateway side (it is the
// only writer of the caller store); the arguments go through unchanged and its output comes straight to the terminal,
// so a new token is shown once and never held or logged here. `--storage` adds the caller's own Garage bucket and key
// (storage/garage.ts), for a caller that needs object storage; `--qdrant` its own Qdrant collections and a token for
// them (storage/qdrant.ts), for a caller that needs vector search. The gateway knows nothing of either.
import type { Ctx } from "../ctx.ts";
import { networkName } from "../ctx.ts";
import type { StorageGrant, StorageInfo } from "../storage/garage.ts";
import { bucketOf, GarageAdmin, StorageError, validateStorageId } from "../storage/garage.ts";
import type { CollectionSpec, QdrantGrant, QdrantInfo } from "../storage/qdrant.ts";
import { describeCollection, parseCollection, QdrantAdmin, validateQdrantId } from "../storage/qdrant.ts";

const S3 = "http://rei-garage:3900";
const QDRANT = "http://rei-qdrant:6333";

/** The options this command takes out; everything else is the gateway's. */
interface Own {
  storage: boolean;
  /** `--qdrant` was given (with rotate it takes no value). */
  qdrant: boolean;
  /** The values of `--qdrant <name>[:<dims>]`, in order. */
  collections: string[];
  yes: boolean;
  rest: string[];
}

function split(args: string[]): Own | string {
  const rest: string[] = [];
  const collections: string[] = [];
  let storage = false;
  let qdrant = false;
  let yes = false;
  const takesValue = args[0] !== "rotate";
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--storage") storage = true;
    else if (arg === "--yes") yes = true;
    else if (arg === "--qdrant" || arg.startsWith("--qdrant=")) {
      qdrant = true;
      if (!takesValue) {
        if (arg !== "--qdrant") return "rotate takes --qdrant without a collection.";
        continue;
      }
      const value = arg === "--qdrant" ? args[++i] : arg.slice("--qdrant=".length);
      if (!value || value.startsWith("--")) return "--qdrant takes a collection: --qdrant <id>_<name>[:<dims>]";
      collections.push(value);
    } else rest.push(arg);
  }
  return { storage, qdrant, collections, yes, rest };
}

const gateway = (ctx: Ctx, args: string[]): Promise<number> =>
  ctx.shared.interactive(["exec", "-T", "gateway", "node", "src/cli.ts", "callers", ...args]);

/** What the gateway says about a caller: its `list` line is `<id>  active|revoked ...`. */
async function gatewayState(ctx: Ctx, id: string): Promise<"active" | "revoked" | "missing" | "unknown"> {
  const r = await ctx.shared
    .exec("gateway", ["node", "src/cli.ts", "callers", "list"], { timeoutMs: 30_000 })
    .catch(() => undefined);
  if (r?.code !== 0) return "unknown";
  const line = r.stdout.split(/\r?\n/).find((l) => l.startsWith(`${id}  `));
  if (!line) return "missing";
  return line.slice(id.length).trim().startsWith("revoked") ? "revoked" : "active";
}

export function printGrant(ctx: Ctx, id: string, g: StorageGrant): void {
  ctx.out.line();
  ctx.out.line(`Storage for ${id} (network ${networkName(ctx, "storage-shared")}, external)`);
  ctx.out.line(`  S3        ${S3}  region garage  path-style  bucket ${g.bucket}`);
  ctx.out.line(`  key id    ${g.keyId}`);
  if (g.secret) ctx.out.line(`  secret    ${g.secret}   (shown once)`);
  else
    ctx.out.line(
      "  secret    unchanged (shown only when the key is made; rotate with ./rei callers rotate <id> --storage)",
    );
  ctx.out.line("Put the key id and secret in the caller's own secrets, never in this repository.");
}

export function printQdrantGrant(ctx: Ctx, id: string, g: QdrantGrant): void {
  ctx.out.line();
  ctx.out.line(`Qdrant for ${id} (network ${networkName(ctx, "storage-shared")}, external)`);
  ctx.out.line(`  URL          ${QDRANT}  header Authorization: Bearer <token>`);
  for (const c of g.collections)
    ctx.out.line(`  collection   ${describeCollection(c)}${g.created.includes(c.name) ? "  (created)" : ""}`);
  ctx.out.line(`  token        ${g.token}   (shown once)`);
  ctx.out.line(
    g.rotated
      ? "Older tokens of this caller no longer work."
      : "Tokens printed before still work for the collections they name; ./rei callers rotate <id> --qdrant ends them.",
  );
  ctx.out.line("Put the token in the caller's own secrets, never in this repository.");
}

function printQdrantInfo(ctx: Ctx, q: QdrantInfo): void {
  const cols = q.collections
    .map(
      (c) =>
        `${c.name}${c.dims === undefined ? "" : `:${c.dims}`} (${c.points ?? "?"} point${c.points === 1 ? "" : "s"})`,
    )
    .join(", ");
  ctx.out.line(`${q.caller}  qdrant ${q.revoked ? "revoked" : "active"}  ${cols || "(no collections)"}`);
}

function printInfo(ctx: Ctx, s: StorageInfo): void {
  const key = s.keyIds.length ? `key ${s.keyIds.join(", ")}` : "no key (revoked)";
  const size = s.objects === undefined ? "" : `, ${s.objects} object${s.objects === 1 ? "" : "s"}`;
  ctx.out.line(`${s.caller}  storage ${s.bucket ?? "(no bucket)"}  ${key}${size}`);
}

const fail = (ctx: Ctx, message: string): number => {
  ctx.out.line(message);
  return 1;
};

/** Runs a storage step; an error is printed and becomes exit code 1. */
async function storageStep(ctx: Ctx, next: string | undefined, work: () => Promise<number>): Promise<number> {
  try {
    return await work();
  } catch (cause) {
    if (!(cause instanceof StorageError)) throw cause;
    ctx.out.line(`Storage: ${cause.message}${next ? `\n${next}` : ""}`);
    return 1;
  }
}

export async function callers(ctx: Ctx, args: string[]): Promise<number> {
  const parsed = split(args);
  if (typeof parsed === "string") return fail(ctx, parsed);
  const own = parsed;
  const [command, id] = own.rest;
  const admin = new GarageAdmin(ctx);
  const qdrant = new QdrantAdmin(ctx);

  if (own.yes && command !== "purge") return fail(ctx, "--yes goes with purge only.");
  if (own.storage && command !== "add" && command !== "set" && command !== "rotate")
    return fail(ctx, "--storage goes with add, set and rotate.");
  if (own.qdrant && command !== "add" && command !== "set" && command !== "rotate")
    return fail(ctx, "--qdrant goes with add, set and rotate.");
  if (command === "purge") {
    if (!id || own.rest.length !== 2) return fail(ctx, "usage: ./rei callers purge <id> [--yes]");
    return purge(ctx, admin, qdrant, id, own.yes);
  }
  if (!own.storage && !own.qdrant) {
    const code = await gateway(ctx, own.rest);
    if (command === "revoke" && id) return revokeSides(ctx, admin, qdrant, id, code);
    if (command === "list" && code === 0) return listSides(ctx, admin, qdrant, code);
    return code;
  }

  // --storage or --qdrant with add, set or rotate: everything is checked before anything is made.
  const flags = [own.storage ? "--storage" : "", own.qdrant ? "--qdrant" : ""].filter(Boolean).join(" ");
  if (!id) return fail(ctx, `usage: ./rei callers ${command} <id> ${flags}`);
  if (own.storage) {
    const bad = validateStorageId(id);
    if (bad) return fail(ctx, `${id} cannot have storage: ${bad}.`);
  }
  const collections: CollectionSpec[] = [];
  if (own.qdrant) {
    const bad = validateQdrantId(id);
    if (bad) return fail(ctx, `${id} cannot have Qdrant collections: ${bad}.`);
    for (const raw of own.collections) {
      const c = parseCollection(id, raw);
      if (typeof c === "string") return fail(ctx, c);
      collections.push(c);
    }
  }
  const again = `Run ./rei callers set ${id} ${flags} to finish; every step can be repeated.`;

  if (command === "rotate") {
    let code = 0;
    if (own.storage)
      code = await storageStep(ctx, undefined, async () => {
        printGrant(ctx, id, await admin.rotate(id));
        ctx.out.line("The old key no longer works. The gateway token was not changed.");
        return 0;
      });
    if (own.qdrant && code === 0)
      code = await storageStep(ctx, undefined, async () => {
        printQdrantGrant(ctx, id, await qdrant.rotate(id));
        ctx.out.line("The gateway token was not changed.");
        return 0;
      });
    return code;
  }

  if (command === "add") {
    const code = await gateway(ctx, own.rest);
    if (code !== 0) return code;
  } else if (own.rest.length > 2) {
    // set with options besides --storage and --qdrant: the gateway applies them first.
    const code = await gateway(ctx, own.rest);
    if (code !== 0) return code;
  } else {
    const state = await gatewayState(ctx, id);
    if (state === "missing") return fail(ctx, `${id} is not a caller. Add it first: ./rei callers add ${id} ${flags}`);
    if (state === "revoked") return fail(ctx, `${id} is revoked, so it cannot be given storage or collections.`);
  }
  if (own.storage) {
    const code = await storageStep(ctx, `${id} exists in the gateway; its storage was not made. ${again}`, async () => {
      printGrant(ctx, id, await admin.grant(id));
      return 0;
    });
    if (code !== 0) return code;
  }
  if (own.qdrant)
    return storageStep(
      ctx,
      `${id} exists in the gateway; its Qdrant collections were not all made. ${again}`,
      async () => {
        printQdrantGrant(ctx, id, await qdrant.grant(id, collections));
        return 0;
      },
    );
  return 0;
}

async function revokeSides(
  ctx: Ctx,
  admin: GarageAdmin,
  qdrant: QdrantAdmin,
  id: string,
  gatewayCode: number,
): Promise<number> {
  let code = 0;
  // Whatever the gateway said, a storage key or a Qdrant grant that is still there goes: revoke can be run again.
  if (!validateStorageId(id))
    code = await storageStep(ctx, `Run ./rei callers revoke ${id} again once Dodai's Garage is up.`, async () => {
      const n = await admin.revoke(id);
      if (n > 0)
        ctx.out.line(
          `Storage key of ${id} deleted. ${bucketOf(id)} and its data are kept; purge removes an empty bucket.`,
        );
      return 0;
    });
  if (!validateQdrantId(id)) {
    const q = await storageStep(ctx, `Run ./rei callers revoke ${id} again once Dodai's Qdrant is up.`, async () => {
      if (await qdrant.revoke(id))
        ctx.out.line(`Qdrant tokens of ${id} no longer work. Its collections are kept; purge drops them.`);
      return 0;
    });
    code ||= q;
  }
  return gatewayCode !== 0 ? gatewayCode : code;
}

async function listSides(ctx: Ctx, admin: GarageAdmin, qdrant: QdrantAdmin, code: number): Promise<number> {
  const storage = await storageStep(ctx, undefined, async () => {
    const all = await admin.list();
    if (all.length > 0) {
      ctx.out.line();
      ctx.out.line("Storage (Garage, one bucket and one key per caller):");
      for (const s of all) printInfo(ctx, s);
    }
    return code;
  });
  const vectors = await storageStep(ctx, undefined, async () => {
    const all = await qdrant.list();
    if (all.length > 0) {
      ctx.out.line();
      ctx.out.line("Qdrant (collections and a token per caller):");
      for (const q of all) printQdrantInfo(ctx, q);
    }
    return code;
  });
  return storage || vectors;
}

async function purge(ctx: Ctx, admin: GarageAdmin, qdrant: QdrantAdmin, id: string, yes: boolean): Promise<number> {
  const state = await gatewayState(ctx, id);
  if (state === "active") return fail(ctx, `${id} is still an active caller. Run ./rei callers revoke ${id} first.`);
  return storageStep(ctx, undefined, async () => {
    const info = validateStorageId(id) ? undefined : await admin.info(id);
    if (info && info.keyIds.length > 0)
      throw new StorageError(`${id} still has a storage key. Run ./rei callers revoke ${id} first.`);
    const vectors = validateQdrantId(id) ? undefined : await qdrant.info(id);
    if (vectors && !vectors.revoked)
      throw new StorageError(`${id} still has Qdrant access. Run ./rei callers revoke ${id} first.`);
    const bucket = info?.bucket;
    if (!bucket && !vectors) {
      ctx.out.line(`${id} has no storage bucket and no Qdrant collections. Nothing to purge.`);
      return 0;
    }
    if (bucket && ((info?.objects ?? 0) > 0 || (info?.bytes ?? 0) > 0))
      throw new StorageError(
        `${bucket} is not empty (${info?.objects} object${info?.objects === 1 ? "" : "s"}, ${info?.bytes} bytes). Empty it from the caller's side, then purge again.`,
      );
    const what = [
      bucket ? `the empty bucket ${bucket}` : "",
      vectors
        ? `the Qdrant collection${vectors.collections.length === 1 ? "" : "s"} ${vectors.collections.map((c) => `${c.name} (${c.points ?? "?"} points)`).join(", ") || "record"}`
        : "",
    ]
      .filter(Boolean)
      .join(" and ");
    if (!yes) {
      if (!ctx.prompter.interactive)
        throw new StorageError("purge asks for the id to be typed; run it in a terminal or add --yes.");
      const typed = (await ctx.prompter.ask(`Delete ${what}? Type ${id} to confirm: `)).trim();
      if (typed !== id) {
        ctx.out.line("Nothing was deleted.");
        return 1;
      }
    }
    if (bucket) {
      const done = await admin.purge(id);
      ctx.out.line(done ? `${bucket} deleted.` : `${bucket} was already gone.`);
    }
    if (vectors) {
      const dropped = await qdrant.purge(id);
      ctx.out.line(
        dropped.length ? `Qdrant collections dropped: ${dropped.join(", ")}.` : `Qdrant record of ${id} deleted.`,
      );
    }
    return 0;
  });
}
