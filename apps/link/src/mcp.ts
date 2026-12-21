// MCP servers (spec §4.5), ported from the Mac's McpServers.swift: Rei Link does not speak MCP. It starts the server's
// program when Rei opens its `mcp:<key>` stream and relays the program's stdin and stdout as that stream's bytes. The
// program runs outside any sandbox (the owner chose it), with the owner's login-shell PATH and only the environment
// the owner gave it. stderr goes to `mcp-<key>.log` in the state folder.
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import { join, resolve } from "node:path";
import type { DeviceOffers } from "@rei/protocol";
import { readJson, writePrivateJson } from "./files.ts";
import { LinkCallError } from "./link-client.ts";
import { type Child, type Launch, loginPath, RotatingLog, startChild } from "./process.ts";
import type { Lender, LenderContext } from "./service.ts";
import { type LinkSettings, type McpServerConfig, mcpFingerprint } from "./settings.ts";

/** A server with no traffic for this long is stopped; the next call starts it again. */
export const IDLE_MS = 10 * 60_000;
/** Starts allowed per server per minute, so a server that crashes at once does not spin. */
export const STARTS_PER_MINUTE = 3;
/** The most servers one offer may carry. */
const MAX_OFFERED = 50;

const validStream = (stream: unknown): stream is string => typeof stream === "string" && /^[0-9a-f]{32}$/.test(stream);

// ---- environment values: secrets.json, by server key then variable name ----

export type Secrets = Record<string, Record<string, string>>;

/** The saved environment values. A missing file is no values; one that does not parse is an error. */
export function readSecrets(path: string): Secrets {
  let raw: unknown;
  try {
    raw = readJson(path);
  } catch {
    throw new Error(`${path} is not valid JSON.`);
  }
  const out: Secrets = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [key, values] of Object.entries(raw)) {
    if (!values || typeof values !== "object" || Array.isArray(values)) continue;
    const kept = Object.entries(values).filter((e): e is [string, string] => typeof e[1] === "string");
    if (kept.length > 0) out[key] = Object.fromEntries(kept);
  }
  return out;
}

export function writeSecrets(path: string, secrets: Secrets): void {
  writePrivateJson(path, secrets);
}

// ---- starting a program ----

/** Why a server cannot start; the message is for the owner. */
export class LaunchError extends Error {}

export interface LaunchContext {
  /** The login shell's PATH. */
  path: string;
  home: string;
  shell: string;
  /** The saved environment values for this server. */
  values: Record<string, string>;
  /** Rei Link's own environment, for the few variables passed on. */
  inherited?: NodeJS.ProcessEnv;
}

export const defaultShell = (): string =>
  (process.env.SHELL?.startsWith("/") ? process.env.SHELL : userInfo().shell) ?? "/bin/sh";

const expandTilde = (path: string, home: string): string =>
  path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : path;

