// The sandbox tools: Pi Durable's read, write, edit and bash, running in the exec backend, each declared in the
// tool catalog like every other tool. bash adds the run's egress token (REI_EGRESS_TOKEN, read by the exec shim from the
// connecting process, ADR 0025) and the proxy variables carrying the same token, a timeout and an outer deadline, and
// tells the model about network access it was refused.

import type { Extension, ToolExecutionResult, ToolRegistration } from "@earendil-works/pi-durable";
import { defineExtension, section } from "@earendil-works/pi-durable";
import { type ExecutionEnv, err, FileError, ok } from "@earendil-works/pi-durable/env";
import {
  createBashTool,
  createEditTool,
  createReadTool,
  createWriteTool,
  type ImageProcessor,
} from "@earendil-works/pi-durable/tools";
import { bool, num, obj, opt, str } from "@earendil-works/pi-schema";
import type { SandboxNetworkMode } from "@rei/protocol";
import type { DeviceWorkspaces, StoredWorkspace, WorkspaceOffer } from "../devices/exec-backend.ts";
import { MODEL_AND_SCRIPTS } from "../pi/callers.ts";
import { policyTool, type ToolCatalog, type ToolPolicy } from "../pi/policy-ext.ts";
import { type AppStore, parseWorkspace, type RunRow, type SessionRow } from "../store/store.ts";
import type { ExecBackend } from "./backend.ts";
import { blockNote, type EgressService } from "./egress.ts";

export const SANDBOX_CONNECTOR = "sandbox";
export const DEFAULT_TIMEOUT_S = 120;
export const MAX_TIMEOUT_S = 600;
/** The outer deadline is the command's own timeout plus this, for the connection to answer at all. */
export const DEADLINE_MARGIN_S = 15;

export const DEADLINE_TEXT = "The sandbox did not answer in time; the command may or may not have run.";
export const LOST_TEXT =
  "The connection to the sandbox broke; the command may or may not have run. Check before running it again.";

type ToolText = { output: { type: "text"; text: string }[]; isError?: true };
const fail = (text: string): ToolText => ({ isError: true, output: [{ type: "text", text }] });

export interface ExecToolsDeps {
  treeId: string;
  store: AppStore;
  backend: Pick<ExecBackend, "cwd" | "ready" | "reset">;
  /** Unset in a tree bound to a device folder, which has no egress proxy (the device's sandbox decides the network). */
  egress?: EgressService | undefined;
  /** The tree works in a folder on a linked device (ADR 0033): its tools run there, never in Rei's sandbox. */
  device?: { devices: DeviceWorkspaces; stored: StoredWorkspace } | undefined;
  catalog: ToolCatalog;
  images: ImageProcessor;
  /** `host:port` of the egress proxy as the sandbox reaches it; unset: no token and no proxy variables, so no network. */
  proxy?: string | undefined;
  /** Test hook: the outer deadline margin. */
  deadlineMarginS?: number;
}

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const MAX_IMAGE_READ_BYTES = 20 * 1024 * 1024;

