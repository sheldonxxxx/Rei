// The MCP module: `rei-link mcp`, the MCP lender, and a doctor check for the servers. Environment values are typed
// here (never on a command line) and kept in secrets.json; settings hold only their names.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { type Check, CommandError, type Ctx, changeSettings } from "./commands.ts";
import { askControl } from "./control.ts";
import { exposure } from "./files.ts";
import { defaultShell, LaunchError, mcpLender, readSecrets, resolveLaunch, writeSecrets } from "./mcp.ts";
import type { Module } from "./module.ts";
import { loginPath } from "./process.ts";
import { loadSettings, type McpServerConfig, newKey } from "./settings.ts";

const USAGE = `MCP servers (programs on this machine that Rei can use as connectors; they run outside any sandbox)
  rei-link mcp                     List the servers lent
  rei-link mcp add <name> [--env NAME]... [--cwd <dir>] -- <command> [args...]
  rei-link mcp remove <name|key>   Remove a server and its saved values
  rei-link mcp on|off <name|key>   Lend a server, or stop lending it
  rei-link mcp env <name>          Show which environment values are saved
  rei-link mcp env <name> set NAME
                                   Type a value (not shown); it is kept in secrets.json
  rei-link mcp env <name> unset NAME
  rei-link mcp import <file>       Add the stdio servers of a Claude Desktop or Cursor JSON file`;

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const NAME_MAX = 120;

function find(servers: McpServerConfig[], target: string | undefined): McpServerConfig {
  if (!target) throw new CommandError("Name the server: rei-link mcp <command> <name>.");
  const match = servers.find((s) => s.name === target) ?? servers.find((s) => s.key === target);
  if (!match) throw new CommandError(`No MCP server is named ${target}. Run rei-link mcp to list them.`);
  return match;
}

const envName = (name: string | undefined): string => {
  if (!name || !ENV_NAME.test(name))
    throw new CommandError(`${name ?? "A name"} is not an environment variable name (letters, digits and _).`);
  return name;
};

/** Reads the saved values, turning an unreadable file into something the owner can act on. */
function secretsOf(ctx: Ctx) {
  try {
    return readSecrets(ctx.paths.secrets);
  } catch (error) {
    throw new CommandError(`${(error as Error).message} Fix or remove it, then try again.`);
  }
}

/** A running program keeps the environment it started with: ask the service to stop it, so Rei's next call restarts it. */
async function restart(ctx: Ctx, key: string): Promise<void> {
  await askControl(ctx.paths.control, { op: "mcp-restart", key });
}

// ---- import ----

export interface ImportedServer {
  name: string;
  command: string;
  arguments: string[];
  workingDirectory?: string;
  /** The environment values from the file, for secrets.json. */
  values: Record<string, string>;
}

export interface ImportResult {
  servers: ImportedServer[];
  /** Entries that are not stdio servers (no command). */
  skipped: string[];
}

const text = (value: unknown): string =>
  typeof value === "string" ? value : typeof value === "number" || typeof value === "boolean" ? String(value) : "";
const object = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

/**
 * Servers from a JSON file in the common shape `{ "mcpServers": { "<name>": { command, args, env, cwd } } }` (also
 * `servers`, or the map on its own), as the Mac's import reads it. Entries without a command (remote ones) are skipped
 * and named.
 */
export function parseMcpImport(source: string): ImportResult {
  let root: unknown;
  try {
    root = JSON.parse(source);
  } catch {
    throw new CommandError("That file is not JSON.");
  }
  const top = object(root);
  if (!top) throw new CommandError("That file is not JSON.");
  const map = object(top.mcpServers) ?? object(top.servers) ?? top;
  const result: ImportResult = { servers: [], skipped: [] };
  for (const name of Object.keys(map).sort()) {
    const entry = object(map[name]);
    if (!entry) continue;
    const command = text(entry.command);
    if (!command) {
      result.skipped.push(name);
      continue;
    }
    const values: Record<string, string> = {};
    for (const [k, v] of Object.entries(object(entry.env) ?? {})) if (k) values[k] = text(v);
    const cwd = text(entry.cwd);
    result.servers.push({
      name,
      command,
      arguments: Array.isArray(entry.args) ? entry.args.map(text) : [],
      ...(cwd ? { workingDirectory: cwd } : {}),
      values,
    });
  }
  if (result.servers.length === 0 && result.skipped.length === 0)
    throw new CommandError("No MCP servers found in that file.");
  return result;
}

