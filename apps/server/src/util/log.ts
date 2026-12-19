// Structured JSON logs. Fields carry ids, counts and codes; never message text, tokens or passwords (ADR 0003).
import {
  classifyError,
  createLogger as createServiceLogger,
  type LogFields,
  type Logger,
  type LogLevel,
  redactCredentials,
} from "@rei/logging";

export type { LogFields, Logger, LogLevel } from "@rei/logging";
export { classifyError, nullLogger } from "@rei/logging";

/** The control plane's logger. Tests pass no level and see every event; the host passes REI_LOG_LEVEL's. */
export function createLogger(
  write: (line: string) => void,
  now: () => number = () => Date.now(),
  level: LogLevel = "debug",
): Logger {
  return createServiceLogger({ service: "control", write, now, level });
}

/** Removes anything that looks like a credential from a string headed for an error message or a stored status. */
export const redact = redactCredentials;

/**
 * A `.catch` handler for a step that may fail without harm, such as closing a tab that is already gone. The failure
 * is logged at debug level as `event`, with the error's class and code and any `fields`, and the promise resolves to
 * undefined. Use it in place of `.catch(() => undefined)`, so that a step that keeps failing shows up when
 * REI_LOG_LEVEL is debug.
 */
export function tolerate(log: Logger, event: string, fields: LogFields = {}): (error: unknown) => undefined {
  return (error) => {
    log.debug(event, { ...fields, ...classifyError(error) });
    return undefined;
  };
}
