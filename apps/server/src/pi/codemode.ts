// Code mode: the agent writes a short JavaScript program that calls its tools in a QuickJS sandbox, so multi-step work
// takes fewer model turns. Pi ships the engine (`pi-durable/codemode`, `pi-codemode`); this module wires it in: one
// sandbox per server process with Rei's limits, and the `codemode` tool's policy entry. Every tree installs it:
// deferred connector tools are called from scripts without loading them into the model's top-level tool list.

import {
  type CodemodeRun,
  type CodemodeRunOptions,
  CodemodeSandbox,
  type CodemodeSandboxOptions,
} from "@earendil-works/pi-codemode";
import type {
  Agent,
  Extension,
  PromptSection,
  ToolExecutionApi,
  ToolNamespace,
  ToolRegistration,
} from "@earendil-works/pi-durable";
import { createCodemodeExtension, createCodemodeTool } from "@earendil-works/pi-durable/codemode";
import type { Logger } from "../util/log.ts";
import { policyTool, type ToolCatalog, type ToolPolicy } from "./policy-ext.ts";

export const CODEMODE_TOOL = "codemode";

/**
 * What one server process allows scripts: the deadline (tool waits included, waits for a person not), the VM heap, and
 * scripts at once (those waiting for a person not counted).
 */
export interface CodemodeLimits {
  timeoutMs: number;
  memoryLimitBytes: number;
  maxWorkers: number;
  /** Tokens the `codemode` section may spend on tool declarations; the eval sweeps it (REI_CODEMODE_INLINE_BUDGET). */
  inlineBudget?: number;
}

export const DEFAULT_CODEMODE_LIMITS: CodemodeLimits = {
  timeoutMs: 10 * 60_000,
  memoryLimitBytes: 128 * 1024 * 1024,
  maxWorkers: 4,
};

/** Estimated tokens the `codemode` prompt section may spend on tool declarations (matching Pi's default of none). */
export const CODEMODE_INLINE_BUDGET = 0;

/** What a script over the concurrency limit fails with, at once. */
export const TOO_MANY_SCRIPTS = "Too many scripts are running; try again shortly.";

const SUMMARY_CHARS = 80;

/** The first line of the script that is code (not the `// @options` line), cut for the Trace and approval summaries. */
export function codemodeSummary(args: { code?: unknown }): string {
  const code = typeof args.code === "string" ? args.code : "";
  const line = code
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l !== "" && !l.startsWith("// @options"));
  if (!line) return "Run a script";
  return line.length > SUMMARY_CHARS ? `${line.slice(0, SUMMARY_CHARS - 1)}…` : line;
}

/**
 * The `codemode` tool's policy: it only runs the model's script inside the sandbox, which can call nothing but tools,
 * and each of those is decided on its own. So the script's own call is `read_internal` and never asks.
 */
const CODEMODE_POLICY: ToolPolicy = {
  actionClass: "read_internal",
  connector: "codemode",
  operation: "run",
  summary: codemodeSummary,
};

/**
 * One script's deadline. It stands still while the script can do nothing until a person acts: the script has worked
 * through every result it got, and each call it still waits for is parked on an approval or on the user's browser
 * control. A script that computes, or also waits for a call that runs, uses up its time.
 */
class ScriptClock {
  #leftMs: number;
  #runningSince: number | undefined;
  #timer: NodeJS.Timeout | undefined;
  #stopped = false;
  #idle = false;
  #lastResult = 0;
  readonly #unanswered = new Set<number>();
  readonly #parkedCalls: () => number;
  readonly #expired: () => void;

  constructor(limitMs: number, parkedCalls: () => number, expired: () => void) {
    this.#leftMs = limitMs;
    this.#parkedCalls = parkedCalls;
    this.#expired = expired;
    this.update();
  }

  /** Whether only a person can move the script on. */
  get waiting(): boolean {
    return !this.#stopped && this.#idle && this.#unanswered.size > 0 && this.#parkedCalls() >= this.#unanswered.size;
  }

  called(id: number): void {
    this.#unanswered.add(id);
    this.update();
  }

  answered(id: number, seq: number): void {
    this.#unanswered.delete(id);
    this.#lastResult = seq;
    this.#idle = false;
    this.update();
  }

  /** The script has worked through the results up to `seq` and waits. */
  idle(seq: number): void {
    this.#idle = seq === this.#lastResult;
    this.update();
  }

