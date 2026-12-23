// The sandbox's process guard (ADR 0040). Every chat's commands share exec's process limit, so one runaway command (a fork
// bomb, a build that starts too much) used to leave no room for anybody else's, and nothing but a restart cleared it. The
// guard watches the process namespace from outside exec's limit and ends the command that takes too much, whole:
//  - a command with more processes and threads than one command may have, or
//  - when the sandbox as a whole is nearly full, the command that has most of it; and if none stands out (a command that
//    detaches every process it starts leaves nothing to tell them apart by), every command.
// Commands within the limits are left alone, also the ones a finished command left running, such as a development server.
import { readdirSync, readFileSync } from "node:fs";

/** One process, from /proc/<pid>/status. Threads count, because the kernel's limit counts them. */
export interface GuardedProcess {
  pid: number;
  parent: number;
  uid: number;
  name: string;
  /** Process group and session, as this process namespace numbers them. */
  group: number;
  session: number;
  tasks: number;
  state: string;
}

/** The fields the guard uses, or undefined when the text is not a whole status (the process ended meanwhile). */
export function parseStatus(text: string): GuardedProcess | undefined {
  const fields = new Map<string, string>();
  for (const line of text.split("\n")) {
    const at = line.indexOf(":");
    if (at > 0) fields.set(line.slice(0, at), line.slice(at + 1).trim());
  }
  const number = (name: string) => Number.parseInt(fields.get(name) ?? "", 10);
  const found: GuardedProcess = {
    pid: number("Pid"),
    parent: number("PPid"),
    uid: number("Uid"),
    name: fields.get("Name") ?? "",
    group: number("NSpgid"),
    session: number("NSsid"),
    // A process that has ended but was not collected yet has no Threads line, and still takes one place.
    tasks: number("Threads") || 1,
    state: fields.get("State")?.[0] ?? "",
  };
  return [found.pid, found.parent, found.uid, found.group, found.session].every(Number.isInteger) ? found : undefined;
}

/** Every process in the namespace. It starts none itself, so it works when no more can be started. */
export function readProcesses(procRoot = "/proc"): GuardedProcess[] {
  return readdirSync(procRoot)
    .filter((name) => /^\d+$/.test(name))
    .flatMap((pid) => {
      try {
        return parseStatus(readFileSync(`${procRoot}/${pid}/status`, "utf8")) ?? [];
      } catch {
        return []; // gone
      }
    });
}

/**
 * The agent's commands among `all`: its uid's processes, without the ones that carry the control plane's connection. Those
 * are a container's first process (its parent is outside the namespace, so 0), sshd's own children, and what sshd started
 * for the control plane (pi-env's daemon, which starts each command in a session of its own). A process a command leaves
 * behind is handed to the namespace's first process, which is not sshd, so it stays a command's.
 */
export function commandProcesses(all: readonly GuardedProcess[], agentUid: number): GuardedProcess[] {
  const byPid = new Map(all.map((p) => [p.pid, p]));
  const carries = (p: GuardedProcess): boolean => {
    if (p.parent === 0) return true;
    const parent = byPid.get(p.parent);
    return parent !== undefined && parent.uid === agentUid && parent.name.startsWith("sshd") && carries(parent);
  };
  return all.filter((p) => p.uid === agentUid && !carries(p));
}

export interface GuardLimits {
  /** Processes and threads one command may have. */
  command: number;
  /** The agent's processes and threads at which the sandbox counts as nearly full. */
  sandbox: number;
}

export type Verdict = { reason: "command_limit" | "sandbox_full"; sessions: "all" | number[]; tasks: number };

const tasksOf = (list: readonly GuardedProcess[]): number => list.reduce((sum, p) => sum + p.tasks, 0);

/** Which commands to end now, if any. A command is a session: pi-env starts each one in its own. */
export function judge(
  all: readonly GuardedProcess[],
  commands: readonly GuardedProcess[],
  agentUid: number,
  limits: GuardLimits,
): Verdict | undefined {
  const sessions = new Map<number, number>();
  for (const p of commands) sessions.set(p.session, (sessions.get(p.session) ?? 0) + p.tasks);
  const sorted = [...sessions].sort((a, b) => b[1] - a[1]);
  const over = sorted.filter(([, tasks]) => tasks > limits.command);
  if (over.length > 0)
    return {
      reason: "command_limit",
      sessions: over.map(([session]) => session),
      tasks: over.reduce((sum, [, tasks]) => sum + tasks, 0),
    };
  const largest = sorted[0];
  if (!largest || tasksOf(all.filter((p) => p.uid === agentUid)) < limits.sandbox) return undefined;
  return largest[1] >= limits.sandbox / 4
    ? { reason: "sandbox_full", sessions: [largest[0]], tasks: largest[1] }
    : { reason: "sandbox_full", sessions: "all", tasks: tasksOf(commands) };
}

export interface GuardOptions {
  agentUid: number;
  limits: GuardLimits;
  read?: () => GuardedProcess[];
  /** process.kill: a negative pid is a whole process group. */
  kill?: (pid: number, signal: "SIGSTOP" | "SIGKILL") => void;
  pause?: (ms: number) => Promise<void>;
  onEnded?: (verdict: Verdict) => void;
}

/** How often a pass over the processes is repeated while new ones still turn up. */
const STOP_PASSES = 50;

/** Looks once, and ends what `judge` names. Resolves with the verdict it acted on. */
export async function guardOnce(options: GuardOptions): Promise<Verdict | undefined> {
  const { agentUid, limits } = options;
  const read = options.read ?? readProcesses;
  const kill = options.kill ?? ((pid, signal) => void process.kill(pid, signal));
  const pause = options.pause ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const all = read();
  const verdict = judge(all, commandProcesses(all, agentUid), agentUid, limits);
  if (!verdict) return undefined;

  const members = (seen: readonly GuardedProcess[]) =>
    commandProcesses(seen, agentUid).filter(
      (p) => p.state !== "Z" && (verdict.sessions === "all" || verdict.sessions.includes(p.session)),
    );
  const signal = (seen: readonly GuardedProcess[], targets: readonly GuardedProcess[], name: "SIGSTOP" | "SIGKILL") => {
    const chosen = new Set(targets.map((p) => p.pid));
    // A whole group at once where every member is meant, since no process can slip out of that by forking.
    const mixed = new Set(seen.filter((p) => !chosen.has(p.pid) && p.state !== "Z").map((p) => p.group));
    for (const id of new Set(targets.map((p) => (mixed.has(p.group) ? p.pid : -p.group)))) {
      try {
        kill(id, name);
      } catch {
        // gone
      }
    }
  };
  // Stop first, kill after: a stopped process cannot start another, and it keeps its place, so the ones still running find
  // none free. Killing at once would make room for them to go on.
  for (let pass = 0; pass < STOP_PASSES; pass++) {
    const seen = read();
    const running = members(seen).filter((p) => p.state !== "T");
    if (running.length === 0) break;
    signal(seen, running, "SIGSTOP");
    await pause(5);
  }
  const seen = read();
  signal(seen, members(seen), "SIGKILL");
  options.onEnded?.(verdict);
  return verdict;
}