/** Pi reads images in one request before decoding them. Text reads remain chunked. */
function boundedReadEnv(env: ExecutionEnv): ExecutionEnv {
  const open: ExecutionEnv["openBinaryReader"] = async (path, options, context) => {
    const opened = await env.openBinaryReader(path, options, context);
    if (!opened.ok) return opened;
    const reader = opened.value;
    return ok({
      info: (ctx) => reader.info(ctx),
      close: (ctx) => reader.close(ctx),
      scanLines: (options, ctx) => reader.scanLines(options, ctx),
      read: (offset, length, ctx) =>
        length > MAX_IMAGE_READ_BYTES
          ? Promise.resolve(
              err(new FileError("invalid", "This image is too large to inspect. Use a copy under 20 MiB.", path)),
            )
          : reader.read(offset, length, ctx),
    });
  };
  return new Proxy(env, {
    get(target, key) {
      if (key === "openBinaryReader") return open;
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** The command's timeout in seconds: the default when none is given, at most the cap; anything invalid goes on to Pi to refuse. */
export function effectiveTimeout(timeout: number | undefined): number | undefined {
  if (timeout === undefined) return DEFAULT_TIMEOUT_S;
  return Number.isFinite(timeout) && timeout > 0 ? Math.min(timeout, MAX_TIMEOUT_S) : timeout;
}

const BASH_PARAMETERS = obj({
  command: str({ description: "Bash command to execute" }),
  timeout: opt(num({ description: `Timeout in seconds (default ${DEFAULT_TIMEOUT_S}, at most ${MAX_TIMEOUT_S})` })),
});
const DEVICE_BASH_PARAMETERS = obj({
  command: str({ description: "Bash command to execute" }),
  timeout: opt(num({ description: `Timeout in seconds (default ${DEFAULT_TIMEOUT_S}, at most ${MAX_TIMEOUT_S})` })),
  outside_sandbox: opt(
    bool({
      description:
        "Run as the user with full access and network, outside the device's sandbox, after the user approves. Only for a command the sandbox blocks (such as git push or a global install); say why.",
    }),
  ),
});

/** The device workspace a session works in, as the policy's facts; undefined for Rei's sandbox. */
const workspaceFacts = async (_args: unknown, session: SessionRow): Promise<StoredWorkspace | undefined> =>
  parseWorkspace(session.workspace);

/**
 * The policy of a file or command tool, shared by every tree (the catalog holds one per tool name): in Rei's sandbox
 * the declared class; in a device folder (ADR 0033 decision 15) reads stay read_internal, writes, edits and sandboxed
 * commands are write_device (asks in Strict only), and a command outside the device's sandbox is decided as decision 14.
 */
function execPolicy<A>(
  base: "read_internal" | "write_internal",
  operation: string,
  summary: (args: A, device: StoredWorkspace | undefined) => string,
): ToolPolicy {
  return {
    actionClass: base,
    connector: SANDBOX_CONNECTOR,
    operation,
    inspect: workspaceFacts,
    classFor: (_args, _taint, facts?: StoredWorkspace) => (facts && base === "write_internal" ? "write_device" : base),
    deviceWorkspace: (args, facts) => {
      const device = facts as StoredWorkspace | undefined;
      if (!device) return undefined;
      return operation === "bash" && args?.outside_sandbox === true
        ? { deviceId: device.deviceId, operation: "bash_outside", outside: true }
        : { deviceId: device.deviceId, operation };
    },
    summary: (args, facts) => summary(args as A, facts as StoredWorkspace | undefined),
  };
}

/** What the agent is told about its network, by its sandbox network mode (see SandboxNetworkMode). */
const NETWORK_NOTE: Record<SandboxNetworkMode, string> = {
  block: "Sandbox programs cannot access the network in Block mode.",
  whitelist:
    "Sandbox programs can reach only whitelisted sites, on ports 80 and 443. A local-network hostname requires both a name entry and an address entry.",
  any: "Sandbox programs can reach any site on ports 80 and 443, including your local network, without approval.",
};

export function sandboxNote(cwd: string, mode: SandboxNetworkMode = "block"): string {
  return [
    "You have a sandbox: a Linux machine with bash, python3, git, curl, jq, ripgrep, uv and npm, used through the read, write, edit and bash tools.",
    `Your working directory is ${cwd}. It is this agent's workspace: every chat and worker of this agent reads and writes the same files, so a file may have changed since you last looked. Read it again before you edit it, and don't overwrite or delete files you didn't create. The workspace is kept when a chat is deleted and removed only when the agent is deleted. Everything else in the sandbox is read-only, except small temporary areas (such as /tmp) that are cleared when the sandbox restarts, so keep anything you need in the workspace.`,
    "You may install Python packages with uv and Node.js packages with npm. Install them into the workspace (for example a uv virtual environment or a project's node_modules), because nothing can be installed system-wide.",
    `${NETWORK_NOTE[mode]} When a command is refused for that reason, tell the user and end your turn.`,
    `A bash command stops after ${DEFAULT_TIMEOUT_S} seconds unless you pass a timeout (at most ${MAX_TIMEOUT_S} seconds); each command is its own shell, so nothing but files carries over between commands.`,
  ].join("\n");
}

/** Where a device folder is, as the model is told (ADR 0033): the device's own words, rendered from its offer. */
export function deviceNote(
  stored: StoredWorkspace,
  found: { label: string; offer: WorkspaceOffer } | undefined,
): string {
  if (!found)
    return [
      `You work in the folder ${stored.folderName} (${stored.path}) on ${stored.deviceLabel}, the user's own computer, through the read, write, edit and bash tools.`,
      `${stored.deviceLabel} is offline now, so those tools cannot run. Nothing runs in a sandbox instead: tell the user and end your turn.`,
    ].join("\n");
  const { label, offer } = found;
  const others = offer.folders.filter((f) => f.key !== stored.folderKey);
  const folder = offer.folders.find((f) => f.key === stored.folderKey);
  const os = offer.os === "macos" ? "macOS" : offer.os === "linux" ? "Linux" : "Windows";
  return [
    `You work on ${label}, the user's own ${os} computer, through the read, write, edit and bash tools. The shell is ${offer.shell}; the home folder is ${offer.home}.`,
    `Your working directory is ${folder?.path ?? stored.path} (the folder ${stored.folderName}${folder?.readOnly ? ", read only" : ""}). These are the user's own files: read a file again before you edit it, keep changes to what was asked, and don't delete files you didn't create.`,
    others.length
      ? `Other folders the user added, which you can also use by absolute path: ${others.map((f) => `${f.path} (${f.name}${f.readOnly ? ", read only" : ""})`).join("; ")}.`
      : "The user added no other folders.",
    `Commands run in a sandbox on the device: they can write only to the added folders that are not read only, the temp folder and build caches, and cannot read the user's credentials or app data. ${offer.sandboxNetwork ? "Sandboxed commands can use the network." : "Sandboxed commands cannot use the network."}`,
    "When the sandbox blocks a command that the task needs (such as git push, or installing a tool globally), run it again with outside_sandbox: true. The user approves each one, so say in your message why it needs to run outside the sandbox.",
    `A bash command stops after ${DEFAULT_TIMEOUT_S} seconds unless you pass a timeout (at most ${MAX_TIMEOUT_S} seconds); each command is its own shell, so nothing but files carries over between commands.`,
  ].join("\n");
}

/** Per-conversation key for the sandbox network state already shown in its transcript. */
export const sandboxNetworkKey = (treeId: string, conversationId: string): string =>
  `sandbox-network:${treeId}:${conversationId}`;

const NETWORK_DELTA_PREFIX = "Update: sandbox network access is now ";
const networkDeltaText = (network: boolean): string =>
  `${NETWORK_DELTA_PREFIX}${network ? "enabled" : "disabled"}; sandboxed commands ${
    network ? "can now use" : "can no longer use"
  } the network. This supersedes earlier sandbox network instructions.`;

const deltaState = (line: string): boolean | undefined =>
  line.startsWith(`${NETWORK_DELTA_PREFIX}enabled;`)
    ? true
    : line.startsWith(`${NETWORK_DELTA_PREFIX}disabled;`)
      ? false
      : undefined;

const SECTION_OPEN = "<sandbox>\n";
const SECTION_CLOSE = "\n</sandbox>";
const sectionText = (shown: string): string =>
  shown.startsWith(SECTION_OPEN) && shown.endsWith(SECTION_CLOSE)
    ? shown.slice(SECTION_OPEN.length, -SECTION_CLOSE.length)
    : shown;

/** A compact deterministic 64-bit digest (two FNV-1a passes) of a rendered section. */
const sectionDigest = (text: string): string => {
  let first = 0x811c9dc5;
  let second = 0x9747b28c;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    first = Math.imul(first ^ code, 0x01000193) >>> 0;
    second = Math.imul(second ^ code, 0x85ebca6b) >>> 0;
  }
  return `${first.toString(16).padStart(8, "0")}${second.toString(16).padStart(8, "0")}`;
};

const MAX_NETWORK_HISTORY = 64;
type NetworkHistory = Record<string, "0" | "1">;
const readNetworkHistory = (raw: string | undefined): NetworkHistory => {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const history: NetworkHistory = {};
    for (const [digest, state] of Object.entries(parsed)) {
      if (state === "0" || state === "1") history[digest] = state;
    }
    return history;
  } catch {
    return {};
  }
};

/**
 * Renders the sandbox network section for one conversation. The initial section stays unchanged; after the section
 * was shown in the transcript, a network change appends one explicit superseding update. The network state is keyed
 * by a digest of the exact rendered section it belongs to, so a render that never reached the transcript cannot
 * affect a retry, and rewinding the transcript compares against the section actually shown on that branch.
 */
export function sandboxNetworkSection(
  store: Pick<AppStore, "metaGet" | "metaSet">,
  key: string,
  base: string,
  network: boolean | undefined,
  shown: string | undefined,
): string {
  if (network === undefined) return base;
  const state: "0" | "1" = network ? "1" : "0";
  const history = readNetworkHistory(store.metaGet(key));
  let dirty = false;
  const remember = (text: string): void => {
    const digest = sectionDigest(text);
    if (history[digest] === state) return;
    history[digest] = state;
    const keys = Object.keys(history);
    for (const old of keys.slice(0, Math.max(0, keys.length - MAX_NETWORK_HISTORY))) delete history[old];
    dirty = true;
  };
  let rendered: string;
  if (shown === undefined) {
    rendered = base;
  } else {
    const text = sectionText(shown);
    const existing = text.split("\n").find((line) => line.startsWith(NETWORK_DELTA_PREFIX));
    const stored = history[sectionDigest(text)];
    const previous =
      stored === "1" ? true : stored === "0" ? false : existing === undefined ? undefined : deltaState(existing);
    rendered =
      previous === undefined || previous === network
        ? existing === undefined
          ? base
          : `${base}\n${existing}`
        : `${base}\n${networkDeltaText(network)}`;
  }
  remember(rendered);
  if (dirty) store.metaSet(key, JSON.stringify(history));
  return rendered;
}

export function createExecExtension(deps: ExecToolsDeps): Extension {
  const { treeId, store, backend, egress, catalog } = deps;
  const device = deps.device;
  const margin = deps.deadlineMarginS ?? DEADLINE_MARGIN_S;
  const runningRun = (conversationId: unknown): RunRow | undefined => {
    const session = store.sessionByConversation(treeId, String(conversationId));
    return session ? store.runningRun(session.id) : undefined;
  };

  /** Before every call: the sandbox answers and the workspace exists; otherwise an ordinary tool error for the model. */
  const ready = async (conversationId?: unknown, reads = true): Promise<ToolText | undefined> => {
    try {
      const caller =
        conversationId !== undefined ? store.sessionByConversation(treeId, String(conversationId)) : undefined;
      if (caller && store.agentCapabilities?.(caller.agent_id)?.sandbox === false)
        return fail("Sandbox access is disabled for this agent.");
      await backend.ready(treeId);
      if (device) {
        // The user's own files (ADR 0033): what comes back is private data. The agent-wide sandbox labels do not apply.
        if (reads)
          for (const session of caller ? [caller] : store.treeSessions(treeId)) store.addTaint(session.id, ["private"]);
        return undefined;
      }
      // A sandbox read/bash can see another session's files. Carry its labels before returning data or issuing egress.
      const owner = store.db.get<{ agent_id: string }>(
        "SELECT agent_id FROM sessions WHERE tree_id = ? LIMIT 1",
        treeId,
      );
      if (owner) {
        if (!caller && store.agentCapabilities?.(owner.agent_id)?.sandbox === false)
          return fail("Sandbox access is disabled for this agent.");
        const labels = store.db
          .all<{ taint: string }>("SELECT taint FROM sessions WHERE agent_id = ?", owner.agent_id)
          .flatMap((r) => JSON.parse(r.taint));
        for (const session of store.treeSessions(treeId)) store.addTaint(session.id, labels);
      }
      return undefined;
    } catch (error) {
      return fail(error instanceof Error && error.message ? error.message : "The sandbox is not available right now.");
    }
  };
  const guarded = <P extends object>(tool: ToolRegistration<P>, reads = true): ToolRegistration<P> => ({
    ...tool,
    execute: async (args, api, context) => (await ready(api.conversationId, reads)) ?? tool.execute(args, api, context),
  });
  const where = (d: StoredWorkspace | undefined) => (d ? ` on ${d.deviceLabel}` : "");

  const readTool = createReadTool({ images: deps.images }) as ToolRegistration;
  const read = policyTool(
    catalog,
    execPolicy("read_internal", "read", (a: { path: string }, d) => `Read ${a.path}${where(d)}`),
    guarded({
      ...readTool,
      replay: "safe",
      callers: MODEL_AND_SCRIPTS,
      execute: (args, api, context) =>
        readTool.execute(args, { ...api, env: api.env && boundedReadEnv(api.env) }, context),
    }),
    treeId,
  );
  const write = policyTool(
    catalog,
    execPolicy("write_internal", "write", (a: { path: string }, d) => `Write ${a.path}${where(d)}`),
    guarded({ ...(createWriteTool() as ToolRegistration), callers: MODEL_AND_SCRIPTS }, false),
    treeId,
  );
  const edit = policyTool(
    catalog,
    execPolicy("write_internal", "edit", (a: { path: string }, d) => `Edit ${a.path}${where(d)}`),
    guarded({ ...(createEditTool() as ToolRegistration), callers: MODEL_AND_SCRIPTS }),
    treeId,
  );

  const bashTool = createBashTool({
    prepare: async (execution, api) => {
      execution.env.GIT_TERMINAL_PROMPT = "0";
      const run = runningRun(api.conversationId);
      if (device || !egress || !deps.proxy || !run) return;
      const token = await egress.issue(run.id);
      // The shim finds the run of a direct connection from this variable, which every child process inherits.
      execution.env.REI_EGRESS_TOKEN = token;
      // Programs that honour the proxy variables use them instead; both paths end at the same egress decision.
      const url = `http://run:${token}@${deps.proxy}`;
      for (const name of ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"]) execution.env[name] = url;
      execution.env.NO_PROXY = "localhost,127.0.0.1";
      execution.env.no_proxy = "localhost,127.0.0.1";
      // Node 24's built-in fetch reads the proxy variables only when told to (npm and uv already do).
      execution.env.NODE_USE_ENV_PROXY = "1";
    },
  });
  const bash = policyTool(
    catalog,
    execPolicy("write_internal", "bash", (a: { command: string; outside_sandbox?: unknown }, d) =>
      d && a.outside_sandbox === true
        ? `Run outside the sandbox on ${d.deviceLabel}: ${clip(a.command, 200)}`
        : `Run${where(d)}: ${clip(a.command, 200)}`,
    ),
    {
      ...bashTool,
      callers: MODEL_AND_SCRIPTS,
      description: device
        ? `Execute a bash command on the user's device, in your working directory, inside the device's sandbox unless outside_sandbox is true. Returns combined stdout and stderr (the last 2000 lines or 50KB; the rest is saved to a file). The command stops after ${DEFAULT_TIMEOUT_S} seconds unless you pass a timeout in seconds (at most ${MAX_TIMEOUT_S}).`
        : `Execute a bash command in the sandbox, in your working directory. Returns combined stdout and stderr (the last 2000 lines or 50KB; the rest is saved to a file). The command stops after ${DEFAULT_TIMEOUT_S} seconds unless you pass a timeout in seconds (at most ${MAX_TIMEOUT_S}).`,
      parameters: device ? DEVICE_BASH_PARAMETERS : BASH_PARAMETERS,
      // Run commands sequentially so each command reports its own network denials.
      executionMode: "sequential",
      execute: async (args, api, context) => {
        const unavailable = await ready(api.conversationId);
        if (unavailable) return unavailable;
        const outside = device !== undefined && (args as { outside_sandbox?: unknown }).outside_sandbox === true;
        if (outside) {
          try {
            await device.devices.ready(device.stored, "env-outside");
          } catch (error) {
            return fail(error instanceof Error ? error.message : "The device did not answer.");
          }
        }
        const { outside_sandbox: _outside, ...command } = args as typeof args & { outside_sandbox?: unknown };
        const target = outside
          ? { ...api, env: device.devices.env({ ...device.stored, path: backend.cwd(treeId) }, "env-outside") }
          : api;
        const run = runningRun(api.conversationId);
        const timeout = effectiveTimeout(args.timeout);
        const mark = run && egress ? egress.mark(run.id) : 0;
        const noteBlocks = () => {
          if (!run || !egress) return;
          const notes = egress.blocksSince(run.id, mark).map(blockNote);
          if (notes.length === 0) return;
          const had = api.retainedOutput().text;
          api.output(`${had === "" || had.endsWith("\n") ? "" : "\n"}${notes.join("\n")}\n`);
        };
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const inner = bashTool
            .execute({ ...command, ...(timeout !== undefined ? { timeout } : {}) }, target, context)
            .then(
              // Pi's built-in bash never parks, and this wrapper must not: it only passes the result through.
              (value) => ({ kind: "done" as const, value: value as ToolExecutionResult }),
              (error: unknown) => ({ kind: "error" as const, error }),
            );
          const deadline = new Promise<{ kind: "deadline" }>((resolve) => {
            timer = setTimeout(
              () => resolve({ kind: "deadline" }),
              ((timeout !== undefined && Number.isFinite(timeout) ? timeout : DEFAULT_TIMEOUT_S) + margin) * 1000,
            );
          });
          const outcome = await Promise.race([inner, deadline]);
          if (outcome.kind === "done") {
            noteBlocks();
            return outcome.value;
          }
          noteBlocks();
          if (outcome.kind === "deadline") {
            // The call is stuck on a connection that does not answer: drop it (that ends the command's ssh session) and report.
            backend.reset();
            throw new Error(DEADLINE_TEXT);
          }
          const message = outcome.error instanceof Error ? outcome.error.message : "";
          if (/pi-env connection (lost|timed out)/.test(message)) throw new Error(LOST_TEXT);
          throw outcome.error;
        } finally {
          clearTimeout(timer);
        }
      },
    },
    treeId,
  );

  return defineExtension({
    name: "sandbox",
    namespace: {
      name: "sandbox",
      description: device
        ? "Files and shell commands in a folder on the user's device."
        : "Files and shell commands in your sandbox.",
    },
    tools: [read, write, edit, bash],
    sections: [
      section("sandbox", (input) => {
        const shown = input.shown.sandbox;
        const key = sandboxNetworkKey(treeId, String(input.conversationId));
        if (!device) {
          const mode = store.networkModeOfTree(treeId);
          return sandboxNetworkSection(store, key, sandboxNote(backend.cwd(treeId), mode), mode !== "block", shown);
        }
        const found = device.devices.resolve(device.stored, device.stored);
        const base = deviceNote(device.stored, found.ok ? found : undefined);
        return sandboxNetworkSection(
          store,
          key,
          base,
          found.ok ? found.offer.sandboxNetwork === true : undefined,
          shown,
        );
      }),
    ],
  });
}