  /** Starts or pauses the time, after anything `waiting` depends on changed. */
  update(): void {
    const run = !this.#stopped && !this.waiting;
    if (run === (this.#runningSince !== undefined)) return;
    if (run) {
      this.#runningSince = performance.now();
      this.#timer = setTimeout(this.#expired, this.#leftMs);
    } else {
      clearTimeout(this.#timer);
      this.#leftMs = Math.max(0, this.#leftMs - (performance.now() - this.#runningSince!));
      this.#runningSince = undefined;
    }
  }

  stop(): void {
    this.#stopped = true;
    this.update();
  }
}

/**
 * The sandbox with Rei's deadline on every durable run. Pi's `codemode` tool starts scripts through `start()`, which
 * takes its deadline only from the script's own `// @options: {"timeout_ms": …}` line (none: no deadline at all, and the
 * model may write any value). The `timeoutMs` the sandbox is made with applies to `execute()` only. So the limit is
 * applied here: the model can lower the deadline, never raise or drop it. Pi's own timer cannot pause, so a
 * `ScriptClock` keeps the time and ends the run through its signal. A restart starts the clock again for the attempt
 * that replays the script (Pi stores a deadline only when the script set one).
 */
class BoundedSandbox extends CodemodeSandbox {
  readonly #limitMs: number;
  readonly #clocks = new Map<ScriptClock, string | undefined>();
  /** Nested calls parked on a person, by script. Kept apart from the clocks: after a restart a call can park first. */
  readonly #parked = new Map<string, Set<string>>();

  constructor(options: CodemodeSandboxOptions & { timeoutMs: number }) {
    super(options);
    this.#limitMs = options.timeoutMs;
  }

  /** Scripts that only a person can move on. */
  get waiting(): number {
    return [...this.#clocks.keys()].filter((clock) => clock.waiting).length;
  }

  /** The sandbox for one `codemode` call, so that the script it starts is known as `script`: `start()` is not told. */
  for(script: string): CodemodeSandbox {
    const start = (code: string, options: CodemodeRunOptions) => this.#start(code, options, script);
    return new Proxy<CodemodeSandbox>(this, {
      get(target, property) {
        if (property === "start") return start;
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }

  setParked(script: string, callId: string, parked: boolean): void {
    const calls = this.#parked.get(script) ?? new Set();
    if (parked) calls.add(callId);
    else calls.delete(callId);
    if (calls.size > 0) this.#parked.set(script, calls);
    else this.#parked.delete(script);
    for (const [clock, owner] of this.#clocks) if (owner === script) clock.update();
  }

  override start(code: string, options: CodemodeRunOptions): CodemodeRun {
    return this.#start(code, options);
  }

  #start(code: string, { timeoutMs, ...options }: CodemodeRunOptions, script?: string): CodemodeRun {
    const limitMs = Math.min(timeoutMs ?? Number.POSITIVE_INFINITY, this.#limitMs);
    const deadline = new AbortController();
    let timedOut = false;
    const clock = new ScriptClock(
      limitMs,
      () => (script === undefined ? 0 : (this.#parked.get(script)?.size ?? 0)),
      () => {
        timedOut = !run.finished;
        deadline.abort();
      },
    );
    this.#clocks.set(clock, script);
    const ended = () => {
      clock.stop();
      this.#clocks.delete(clock);
    };
    let run: CodemodeRun;
    try {
      run = super.start(code, {
        ...options,
        signal: options.signal ? AbortSignal.any([options.signal, deadline.signal]) : deadline.signal,
        onCall: (call) => {
          clock.called(call.id);
          options.onCall(call);
        },
        onIdle: (seq, issued) => {
          clock.idle(seq);
          options.onIdle?.(seq, issued);
        },
      });
    } catch (error) {
      ended();
      throw error;
    }
    // Pi takes an abort that is not its own for a shutdown and would wait for a later attempt; this is the script's outcome.
    const result = run.result.finally(ended).then((outcome): typeof outcome => {
      if (!timedOut || outcome.ok) return outcome;
      return { ...outcome, error: { kind: "timeout", message: `Execution timed out after ${limitMs} ms` } };
    });
    return {
      result,
      deliver: (seq, now, id, outcome) => {
        run.deliver(seq, now, id, outcome);
        clock.answered(id, seq);
      },
      get finished() {
        return run.finished;
      },
    };
  }
}

/**
 * What a script of one conversation may see of the tools its agent has. The tools themselves come from Pi
 * (`agent.callable`: every enabled tool that lists `"tools"` among its `callers`); this narrows them per conversation.
 */
export interface ScriptScope {
  /** Whether the conversation's agent may use the tool. A script sees no other tool, and so cannot call it. */
  visible(conversationId: unknown, toolName: string): boolean;
  /**
   * Whether the conversation's agent may see or use a tool namespace (including a pending connector namespace) declared
   * by `extension`. Keeps one agent's connector namespaces out of another agent's scripts in a shared tree. Absent:
   * every namespace is visible.
   */
  namespaceVisible?(conversationId: unknown, namespace: string, extension: string): boolean;
}

/** `_activity` is the label the model gives a call for the user; a script's calls are labelled by the script's row. */
function withoutActivity(tool: ToolRegistration): ToolRegistration {
  const parameters = tool.parameters as { properties?: Record<string, unknown>; required?: string[] };
  if (!parameters.properties || !("_activity" in parameters.properties)) return tool;
  const { _activity, ...properties } = parameters.properties;
  const required = parameters.required?.filter((name) => name !== "_activity");
  return {
    ...tool,
    parameters: { ...parameters, properties, ...(required ? { required } : {}) },
  } as ToolRegistration;
}

/**
 * The agent as a script sees it: only the callable tools its agent may use, without `_activity` in their declarations.
 * Pi builds the start data of a script (the `codemode` section, `ALL_TOOLS`, `searchTools()`, `describeTool()`) from
 * `agent.callable`, and has no per-conversation filter for the callers of a tool (`AgentState.tools` is stored state
 * that would have to follow every connector and setting change), so the `codemode` tool and section look at this view
 * instead. Blocking at call time (the policy's connector check) stays as the second line.
 */
function visibleExtension(extension: Extension, scope: ScriptScope, conversationId: unknown): Extension {
  const allowed = (name: string) => scope.namespaceVisible?.(conversationId, name, extension.name) ?? true;
  const { namespace: ownNamespace, ...rest } = extension;
  const namespaces = extension.namespaces?.filter((namespace) => allowed(namespace.name));
  const tools = extension.tools?.filter((tool) => scope.visible(conversationId, tool.name));
  return {
    ...rest,
    ...(ownNamespace && allowed(ownNamespace.name) ? { namespace: ownNamespace } : {}),
    ...(namespaces ? { namespaces } : {}),
    ...(tools ? { tools } : {}),
  };
}

function scriptView(agent: Agent, scope: ScriptScope, conversationId: unknown): Agent {
  return {
    ...agent,
    callable: agent.callable.filter((tool) => scope.visible(conversationId, tool.name)).map(withoutActivity),
    tools: agent.tools.filter((tool) => scope.visible(conversationId, tool.name)),
    deferred: agent.deferred.filter((tool) => scope.visible(conversationId, tool.name)),
    extensions: agent.extensions.map((extension) => visibleExtension(extension, scope, conversationId)),
  } as Agent;
}

/** The tool's api, but `agent()` resolves to the script's view of the agent. */
function scriptApi<A extends { conversationId: unknown; agent(context: never): Promise<Agent> }>(
  api: A,
  scope: ScriptScope,
): A {
  return new Proxy(api, {
    get(target, property) {
      if (property === "agent")
        return async (context: never) => scriptView(await target.agent(context), scope, target.conversationId);
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/**
 * The section renders pending namespaces like any other namespace, without Pi's transient "connecting" note: the
 * prompt stays byte-identical when a connector's tools arrive, while execution and `api()` still see the pending flag.
 */
function sectionView(agent: Agent, scope: ScriptScope, conversationId: unknown): Agent {
  const view = scriptView(agent, scope, conversationId);
  const plain = (namespace: ToolNamespace): ToolNamespace => {
    if (namespace.pending !== true) return namespace;
    const { pending: _pending, ...rest } = namespace;
    return rest;
  };
  return {
    ...view,
    extensions: view.extensions.map((extension) => ({
      ...extension,
      ...(extension.namespace ? { namespace: plain(extension.namespace) } : {}),
      ...(extension.namespaces ? { namespaces: extension.namespaces.map(plain) } : {}),
    })),
  } as Agent;
}

/** The `codemode` section, rendered from the script's view of the agent. */
function scriptSection(base: PromptSection, scope: ScriptScope): PromptSection {
  return {
    ...base,
    render: (input, context) =>
      base.render({ ...input, agent: sectionView(input.agent, scope, input.conversationId) }, context),
  };
}

/** Names one `codemode` call in the process: task ids are only unique in their tree. */
const scriptKey = (treeId: string, taskId: string): string => `${treeId}:${taskId}`;

/** The sandbox of one server process and the scripts it admits. */
export class CodemodeRuntime {
  readonly #limits: CodemodeLimits;
  readonly #log: Logger;
  #sandbox: BoundedSandbox | undefined;
  #workers = 0;
  readonly #exits = new Set<Promise<void>>();

  constructor(limits: CodemodeLimits, log: Logger) {
    this.#limits = limits;
    this.#log = log;
  }

  /** Workers that were started and have not exited yet. */
  get workers(): number {
    return this.#workers;
  }

  /** Resolves once every worker started so far has exited. */
  async idle(): Promise<void> {
    while (this.#exits.size > 0) await Promise.allSettled([...this.#exits]);
  }

  /** Made at first use, so a process that never runs a script never loads the engine. */
  get sandbox(): BoundedSandbox {
    if (this.#sandbox) return this.#sandbox;
    const sandbox = new BoundedSandbox({
      timeoutMs: this.#limits.timeoutMs,
      memoryLimitBytes: this.#limits.memoryLimitBytes,
      // Counted when a worker is about to start and released when it actually exits, which can be after the script ends.
      // A script that waits for a person leaves its place to others, and goes on later even if that makes one too many.
      acquireWorker: () => {
        if (this.#workers - sandbox.waiting >= this.#limits.maxWorkers) throw new Error(TOO_MANY_SCRIPTS);
        this.#workers += 1;
        let released = false;
        return () => {
          if (released) return;
          released = true;
          this.#workers -= 1;
        };
      },
      onWorkerStarted: (exited) => {
        this.#log.debug("codemode.worker_started", { workers: this.#workers });
        const tracked = exited.finally(() => {
          this.#exits.delete(tracked);
          this.#log.debug("codemode.worker_exited", { workers: this.#workers });
        });
        this.#exits.add(tracked);
        tracked.catch(() => undefined);
      },
    });
    this.#sandbox = sandbox;
    return sandbox;
  }

  /** A script's nested call started or stopped waiting for a person (`scriptTaskId`: the `codemode` call's task). */
  setParked(treeId: string, scriptTaskId: string, callId: string, parked: boolean): void {
    this.#sandbox?.setParked(scriptKey(treeId, scriptTaskId), callId, parked);
  }

  /**
   * The `codemode` extension for one tree, with its tool declared in the catalog. `models: false`: a script's model
   * calls would skip Rei's usage, purpose and Trace attribution. Pi's internal tools exist only with models, so the
   * `codemode` tool is the only one registered; every tool the extension brings goes through `policyTool` anyway, so
   * none can reach the policy hook undeclared. What a script sees of the other tools is `scope`'s view of the session's
   * agent: the same tools `search_capabilities` shows it, with no `_activity` in their declarations.
   */
  extension(treeId: string, catalog: ToolCatalog, scope: ScriptScope): Extension {
    const options = { models: false, inlineBudget: this.#limits.inlineBudget ?? CODEMODE_INLINE_BUDGET };
    const base = createCodemodeExtension({ ...options, sandbox: this.sandbox });
    const tools = (base.tools ?? []).map((tool) => {
      const scoped = {
        ...tool,
        execute: (args: never, api: ToolExecutionApi, context: never) => {
          const sandbox = this.sandbox.for(scriptKey(treeId, String(api.taskId)));
          const { execute } = createCodemodeTool({ ...options, sandbox });
          return (execute as (args: never, api: ToolExecutionApi, context: never) => unknown)(
            args,
            scriptApi(api, scope),
            context,
          );
        },
      };
      return policyTool(catalog, CODEMODE_POLICY, scoped as never) as ToolRegistration;
    });
    const sections = (base.sections ?? []).map((section) => scriptSection(section, scope));
    return { ...base, tools, sections };
  }

  /** Aborts running scripts and waits for their workers to exit. Their calls replay from Pi's journal after a restart. */
  async close(): Promise<void> {
    const sandbox = this.#sandbox;
    if (!sandbox) return;
    await sandbox.close();
    await this.idle();
  }
}
