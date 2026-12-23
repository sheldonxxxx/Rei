import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  commandProcesses,
  type GuardedProcess,
  guardOnce,
  judge,
  parseStatus,
  readProcesses,
  type Verdict,
} from "../src/guard.ts";

const AGENT = 1000;
const LIMITS = { command: 512, sandbox: 960 };

function proc(pid: number, parent: number, x: Partial<GuardedProcess> = {}): GuardedProcess {
  return { pid, parent, uid: AGENT, name: "bash", group: pid, session: pid, tasks: 1, state: "S", ...x };
}
/** The sandbox at rest: docker-init, the guard, the shim, and sshd with the control plane's connection and pi-env's daemon. */
const REST: GuardedProcess[] = [
  proc(1, 0, { uid: 0, name: "docker-init" }),
  proc(9, 1, { uid: 0, name: "node", tasks: 7 }),
  proc(16, 0, { uid: 10053, name: "node", tasks: 7 }),
  proc(35, 0, { name: "sshd" }),
  proc(40, 35, { name: "sshd-session" }),
  proc(42, 40, { name: "sshd-session", group: 40, session: 40 }),
  proc(43, 42, { name: "pi-env", tasks: 24 }),
];
const DAEMON = 43;
/** A command's shell, and `count` more processes in its session that the namespace's first process has taken over. */
const command = (pid: number, count: number, x: Partial<GuardedProcess> = {}): GuardedProcess[] => [
  proc(pid, DAEMON),
  ...Array.from({ length: count }, (_, i) => proc(pid + 1 + i, 1, { group: pid, session: pid, ...x })),
];

/** A process table the guard can signal. `fork` runs before each look, as a command that is still starting processes. */
class Table {
  processes: GuardedProcess[];
  readonly signals: [number, string][] = [];
  looks = 0;
  readonly #fork: ((table: Table) => void) | undefined;
  constructor(processes: GuardedProcess[], fork?: (table: Table) => void) {
    this.processes = processes.map((p) => ({ ...p }));
    this.#fork = fork;
  }
  read = () => {
    this.looks++;
    this.#fork?.(this);
    return this.processes.map((p) => ({ ...p }));
  };
  kill = (id: number, signal: "SIGSTOP" | "SIGKILL") => {
    this.signals.push([id, signal]);
    const hit = (p: GuardedProcess) => (id < 0 ? p.group === -id : p.pid === id);
    if (!this.processes.some(hit)) throw new Error("ESRCH");
    if (signal === "SIGKILL") this.processes = this.processes.filter((p) => !hit(p));
    else for (const p of this.processes.filter(hit)) p.state = "T";
  };
  guard = async (): Promise<{ verdict: Verdict | undefined; told: Verdict[] }> => {
    const told: Verdict[] = [];
    const verdict = await guardOnce({
      agentUid: AGENT,
      limits: LIMITS,
      read: this.read,
      kill: this.kill,
      pause: async () => undefined,
      onEnded: (v) => told.push(v),
    });
    return { verdict, told };
  };
  get pids(): number[] {
    return this.processes.map((p) => p.pid);
  }
}
const REST_PIDS = REST.map((p) => p.pid);