async function importFile(ctx: Ctx, argv: string[]): Promise<void> {
  const [file, ...extra] = argv;
  if (!file || extra.length) throw new CommandError("Usage: rei-link mcp import <file>");
  let source: string;
  try {
    source = readFileSync(resolve(file), "utf8");
  } catch {
    throw new CommandError(`${file} could not be read.`);
  }
  const parsed = parseMcpImport(source);
  const notes: string[] = [];
  const imported: McpServerConfig[] = [];
  const saved = secretsOf(ctx);
  const settings = loadSettings(ctx.paths.settings);
  const keys = new Set(settings.mcpServers.map((s) => s.key));
  const names = new Set(settings.mcpServers.map((s) => s.name));
  for (const item of parsed.servers) {
    const name = item.name.trim().slice(0, NAME_MAX);
    if (!name || names.has(name)) {
      notes.push(`Skipped ${item.name}: a server with that name is already lent.`);
      continue;
    }
    const valid = Object.keys(item.values).filter((n) => ENV_NAME.test(n));
    for (const bad of Object.keys(item.values).filter((n) => !ENV_NAME.test(n)))
      notes.push(`Ignored ${bad} of ${name}: not an environment variable name.`);
    const key = newKey(name, keys);
    keys.add(key);
    names.add(name);
    imported.push({
      key,
      name,
      command: item.command.trim(),
      arguments: item.arguments,
      ...(item.workingDirectory ? { workingDirectory: item.workingDirectory } : {}),
      environment: valid.sort(),
      enabled: true,
    });
    // Empty values are not saved, as on the Mac.
    const values = Object.fromEntries(valid.map((n) => [n, item.values[n] ?? ""]).filter(([, v]) => v));
    if (Object.keys(values).length) saved[key] = values;
  }
  if (imported.length) {
    // The values first, so a server that starts at once finds them.
    writeSecrets(ctx.paths.secrets, saved);
    await changeSettings(ctx, (s) => ({ ...s, mcpServers: [...s.mcpServers, ...imported] }));
    ctx.io.out(
      `Imported ${imported.length} server${imported.length === 1 ? "" : "s"}: ${imported.map((s) => s.name).join(", ")}.`,
    );
    if (imported.some((s) => saved[s.key])) {
      ctx.io.out(
        "Their environment values are saved in secrets.json. The file you imported still holds them in plain text: delete it if you no longer need it.",
      );
    }
  }
  if (parsed.skipped.length) ctx.io.out(`Skipped, not stdio servers (no command): ${parsed.skipped.join(", ")}.`);
  for (const note of notes) ctx.io.out(note);
  if (!imported.length && !parsed.skipped.length) throw new CommandError("Nothing was imported.");
}

// ---- the commands ----

