// The guard's process: `node src/pod/main.ts` in the exec-pod container (ADR 0040), whose process namespace the sandbox runs in.
// Environment, all set by containers/compose.yaml:
// GUARD_AGENT_UID (1000): the uid the agent's commands run as; the guard never touches another's process.
// GUARD_COMMAND_TASKS (512): the processes and threads one command may have.
// GUARD_SANDBOX_TASKS (960): where the sandbox counts as nearly full; below exec's pids_limit.
import { createLogger, parseLogLevel } from "@rei/logging";
import { guardOnce } from "../guard.ts";

const EVERY_MS = 250;

const log = createLogger({ service: "exec-guard", level: parseLogLevel(process.env.REI_LOG_LEVEL) });
function positive(name: string, fallback: number): number {
  const value = Number(process.env[name] || fallback);
  if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a positive whole number`);
  return value;
}
const agentUid = positive("GUARD_AGENT_UID", 1000);
const limits = { command: positive("GUARD_COMMAND_TASKS", 512), sandbox: positive("GUARD_SANDBOX_TASKS", 960) };
log.info("guard.started", { command: limits.command, sandbox: limits.sandbox });

for (;;) {
  try {
    await guardOnce({
      agentUid,
      limits,
      onEnded: ({ reason, sessions, tasks }) =>
        log.warn("guard.command_ended", { reason, commands: sessions === "all" ? "all" : sessions.length, tasks }),
    });
  } catch (error) {
    log.error("guard.failed", { error: error instanceof Error ? error.name : "error" });
  }
  await new Promise((resolve) => setTimeout(resolve, EVERY_MS));
}