const isProgram = (path: string): boolean => {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/** The command on `path` (or as a path), the folder, and a small environment: no variable of Rei Link's own. */
export function resolveLaunch(server: McpServerConfig, context: LaunchContext): Launch {
  const { home, path } = context;
  const inherited = context.inherited ?? process.env;
  const cwd = server.workingDirectory ? expandTilde(server.workingDirectory, home) : home;
  if (!existsSync(cwd) || !statSync(cwd).isDirectory()) throw new LaunchError(`the folder ${cwd} does not exist.`);
  const command = expandTilde(server.command.trim(), home);
  let executable: string;
  if (command.includes("/")) {
    // A relative path is relative to the folder the program runs in, as the child sees it.
    executable = resolve(cwd, command);
    if (!isProgram(executable)) throw new LaunchError(`${command} is not a program it can run.`);
  } else {
    const found = path
      .split(":")
      .filter(Boolean)
      .map((dir) => join(dir, command))
      .find(isProgram);
    if (!found) throw new LaunchError(`${command} was not found on this machine's PATH.`);
    executable = found;
  }
  const user = userInfo().username;
  const env: Record<string, string> = {
    HOME: home,
    USER: user,
    LOGNAME: user,
    PATH: path,
    SHELL: context.shell,
    TMPDIR: inherited.TMPDIR ?? "/tmp",
    LANG: inherited.LANG ?? "C.UTF-8",
  };
  for (const name of server.environment) {
    const value = context.values[name];
    if (value !== undefined) env[name] = value;
  }
  return { executable, args: server.arguments, env, cwd };
}

// ---- the lender ----

interface Running {
  stream: string;
  child: Child;
  lastActive: number;
}

export interface McpDeps {
  shell?: string;
  home?: string;
  /** The login shell's PATH (read once). */
  path?: () => Promise<string>;
  now?: () => number;
  idleMs?: number;
  /** How often to look for idle servers. */
  idleCheckMs?: number;
  /** How long a program that exited gets for stderr's last words to arrive. */
  settleMs?: number;
}

export function mcpLender(context: LenderContext, deps: McpDeps = {}): Lender {
  const { link, paths, log } = context;
  const home = deps.home ?? paths.home;
  const shell = deps.shell ?? defaultShell();
  const pathPromise = (deps.path ?? (() => loginPath(shell)))();
  const now = deps.now ?? Date.now;
  const idleMs = deps.idleMs ?? IDLE_MS;
  const settleMs = deps.settleMs ?? 200;
  const running = new Map<string, Running>();
  const starts = new Map<string, number[]>();
  /** Why a server stopped on its own, or could not start; cleared by the next start. */
  const errors = new Map<string, string>();
  let servers: McpServerConfig[] = [];
  let lending = false;
  let idle: NodeJS.Timeout | undefined;

  const lendable = (): McpServerConfig[] => (lending ? servers.filter((s) => s.enabled) : []);
  const logPath = (key: string) => join(paths.state, `mcp-${key}.log`);
  const recentStarts = (key: string): number[] => (starts.get(key) ?? []).filter((t) => now() - t < 60_000);
  /** The sentence for a server that has been started too often, while that holds. */
  const tooOften = (server: McpServerConfig): string | undefined => {
    const recent = recentStarts(server.key).length;
    return recent < STARTS_PER_MINUTE
      ? undefined
      : `${server.name} on this machine stopped ${recent} times in the last minute, so Rei Link is not starting it again yet. Its log is ${logPath(server.key)}.`;
  };

  const stop = (key: string, notify = true) => {
    const run = running.get(key);
    if (!run) return;
    running.delete(key);
    link.closeStream(run.stream);
    run.child.stop();
    if (notify) context.changed();
  };
  const watchIdle = () => {
    idle = setInterval(() => {
      for (const [key, run] of [...running]) {
        if (now() - run.lastActive <= idleMs) continue;
        log.info("mcp.idle_stopped", { key });
        stop(key);
      }
    }, deps.idleCheckMs ?? 30_000);
    idle.unref();
  };

  /** Bytes from Rei, for the program's stdin. */
  const input = (key: string, stream: string, data: Uint8Array) => {
    const run = running.get(key);
    if (run?.stream !== stream) return;
    run.lastActive = now();
    run.child.write(data);
  };
  /** Bytes from the program's stdout, for Rei. */
  const output = (key: string, stream: string, data: Uint8Array) => {
    const run = running.get(key);
    if (run?.stream !== stream) return;
    run.lastActive = now();
    link.send(stream, data);
  };
  /** Rei closed the stream, or the link went: the program stops. */
  const closed = (key: string, stream: string) => {
    const run = running.get(key);
    if (run?.stream !== stream) return;
    running.delete(key);
    run.child.stop();
    context.changed();
  };
  /** The program exited on its own: the stream ends, and Rei's next call starts it again. */
  const exited = (key: string, stream: string, code: number | null) => {
    // Let stderr's last words reach the log and the status line first.
    const timer = setTimeout(() => {
      const run = running.get(key);
      if (run?.stream !== stream) return;
      running.delete(key);
      errors.set(key, run.child.lastLine ?? (code === null ? "It was stopped." : `It exited with code ${code}.`));
      link.closeStream(stream);
      context.changed();
    }, settleMs);
    timer.unref();
  };

  return {
    channels: ["mcp"],
    apply(next: LinkSettings, nextLending) {
      const before = new Map(servers.map((s) => [s.key, s]));
      for (const gone of before.keys()) {
        if (next.mcpServers.some((s) => s.key === gone)) continue;
        errors.delete(gone);
        starts.delete(gone);
      }
      servers = next.mcpServers;
      lending = nextLending;
      // Changed, disabled and removed servers stop; the service is syncing already, so no change is announced.
      for (const key of [...running.keys()]) {
        const server = servers.find((s) => s.key === key);
        if (!lending || !server?.enabled || JSON.stringify(server) !== JSON.stringify(before.get(key)))
          stop(key, false);
      }
      if (lending && !idle) watchIdle();
      if (!lending && idle) {
        clearInterval(idle);
        idle = undefined;
      }
    },
    offers(): Partial<DeviceOffers> {
      return {
        mcp: lendable()
          .slice(0, MAX_OFFERED)
          .map((s) => ({ key: s.key, name: s.name.slice(0, 120), fingerprint: mcpFingerprint(s) })),
      };
    },
    async call(channel, method, params) {
      if (method !== "open" || !channel.startsWith("mcp:"))
        throw new LinkCallError("unavailable", "Rei Link does not know that MCP request.");
      const key = channel.slice(4);
      const stream = (params as { stream?: unknown } | null)?.stream;
      if (!validStream(stream)) throw new LinkCallError("failed", "The request named no valid stream.");
      const path = await pathPromise;
      // The owner may have changed something while the PATH was read.
      const server = lendable().find((s) => s.key === key);
      if (!server) throw new LinkCallError("unavailable", "This machine no longer lends that MCP server.");
      if (running.has(key)) stop(key);
      const limited = tooOften(server);
      if (limited) {
        errors.set(key, limited);
        context.changed();
        throw new LinkCallError("unavailable", limited);
      }
      const at = now();
      starts.set(key, [...recentStarts(key), at]);
      let launch: Launch;
      try {
        launch = resolveLaunch(server, {
          path,
          home,
          shell,
          values: readSecrets(paths.secrets)[key] ?? {},
        });
      } catch (error) {
        const message = (error as Error).message;
        errors.set(key, message);
        context.changed();
        throw new LinkCallError("failed", `${server.name} on this machine could not start: ${message}`);
      }
      errors.delete(key);
      const childLog = new RotatingLog(logPath(key));
      childLog.note(`started ${[launch.executable, ...launch.args].join(" ")}`);
      const child = startChild(launch, {
        log: childLog,
        onStdout: (data) => output(key, stream, data),
        onExit: (code) => exited(key, stream, code),
      });
      running.set(key, { stream, child, lastActive: at });
      link.openStream(stream, {
        onData: (data) => input(key, stream, data),
        onClose: () => closed(key, stream),
      });
      log.info("mcp.started", { key });
      context.changed();
      return {};
    },
    status() {
      let saved: Secrets = {};
      try {
        saved = readSecrets(paths.secrets);
      } catch {
        // The commands and `rei-link doctor` report an unreadable file; the status still shows the servers.
      }
      return {
        servers: servers.map((s) => {
          const error = errors.get(s.key);
          const state = !s.enabled ? "disabled" : running.has(s.key) ? "running" : error ? "failed" : "stopped";
          const lastLine = running.has(s.key) ? undefined : error;
          const missing = s.environment.filter((name) => saved[s.key]?.[name] === undefined);
          return {
            key: s.key,
            name: s.name,
            state,
            ...(lastLine ? { lastLine } : {}),
            ...(missing.length ? { missing } : {}),
          };
        }),
      };
    },
    ops: {
      // New environment values only reach a program when it starts: stop it, and Rei's next call starts it again.
      "mcp-restart": (request) => {
        if (typeof request.key === "string") stop(request.key);
        return { ok: true };
      },
    },
    stop() {
      if (idle) {
        clearInterval(idle);
        idle = undefined;
      }
      for (const key of [...running.keys()]) stop(key, false);
    },
  };
}