async function add(ctx: Ctx, argv: string[]): Promise<void> {
  const split = argv.indexOf("--");
  const usage = "Usage: rei-link mcp add <name> [--env NAME]... [--cwd <dir>] -- <command> [args...]";
  if (split < 0) throw new CommandError(usage);
  const [command, ...args] = argv.slice(split + 1);
  const { values, positionals } = parseArgs({
    args: argv.slice(0, split),
    allowPositionals: true,
    options: { env: { type: "string", multiple: true }, cwd: { type: "string" } },
  });
  const name = positionals[0]?.trim().slice(0, NAME_MAX);
  if (!name || positionals.length > 1 || !command) throw new CommandError(usage);
  const environment = [...new Set((values.env ?? []).map(envName))];
  // A relative path means the folder you are in now, not wherever the service runs.
  const program = command.includes("/") ? resolve(command) : command;
  const cwd = values.cwd ? (values.cwd.startsWith("~") ? values.cwd : resolve(values.cwd)) : undefined;
  let key = "";
  await changeSettings(ctx, (settings) => {
    if (settings.mcpServers.some((s) => s.name === name))
      throw new CommandError(`An MCP server named "${name}" already exists: choose another name.`);
    key = newKey(
      name,
      settings.mcpServers.map((s) => s.key),
    );
    const server: McpServerConfig = {
      key,
      name,
      command: program,
      arguments: args,
      ...(cwd ? { workingDirectory: cwd } : {}),
      environment,
      enabled: true,
    };
    return { ...settings, mcpServers: [...settings.mcpServers, server] };
  });
  ctx.io.out(`Added ${name}. Rei asks you to approve it before its tools work.`);
  for (const variable of environment) ctx.io.out(`Give ${variable} a value: rei-link mcp env ${name} set ${variable}`);
}

async function remove(ctx: Ctx, argv: string[]): Promise<void> {
  const [target, ...extra] = argv;
  if (!target || extra.length) throw new CommandError("Usage: rei-link mcp remove <name|key>");
  let removed: McpServerConfig | undefined;
  await changeSettings(ctx, (settings) => {
    removed = find(settings.mcpServers, target);
    return { ...settings, mcpServers: settings.mcpServers.filter((s) => s !== removed) };
  });
  if (!removed) return;
  // Its values go with it.
  const saved = secretsOf(ctx);
  if (saved[removed.key]) {
    delete saved[removed.key];
    writeSecrets(ctx.paths.secrets, saved);
  }
  ctx.io.out(`Removed ${removed.name} and its saved values.`);
}

async function enable(ctx: Ctx, on: boolean, argv: string[]): Promise<void> {
  const [target, ...extra] = argv;
  if (!target || extra.length) throw new CommandError(`Usage: rei-link mcp ${on ? "on" : "off"} <name|key>`);
  let name = "";
  await changeSettings(ctx, (settings) => {
    const server = find(settings.mcpServers, target);
    name = server.name;
    return { ...settings, mcpServers: settings.mcpServers.map((s) => (s === server ? { ...s, enabled: on } : s)) };
  });
  ctx.io.out(on ? `${name} is lent.` : `${name} is no longer lent; it stops now if it was running.`);
}

async function env(ctx: Ctx, argv: string[]): Promise<void> {
  const [target, action, raw, ...extra] = argv;
  const server = find(loadSettings(ctx.paths.settings).mcpServers, target);
  if (!action) {
    const saved = secretsOf(ctx)[server.key] ?? {};
    if (server.environment.length === 0) ctx.io.out(`${server.name} gets no environment variables.`);
    for (const name of server.environment) ctx.io.out(`${name}  ${saved[name] === undefined ? "no value" : "saved"}`);
    return;
  }
  if ((action !== "set" && action !== "unset") || extra.length)
    throw new CommandError(`Usage: rei-link mcp env <name> set|unset NAME`);
  const variable = envName(raw);
  const saved = secretsOf(ctx);
  const values = { ...saved[server.key] };
  if (action === "set") {
    // Asked for here, without echo: a value on the command line would stay in the shell history.
    const value = await ctx.io.ask(`Value for ${variable} (not shown): `, { secret: true });
    if (!value)
      throw new CommandError(
        "Nothing was typed, so nothing was saved. To remove a value: rei-link mcp env <name> unset NAME",
      );
    values[variable] = value;
  } else {
    if (values[variable] === undefined && !server.environment.includes(variable))
      throw new CommandError(`${server.name} has no ${variable}.`);
    delete values[variable];
  }
  // The values first, so a server that starts at once finds them.
  if (Object.keys(values).length) saved[server.key] = values;
  else delete saved[server.key];
  writeSecrets(ctx.paths.secrets, saved);
  const listed = server.environment.includes(variable);
  if (action === "set" ? !listed : listed)
    await changeSettings(ctx, (settings) => ({
      ...settings,
      mcpServers: settings.mcpServers.map((s) =>
        s.key === server.key
          ? {
              ...s,
              environment:
                action === "set" ? [...s.environment, variable] : s.environment.filter((n) => n !== variable),
            }
          : s,
      ),
    }));
  await restart(ctx, server.key);
  if (action === "set") {
    ctx.io.out(`Saved ${variable} for ${server.name}; it applies the next time the server starts.`);
    if (!listed) ctx.io.out(`${variable} is new to its definition, so Rei asks you to approve ${server.name} again.`);
  } else {
    ctx.io.out(`Removed ${variable} from ${server.name}${listed ? ", and from its environment list" : ""}.`);
    if (listed) ctx.io.out(`Its definition changed, so Rei asks you to approve ${server.name} again.`);
  }
}

