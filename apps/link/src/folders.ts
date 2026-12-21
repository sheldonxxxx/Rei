// The folders module: `rei-link folders` and `rei-link sandbox`, the env lender, and the doctor checks for them.
import { existsSync, statSync } from "node:fs";
import { basename } from "node:path";
import { parseArgs } from "node:util";
import { type Check, CommandError, type Ctx, changeSettings } from "./commands.ts";
import { envLender, probeBubblewrap } from "./env.ts";
import type { Module } from "./module.ts";
import { piEnvBinary } from "./pi-env.ts";
import { refusal, resolveReal } from "./sandbox.ts";
import { loadSettings, newKey } from "./settings.ts";

const USAGE = `Folders (run inside a bubblewrap sandbox)
  rei-link folders                 List the folders lent
  rei-link folders add <path> [--name <name>] [--read-only]
  rei-link folders remove <name|path>
  rei-link sandbox                 Show what the sandbox allows
  rei-link sandbox network on|off  Let sandboxed commands use the network (off by default)
  rei-link sandbox read add|remove <path>
                                   Another path sandboxed commands may read
  rei-link sandbox cache add|remove <path>
                                   A shared cache sandboxed commands may write (none by default)`;

/** Checks a path the owner wants to lend: it must exist, be a folder, and not be or hold anything private. */
function lendablePath(ctx: Ctx, raw: string): string {
  const real = resolveReal(raw, ctx.paths.home);
  if (!existsSync(real)) throw new CommandError(`${raw} does not exist.`);
  if (!statSync(real).isDirectory()) throw new CommandError(`${raw} is not a folder.`);
  const why = refusal(real, ctx.paths.home);
  if (why) throw new CommandError(`${real} cannot be lent: ${why}`);
  return real;
}

async function folders(ctx: Ctx, argv: string[]): Promise<void> {
  const [sub, ...rest] = argv;
  if (!sub || sub === "list") {
    const list = loadSettings(ctx.paths.settings).folders;
    if (list.length === 0) ctx.io.out("No folders lent. Add one with rei-link folders add <path>.");
    for (const f of list) {
      const missing = !existsSync(resolveReal(f.path, ctx.paths.home));
      ctx.io.out(`${f.name}  ${f.path}${f.readOnly ? "  (read only)" : ""}${missing ? "  (missing)" : ""}`);
    }
    return;
  }
  if (sub === "add") {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: { name: { type: "string" }, "read-only": { type: "boolean" } },
    });
    const [raw] = positionals;
    if (!raw || positionals.length > 1)
      throw new CommandError("Usage: rei-link folders add <path> [--name <name>] [--read-only]");
    const path = lendablePath(ctx, raw);
    const name = (values.name ?? basename(path)).trim().slice(0, 120);
    if (!name) throw new CommandError("The folder needs a name: --name <name>.");
    await changeSettings(ctx, (settings) => {
      if (settings.folders.some((f) => resolveReal(f.path, ctx.paths.home) === path))
        throw new CommandError(`${path} is already lent.`);
      if (settings.folders.some((f) => f.name === name))
        throw new CommandError(`A folder named "${name}" is already lent: choose another with --name.`);
      const key = newKey(
        name,
        settings.folders.map((f) => f.key),
      );
      return {
        ...settings,
        folders: [...settings.folders, { key, name, path, readOnly: values["read-only"] ?? false }],
      };
    });
    ctx.io.out(`Lent ${name} (${path})${values["read-only"] ? ", read only" : ""}.`);
    return;
  }
  if (sub === "remove") {
    const [target] = rest;
    if (!target || rest.length > 1) throw new CommandError("Usage: rei-link folders remove <name|path>");
    let removed = "";
    await changeSettings(ctx, (settings) => {
      const real = resolveReal(target, ctx.paths.home);
      const match = settings.folders.find(
        (f) => f.name === target || f.path === target || resolveReal(f.path, ctx.paths.home) === real,
      );
      if (!match) throw new CommandError(`No lent folder is named ${target}.`);
      removed = match.name;
      return { ...settings, folders: settings.folders.filter((f) => f !== match) };
    });
    ctx.io.out(`${removed} is no longer lent.`);
    return;
  }
  throw new CommandError(`Unknown command: rei-link folders ${sub}. Run rei-link help.`);
}

