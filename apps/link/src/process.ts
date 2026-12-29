// Child programs Rei Link starts (pi-env daemons, MCP servers): each in its own process group, so stopping it stops
// everything it started; stdin and stdout relayed, stderr to a rotating log.
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname } from "node:path";

/** A log kept to `files` files of `bytes` each: name.log, name.log.1, name.log.2. */
export class RotatingLog {
  readonly path: string;
  readonly #bytes: number;
  readonly #files: number;
  constructor(path: string, bytes = 1024 * 1024, files = 3) {
    this.path = path;
    this.#bytes = bytes;
    this.#files = files;
  }

  write(text: string | Uint8Array): void {
    try {
      mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
      if (existsSync(this.path) && statSync(this.path).size >= this.#bytes) {
        for (let i = this.#files - 1; i >= 1; i--) {
          const from = i === 1 ? this.path : `${this.path}.${i - 1}`;
          if (existsSync(from)) renameSync(from, `${this.path}.${i}`);
        }
      }
      appendFileSync(this.path, text, { mode: 0o600 });
    } catch {
      // A log that cannot be written must not stop the program.
    }
  }

  note(line: string): void {
    this.write(`--- ${new Date().toISOString()} ${line}\n`);
  }
}

export interface Launch {
  executable: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
}

export interface Child {
  readonly pid: number | undefined;
  write(data: Uint8Array): void;
  pauseStdout(): void;
  resumeStdout(): void;
  /** Ends stdin, then kills the group: TERM, and KILL after a grace period. */
  stop(graceMs?: number): void;
  /** Kills the group at once. */
  kill(): void;
  /** The last line it wrote to stderr. */
  readonly lastLine: string | undefined;
}

export function startChild(
  launch: Launch,
  options: { log: RotatingLog; onStdout: (data: Uint8Array) => void; onExit: (code: number | null) => void },
): Child {
  const child: ChildProcess = spawn(launch.executable, launch.args, {
    cwd: launch.cwd,
    env: launch.env,
    stdio: ["pipe", "pipe", "pipe"],
    detached: true,
  });
  let lastLine: string | undefined;
  let exited = false;
  child.stdout?.on("data", (data: Buffer) => options.onStdout(data));
  child.stderr?.on("data", (data: Buffer) => {
    options.log.write(data);
    const lines = data
      .toString("utf8")
      .split("\n")
      .filter((l) => l.trim());
    if (lines.length) lastLine = lines[lines.length - 1]?.slice(0, 300);
  });
  child.stdin?.on("error", () => {});
  child.on("error", (error) => {
    options.log.note(`could not start: ${error.message}`);
    lastLine = error.message;
    if (!exited) {
      exited = true;
      options.onExit(null);
    }
  });
  child.on("exit", (code) => {
    options.log.note(`exited with ${code ?? "a signal"}`);
    if (!exited) {
      exited = true;
      options.onExit(code);
    }
  });
  const signal = (sig: NodeJS.Signals) => {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, sig);
    } catch {
      // Already gone.
    }
  };
  return {
    pid: child.pid,
    get lastLine() {
      return lastLine;
    },
    write: (data) => {
      if (!exited) child.stdin?.write(data);
    },
    pauseStdout: () => {
      child.stdout?.pause();
    },
    resumeStdout: () => {
      child.stdout?.resume();
    },
    stop: (graceMs = 2000) => {
      child.stdin?.end();
      signal("SIGTERM");
      const timer = setTimeout(() => signal("SIGKILL"), graceMs);
      timer.unref();
    },
    kill: () => signal("SIGKILL"),
  };
}

/** The login shell's PATH, read once: what the owner's own terminal would find. */
export function loginPath(
  shell: string,
  fallback = process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
): Promise<string> {
  return new Promise((resolve) => {
    execFile(
      shell,
      ["-lc", 'printf %s "$PATH"'],
      { timeout: 5000, env: { HOME: process.env.HOME ?? "" } },
      (error, stdout) => {
        const path = String(stdout ?? "").trim();
        resolve(!error && path.includes("/") ? path : fallback);
      },
    );
  });
}