describe("the process table", () => {
  const STATUS =
    "Name:\tpython3\nState:\tS (sleeping)\nPid:\t70\nPPid:\t43\nUid:\t1000\t1000\t1000\t1000\nThreads:\t12\nNSpgid:\t69\nNSsid:\t68\n";

  it("reads the fields it needs, in this namespace's numbers", () => {
    expect(parseStatus(STATUS)).toEqual({
      pid: 70,
      parent: 43,
      uid: 1000,
      name: "python3",
      group: 69,
      session: 68,
      tasks: 12,
      state: "S",
    });
  });

  it("counts an ended process nobody has collected as one, and refuses half a status", () => {
    expect(parseStatus(STATUS.replace("Threads:\t12\n", "").replace("S (sleeping)", "Z (zombie)"))).toMatchObject({
      tasks: 1,
      state: "Z",
    });
    expect(parseStatus("Name:\tpython3\n")).toBeUndefined();
    expect(parseStatus("")).toBeUndefined();
  });

  it("lists every process and skips the ones that are gone", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "guard-proc-"));
    try {
      for (const name of ["70", "71", "self", "net"]) mkdirSync(path.join(root, name));
      writeFileSync(path.join(root, "70", "status"), STATUS);
      expect(readProcesses(root).map((p) => p.pid)).toEqual([70]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("which processes are a command's", () => {
  it("not the connection's own, whatever the command calls itself", () => {
    const all = [
      ...REST,
      proc(60, DAEMON),
      proc(61, 60, { name: "sshd", session: 60 }),
      proc(62, 61, { session: 60 }),
      proc(63, 1, { name: "sshd-session" }),
      proc(70, 0, { name: "bash" }), // the container's health check
      proc(71, 9999), // its parent ended while the list was read
    ];
    expect(commandProcesses(all, AGENT).map((p) => p.pid)).toEqual([60, 61, 62, 63, 71]);
    expect(commandProcesses(REST, AGENT)).toEqual([]);
  });
});

describe("the verdict", () => {
  const verdict = (all: GuardedProcess[]) => judge(all, commandProcesses(all, AGENT), AGENT, LIMITS);

  it("leaves commands within the limits alone", () => {
    expect(verdict(REST)).toBeUndefined();
    expect(verdict([...REST, ...command(1000, 511), ...command(3000, 200)])).toBeUndefined();
  });

  it("names a command over its limit, and counts threads", () => {
    expect(verdict([...REST, ...command(1000, 512), ...command(3000, 5)])).toEqual({
      reason: "command_limit",
      sessions: [1000],
      tasks: 513,
    });
    expect(verdict([...REST, proc(1000, DAEMON, { tasks: 600 })])).toMatchObject({ sessions: [1000], tasks: 600 });
  });

  it("in a nearly full sandbox names the largest command, or all of them when none stands out", () => {
    expect(verdict([...REST, ...command(1000, 400), ...command(3000, 300), ...command(5000, 260)])).toEqual({
      reason: "sandbox_full",
      sessions: [1000],
      tasks: 401,
    });
    const detached = Array.from({ length: 940 }, (_, i) => proc(1000 + i, 1));
    expect(verdict([...REST, ...detached])).toEqual({ reason: "sandbox_full", sessions: "all", tasks: 940 });
  });
});

describe("ending a command", () => {
  it("ends the runaway command whole, and nobody else's", async () => {
    const other = command(3000, 3);
    const table = new Table([...REST, ...command(1000, 600), ...other]);
    const { verdict, told } = await table.guard();
    expect(verdict).toMatchObject({ reason: "command_limit", sessions: [1000] });
    expect(told).toEqual([verdict]);
    expect(table.pids).toEqual([...REST_PIDS, ...other.map((p) => p.pid)]);
    // The whole group in one signal each.
    expect(table.signals).toEqual([
      [-1000, "SIGSTOP"],
      [-1000, "SIGKILL"],
    ]);
    expect((await table.guard()).verdict).toBeUndefined();
  });

  it("keeps stopping until no new process turns up, then kills", async () => {
    let next = 5000;
    const table = new Table([...REST, ...command(1000, 600)], (t) => {
      // Each look finds one more process, in a group of its own, for as long as one of them still runs.
      if (t.looks > 1 && next < 5005) t.processes.push(proc(next++, 1, { session: 1000 }));
    });
    await table.guard();
    expect(table.pids).toEqual(REST_PIDS);
    const names = table.signals.map(([, name]) => name);
    expect(names.lastIndexOf("SIGSTOP")).toBeLessThan(names.indexOf("SIGKILL"));
  });

  it("ends every command when the processes are all detached, but never the connection", async () => {
    const table = new Table([...REST, ...Array.from({ length: 940 }, (_, i) => proc(1000 + i, 1))]);
    await table.guard();
    expect(table.pids).toEqual(REST_PIDS);
  });

  it("signals processes one by one in a group they share with the connection", async () => {
    const table = new Table([
      ...REST,
      ...Array.from({ length: 600 }, (_, i) => proc(1000 + i, DAEMON, { group: DAEMON, session: DAEMON })),
    ]);
    await table.guard();
    expect(table.pids).toEqual(REST_PIDS);
    expect(table.signals.every(([id]) => id > 0)).toBe(true);
  });

  it("does nothing when all is well", async () => {
    const table = new Table([...REST, ...command(1000, 20)]);
    expect((await table.guard()).verdict).toBeUndefined();
    expect(table.signals).toEqual([]);
  });
});