async function sandbox(ctx: Ctx, argv: string[]): Promise<void> {
  const [sub, action, raw, ...extra] = argv;
  if (!sub) {
    const s = loadSettings(ctx.paths.settings);
    ctx.io.out(`Network: ${s.sandboxNetwork ? "on" : "off (local sockets only)"}`);
    ctx.io.out(`Extra readable: ${s.extraReadable.length ? s.extraReadable.join(", ") : "none"}`);
    ctx.io.out(`Shared caches: ${s.buildCaches.length ? s.buildCaches.join(", ") : "none"}`);
    ctx.io.out("The home folder is empty inside the sandbox apart from lent folders, git config and toolchains.");
    return;
  }
  if (sub === "network") {
    if ((action !== "on" && action !== "off") || raw) throw new CommandError("Usage: rei-link sandbox network on|off");
    await changeSettings(ctx, (s) => ({ ...s, sandboxNetwork: action === "on" }));
    ctx.io.out(`Sandboxed commands ${action === "on" ? "may now use" : "can no longer use"} the network.`);
    return;
  }
  if (sub === "read" || sub === "cache") {
    const field = sub === "read" ? "extraReadable" : "buildCaches";
    if ((action !== "add" && action !== "remove") || !raw || extra.length)
      throw new CommandError(`Usage: rei-link sandbox ${sub} add|remove <path>`);
    if (action === "add") {
      const path = lendablePath(ctx, raw);
      await changeSettings(ctx, (s) => (s[field].includes(path) ? s : { ...s, [field]: [...s[field], path] }));
      ctx.io.out(`Sandboxed commands may now ${sub === "read" ? "read" : "write"} ${path}.`);
    } else {
      const real = resolveReal(raw, ctx.paths.home);
      await changeSettings(ctx, (s) => {
        if (!s[field].includes(real) && !s[field].includes(raw)) throw new CommandError(`${raw} is not in the list.`);
        return { ...s, [field]: s[field].filter((p) => p !== real && p !== raw) };
      });
      ctx.io.out(`Removed ${raw}.`);
    }
    return;
  }
  throw new CommandError(`Unknown command: rei-link sandbox ${sub}. Run rei-link help.`);
}

const CHECKS: Check[] = [
  {
    name: "Sandbox",
    run: async () => {
      const problem = probeBubblewrap();
      if (!problem) return { ok: true, detail: "bubblewrap can create a sandbox." };
      return {
        ok: false,
        detail: `${problem} On Ubuntu 23.10 and later, AppArmor may block the user namespaces bubblewrap needs: the Rei Link for Linux section of docs/device-link.md shows the profile that allows them.`,
      };
    },
  },
  {
    name: "pi-env",
    run: async () => {
      const binary = piEnvBinary();
      return typeof binary === "string"
        ? { ok: false, detail: binary }
        : { ok: true, detail: `pi-env ${binary.version} matches this release.` };
    },
  },
  {
    name: "Folders",
    run: async (ctx) => {
      const list = loadSettings(ctx.paths.settings).folders;
      if (list.length === 0) return { ok: "warn", detail: "No folders lent (rei-link folders add <path>)." };
      const missing = list.filter((f) => !existsSync(resolveReal(f.path, ctx.paths.home))).map((f) => f.name);
      return missing.length
        ? { ok: "warn", detail: `Missing, so not lent: ${missing.join(", ")}.` }
        : { ok: true, detail: `${list.length} lent.` };
    },
  },
];

export const foldersModule: Module = {
  lender: (context) => envLender(context),
  commands: { folders, sandbox },
  checks: CHECKS,
  usage: USAGE,
};