async function mcp(ctx: Ctx, argv: string[]): Promise<void> {
  const [sub, ...rest] = argv;
  if (!sub || sub === "list") {
    const list = loadSettings(ctx.paths.settings).mcpServers;
    if (list.length === 0)
      ctx.io.out("No MCP servers lent. Add one with rei-link mcp add <name> -- <command> [args...].");
    const saved = secretsOf(ctx);
    for (const s of list) {
      ctx.io.out(
        `${s.name}${s.enabled ? "" : "  (off)"}  ${[s.command, ...s.arguments].join(" ")}${s.workingDirectory ? `  in ${s.workingDirectory}` : ""}`,
      );
      if (s.environment.length)
        ctx.io.out(
          `  env: ${s.environment.map((n) => `${n}${saved[s.key]?.[n] === undefined ? " (no value)" : ""}`).join(", ")}`,
        );
    }
    return;
  }
  switch (sub) {
    case "add":
      return add(ctx, rest);
    case "remove":
      return remove(ctx, rest);
    case "on":
    case "off":
      return enable(ctx, sub === "on", rest);
    case "env":
      return env(ctx, rest);
    case "import":
      return importFile(ctx, rest);
  }
  throw new CommandError(`Unknown command: rei-link mcp ${sub}. Run rei-link help.`);
}

const CHECKS: Check[] = [
  {
    name: "MCP servers",
    run: async (ctx) => {
      const list = loadSettings(ctx.paths.settings).mcpServers.filter((s) => s.enabled);
      if (list.length === 0) return { ok: true, detail: "None lent." };
      const secrets = readSecrets(ctx.paths.secrets);
      const path = await loginPath(defaultShell());
      const problems: string[] = [];
      for (const s of list) {
        try {
          resolveLaunch(s, { path, home: ctx.paths.home, shell: defaultShell(), values: secrets[s.key] ?? {} });
        } catch (error) {
          if (!(error instanceof LaunchError)) throw error;
          problems.push(`${s.name}: ${error.message}`);
        }
        const missing = s.environment.filter((n) => secrets[s.key]?.[n] === undefined);
        if (missing.length)
          problems.push(`${s.name} has no value for ${missing.join(", ")} (rei-link mcp env ${s.name} set NAME).`);
      }
      const unsafe = exposure(ctx.paths.secrets);
      if (unsafe) problems.push(unsafe);
      return problems.length
        ? { ok: "warn", detail: problems.join(" ") }
        : { ok: true, detail: `${list.length} lent; their programs are found.` };
    },
  },
];

export const mcpModule: Module = {
  lender: (context) => mcpLender(context),
  commands: { mcp },
  checks: CHECKS,
  usage: USAGE,
};
