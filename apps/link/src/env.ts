// Folders (spec §4.3): the `env` and `env-outside` channels run `pi-env serve --token <t>`, inside bubblewrap or not,
// with its stdin and stdout as the link's byte stream. One daemon per channel; closing the stream ends it and
// everything it started. A passive reader of pi-env's frames tells `rei-link status` which command is running.
import { execFileSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import type { DeviceOffers } from "@rei/protocol";
import { ensurePrivateDir } from "./files.ts";
import { GitGuard, type Quarantined } from "./git-guard.ts";
import { LinkCallError } from "./link-client.ts";
import { type PiEnvBinary, piEnvBinary } from "./pi-env.ts";
import { type Child, loginPath, RotatingLog, startChild } from "./process.ts";
import { isRunning, onlyDaemonLeft, processTree } from "./process-tree.ts";
import { bwrapArgs, cacheEnvironment, findGitPaths, refusal, resolveReal } from "./sandbox.ts";
import type { Lender, LenderContext } from "./service.ts";
import type { FolderConfig, LinkSettings } from "./settings.ts";

/** Why bubblewrap cannot sandbox here, or undefined when it can. */
export function probeBubblewrap(): string | undefined {
  try {
    // The same namespaces and special mounts the sandbox uses, so a host that allows bubblewrap but not a fresh
    // /proc (a container with masked paths) is caught here, not at the first command.
    execFileSync(
      "bwrap",
      ["--unshare-all", "--die-with-parent", "--ro-bind", "/", "/", "--proc", "/proc", "--dev", "/dev", "true"],
      {
        stdio: ["ignore", "ignore", "pipe"],
        timeout: 10_000,
      },
    );
    return undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return "Folders not lent: bubblewrap is not installed (Debian and Ubuntu: sudo apt install bubblewrap).";
    const detail =
      String((error as { stderr?: Buffer }).stderr ?? "")
        .trim()
        .split("\n")[0] ?? "";
    return `Folders not lent: bubblewrap cannot create a sandbox here (${detail || "it failed"}). Run rei-link doctor.`;
  }
}

/** Reads pi-env's frames (4-byte length, type, 4-byte id, 4-byte JSON length, JSON) without touching the relay. */
export class PiEnvFrameSniffer {
  static readonly REQUEST = 1;
  static readonly RESULT = 2;
  static readonly ERROR = 3;
  static readonly MAX_FRAME = 16 * 1024 * 1024;
  readonly #marker: Buffer;
  #stdin: Buffer = Buffer.alloc(0);
  #stdout: Buffer = Buffer.alloc(0);
  #synced = false;
  readonly #active = new Map<number, { cwd: string; command: string }>();
  readonly #open = new Set<number>();
  #lastRequest = performance.now();

  constructor(token: string) {
    this.#marker = Buffer.from(`PI-ENV ${token}\n`);
  }

  get activeCount(): number {
    return this.#active.size;
  }

  /** When the daemon last began or finished something, in the clock of `performance.now()`; undefined while it works. */
  get idleSince(): number | undefined {
    return this.#open.size === 0 ? this.#lastRequest : undefined;
  }

  /** The most recent command still running. */
  latest(): { cwd: string; command: string } | undefined {
    return [...this.#active.values()].at(-1);
  }

  feedStdin(data: Uint8Array): void {
    this.#stdin = this.#drain(Buffer.concat([this.#stdin, data]), (type, id, json) => {
      if (type !== PiEnvFrameSniffer.REQUEST) return;
      this.#lastRequest = performance.now();
      // A watch lasts until it is cancelled, and only reads.
      if (json.op !== "watch") this.#open.add(id);
      if (json.op !== "exec") return;
      const argv = Array.isArray(json.argv) ? json.argv.filter((a): a is string => typeof a === "string") : [];
      const text = (typeof json.command === "string" && json.command ? json.command : argv.join(" ")).trim();
      if (!text) return;
      this.#active.delete(id);
      this.#active.set(id, { cwd: typeof json.cwd === "string" ? json.cwd : "", command: text.slice(0, 120) });
    });
  }

  feedStdout(data: Uint8Array): void {
    let buffer = Buffer.concat([this.#stdout, data]);
    if (!this.#synced) {
      const at = buffer.indexOf(this.#marker);
      if (at < 0) {
        this.#stdout = buffer.length > 1024 * 1024 ? buffer.subarray(buffer.length - this.#marker.length) : buffer;
        return;
      }
      buffer = buffer.subarray(at + this.#marker.length);
      this.#synced = true;
    }
    this.#stdout = this.#drain(buffer, (type, id) => {
      if (type !== PiEnvFrameSniffer.RESULT && type !== PiEnvFrameSniffer.ERROR) return;
      this.#lastRequest = performance.now();
      this.#open.delete(id);
      this.#active.delete(id);
    });
  }

  #drain(buffer: Buffer, handle: (type: number, id: number, json: Record<string, unknown>) => void): Buffer {
    let rest = buffer;
    while (rest.length >= 4) {
      const length = rest.readUInt32BE(0);
      if (length < 9 || length > PiEnvFrameSniffer.MAX_FRAME) return Buffer.alloc(0);
      if (rest.length < 4 + length) break;
      const type = rest[4] ?? 0;
      const id = rest.readUInt32BE(5);
      const jsonLength = rest.readUInt32BE(9);
      if (jsonLength > 0 && 9 + jsonLength <= length) {
        try {
          const json = JSON.parse(rest.subarray(13, 13 + jsonLength).toString("utf8")) as unknown;
          if (json && typeof json === "object") handle(type, id, json as Record<string, unknown>);
        } catch {
          // Not JSON: not a frame this reader knows.
        }
      }
      rest = rest.subarray(4 + length);
    }
    return Buffer.from(rest);
  }
}

interface Running {
  stream: string;
  child: Child;
  sniffer: PiEnvFrameSniffer;
  guard?: GitGuard | undefined;
  idleTimer?: NodeJS.Timeout | undefined;
}

const killAll = (pids: readonly number[]): void => {
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
};

export interface EnvDeps {
  probe?: () => string | undefined;
  binary?: () => PiEnvBinary | string;
  shell?: string;
  home?: string;
  /** How long a sandbox with nothing to do is kept for the next command. */
  idleMs?: number;
}

/** Long enough for the next of a chat's commands, short enough that the owner's own `git init` rarely meets a sandbox. */
const SANDBOX_IDLE_MS = 15_000;

const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;
const LOW_BUFFERED_BYTES = 1 * 1024 * 1024;
const validToken = (token: unknown): token is string =>
  typeof token === "string" && token.length > 0 && token.length <= 128 && /^[0-9a-f]+$/.test(token);
const validStream = (stream: unknown): stream is string => typeof stream === "string" && /^[0-9a-f]{32}$/.test(stream);

export function envLender(context: LenderContext, deps: EnvDeps = {}): Lender {
  const { link, paths, log } = context;
  const home = deps.home ?? paths.home;
  const shell = deps.shell ?? (process.env.SHELL?.startsWith("/") ? process.env.SHELL : userInfo().shell) ?? "/bin/sh";
  const pathPromise = loginPath(shell);
  const tempDir = join(paths.sandboxCache, "..", "tmp");
  const running = new Map<string, Running>();
  let settings: LinkSettings | undefined;
  let lending = false;
  let headless = true;
  let bubblewrap: string | undefined;
  let binary: PiEnvBinary | string = "Not checked yet.";
  let sandboxKey = "";
  /** Writable folders lent read only for now, and why (too large to scan for git repositories). */
  let demoted = new Map<string, string>();
  /** `.git` entries the guard moved aside, newest last. */
  const quarantined: Quarantined[] = [];
  let guardProblem: string | undefined;

  const lendable = (): FolderConfig[] =>
    (settings?.folders ?? []).filter((f) => {
      const real = resolveReal(f.path, home);
      return refusal(real, home) === undefined && existsSync(real) && statSync(real).isDirectory();
    });
  const problem = (): string | undefined => {
    if (!settings || settings.folders.length === 0) return undefined;
    if (bubblewrap) return bubblewrap;
    if (typeof binary === "string") return `Folders not lent: ${binary}`;
    return undefined;
  };

  /** The last sandbox that is ending: the next one, and a command outside, wait for its guard's last scan. */
  let ending: Promise<void> | undefined;

  /**
   * Ends a daemon's run. Its guard's last scan happens once nothing the sandbox ran is left, so nothing writes after it;
   * `now` is for when Rei Link itself stops, and does not wait.
   */
  const finish = (run: Running, how: "stop" | "kill" | "now") => {
    clearInterval(run.idleTimer);
    const guard = run.guard;
    run.guard = undefined;
    const pids = guard && run.child.pid !== undefined ? (processTree(run.child.pid) ?? []).map((p) => p.pid) : [];
    if (how === "stop") run.child.stop();
    else {
      run.child.kill();
      killAll(pids);
    }
    if (!guard) return;
    if (how === "now") {
      guard.stop();
      return;
    }
    const before = ending;
    const wait = (async () => {
      await before;
      // A daemon asked to stop gets its grace period, then all of it is killed.
      const grace = performance.now() + (how === "stop" ? 2500 : 0);
      do {
        await new Promise((resolve) => setTimeout(resolve, pids.length ? 10 : 100).unref());
        if (performance.now() > grace) killAll(pids);
      } while (pids.some(isRunning) && performance.now() < grace + 2000);
      guard.stop();
    })();
    const done: Promise<void> = wait
      .catch((error: unknown) => log.warn("env.git_guard_failed", { error: String(error) }))
      .finally(() => {
        if (ending === done) ending = undefined;
      });
    ending = done;
  };
  const stopChannel = (channel: string, how: "stop" | "kill" | "now" = "stop") => {
    const run = running.get(channel);
    if (!run) return;
    running.delete(channel);
    link.closeStream(run.stream);
    finish(run, how);
    context.changed();
  };
  /** Ends a sandbox that has nothing to do. One with work goes on, and its guard keeps watching. */
  const endIdleSandbox = (idleMs = 0) => {
    const run = running.get("env");
    const since = run?.sniffer.idleSince;
    if (run?.child.pid === undefined || since === undefined || performance.now() - since < idleMs) return;
    if (onlyDaemonLeft(run.child.pid)) stopChannel("env", "kill");
  };
  const guardState = join(paths.state, "git-guard.json");
  const onQuarantine = (moved: Quarantined) => {
    quarantined.push(moved);
    if (quarantined.length > 10) quarantined.shift();
    log.warn("env.git_quarantined", { path: moved.from });
    context.changed();
  };
  // A guard that stopped without its last scan (a crash): finish it before anything else runs.
  GitGuard.recover(guardState, onQuarantine);

  const lender: Lender = {
    channels: ["env", "env-outside"],
    apply(next, nextLending, nextHeadless) {
      const key = JSON.stringify([next.folders, next.sandboxNetwork, next.extraReadable, next.buildCaches]);
      const foldersBefore = settings?.folders.length ?? 0;
      settings = next;
      lending = nextLending;
      headless = nextHeadless;
      if (key !== sandboxKey || (foldersBefore === 0 && next.folders.length > 0)) {
        if (next.folders.length > 0) {
          bubblewrap = (deps.probe ?? probeBubblewrap)();
          binary = (deps.binary ?? piEnvBinary)();
        }
        // The sandbox's rules changed: the next call starts a daemon under the new ones.
        if (sandboxKey) stopChannel("env");
        sandboxKey = key;
      }
      if (!lending || lendable().length === 0 || problem()) {
        stopChannel("env");
        stopChannel("env-outside");
      }
    },
    offers(): Partial<DeviceOffers> {
      const folders = lendable();
      if (!lending || folders.length === 0 || problem() || typeof binary === "string") return { workspace: null };
      return {
        workspace: {
          folders: folders.map((f) => ({ key: f.key, name: f.name.slice(0, 120), path: f.path, readOnly: f.readOnly })),
          os: "linux",
          shell,
          home,
          sandboxNetwork: settings?.sandboxNetwork ?? false,
          envVersion: binary.version,
          headless,
        },
      };
    },
    async call(channel, method, params) {
      const p = (params ?? {}) as { stream?: unknown; token?: unknown };
      if (method !== "open") throw new LinkCallError("unavailable", "Rei Link does not know that workspace request.");
      if (!validStream(p.stream) || !validToken(p.token))
        throw new LinkCallError("failed", "The request named no valid stream or token.");
      for (;;) {
        if (running.has(channel)) stopChannel(channel);
        if (channel === "env-outside") endIdleSandbox();
        if (!ending) break;
        await ending;
      }
      const folders = lendable();
      if (!lending || !settings || folders.length === 0 || problem() || typeof binary === "string")
        throw new LinkCallError("unavailable", problem() ?? "This machine does not lend folders now.");
      const stream = p.stream;
      const token = p.token;
      ensurePrivateDir(paths.sandboxCache);
      ensurePrivateDir(tempDir);
      const env: Record<string, string> = {
        HOME: home,
        USER: userInfo().username,
        LOGNAME: userInfo().username,
        PATH: await pathPromise,
        SHELL: shell,
        LANG: process.env.LANG ?? "C.UTF-8",
        TERM: "dumb",
        TMPDIR: tempDir,
      };
      let executable = binary.path;
      let args = ["serve", "--token", token];
      let guard: GitGuard | undefined;
      if (channel === "env") {
        Object.assign(env, cacheEnvironment(paths.sandboxCache));
        // Git entries now, found by a full scan of each folder; a folder too large to scan is lent read only.
        const git = new Map(folders.map((f) => [f.path, findGitPaths(resolveReal(f.path, home), home)] as const));
        demoted = new Map(
          folders
            .filter((f) => !f.readOnly && !git.get(f.path)?.complete)
            .map(
              (f) =>
                [f.name, "too large or not readable enough to check for git repositories, so lent read only"] as const,
            ),
        );
        const sandboxed = folders.map((f) => (demoted.has(f.name) ? { ...f, readOnly: true } : f));
        const writable = sandboxed.filter((f) => !f.readOnly).map((f) => resolveReal(f.path, home));
        guardProblem = undefined;
        guard = new GitGuard({
          folders: writable,
          known: [...git.values()].flatMap((g) => g.readOnly),
          onQuarantine,
          stateFile: guardState,
          onFailure: (folder, error) => {
            guardProblem = `Stopped the sandbox: Rei Link could not keep watching ${folder} for new git repositories (${error.message}).`;
            log.warn("env.git_guard_failed", { error: error.message });
            stopChannel("env");
          },
        });
        try {
          guard.start();
        } catch (error) {
          guard.stop();
          throw new LinkCallError(
            "failed",
            `Rei Link cannot watch the writable folders for new git repositories (${(error as Error).message}). On a large tree, raise fs.inotify.max_user_watches, or lend the folder read only.`,
          );
        }
        executable = "bwrap";
        args = [
          ...bwrapArgs({
            folders: sandboxed,
            extraReadable: settings.extraReadable,
            buildCaches: settings.buildCaches,
            network: settings.sandboxNetwork,
            home,
            cacheRoot: paths.sandboxCache,
            tempDir,
            piEnv: binary.path,
            shell,
            git: (folder) =>
              git.get(sandboxed.find((f) => resolveReal(f.path, home) === folder)?.path ?? "") ?? {
                readOnly: [],
                complete: true,
              },
          }),
          binary.path,
          ...args,
        ];
      }
      const sniffer = new PiEnvFrameSniffer(token);
      const childLog = new RotatingLog(join(paths.state, `${channel}.log`));
      childLog.note(`started ${channel}`);
      let paused = false;
      const child = startChild(
        { executable, args, env, cwd: home },
        {
          log: childLog,
          onStdout: (data) => {
            const before = sniffer.activeCount;
            sniffer.feedStdout(data);
            link.send(stream, data, () => {
              if (paused && link.bufferedAmount < LOW_BUFFERED_BYTES) {
                paused = false;
                running.get(channel)?.child.resumeStdout();
              }
            });
            if (!paused && link.bufferedAmount > MAX_BUFFERED_BYTES) {
              paused = true;
              running.get(channel)?.child.pauseStdout();
            }
            if (sniffer.activeCount !== before) context.changed();
          },
          onExit: () => {
            const run = running.get(channel);
            if (run?.stream !== stream) return;
            running.delete(channel);
            link.closeStream(stream);
            finish(run, "stop");
            context.changed();
          },
        },
      );
      const idleMs = deps.idleMs ?? SANDBOX_IDLE_MS;
      const idleTimer = guard ? setInterval(() => endIdleSandbox(idleMs), Math.min(idleMs, 5000)) : undefined;
      idleTimer?.unref();
      running.set(channel, { stream, child, sniffer, guard, idleTimer });
      /** Commands outside wait here, in order, while a sandbox ends. */
      let held: Promise<void> | undefined;
      link.openStream(stream, {
        onData: (data) => {
          const before = sniffer.activeCount;
          sniffer.feedStdin(data);
          if (sniffer.activeCount !== before) {
            if (channel === "env-outside" && sniffer.activeCount > before) {
              endIdleSandbox();
              held ??= ending;
            }
            const latest = sniffer.latest();
            if (latest && sniffer.activeCount > before)
              log.info("env.command", { channel, folder: folderName(latest.cwd, folders, home) });
            context.changed();
          }
          if (!held) return child.write(data);
          const next: Promise<void> = held.then(() => {
            child.write(data);
            if (held === next) held = undefined;
          });
          held = next;
        },
        onClose: () => {
          const run = running.get(channel);
          if (run?.stream !== stream) return;
          running.delete(channel);
          finish(run, "stop");
          context.changed();
        },
      });
      log.info("env.started", { channel });
      context.changed();
      return {};
    },
    status() {
      const folders = settings?.folders ?? [];
      const activity = [...running.entries()].flatMap(([channel, run]) => {
        const latest = run.sniffer.latest();
        return latest
          ? [
              {
                channel,
                folder: folderName(latest.cwd, folders, home),
                command: latest.command,
                outsideSandbox: channel === "env-outside",
              },
            ]
          : [];
      });
      const missing = folders.filter((f) => !lendable().includes(f)).map((f) => f.name);
      return {
        ...(problem() ? { problem: problem() } : {}),
        activity,
        ...(missing.length ? { missing } : {}),
        ...(demoted.size ? { readOnlyNow: Object.fromEntries(demoted) } : {}),
        ...(quarantined.length ? { quarantined: [...quarantined] } : {}),
        ...(guardProblem ? { guardProblem } : {}),
      };
    },
    stop() {
      // A call that waits for a sandbox to end starts nothing after this.
      lending = false;
      for (const channel of [...running.keys()]) stopChannel(channel, "now");
    },
  };
  return lender;
}

function folderName(cwd: string, folders: readonly FolderConfig[], home: string): string {
  const real = resolveReal(cwd, home);
  const match = folders.find((f) => {
    const root = resolveReal(f.path, home);
    return real === root || real.startsWith(`${root}/`);
  });
  return match?.name ?? (real.split("/").pop() || real);
}
