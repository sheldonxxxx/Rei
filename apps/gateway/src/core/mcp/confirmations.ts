import type { CallToolResult, Client, InputRequiredResult, Tool } from "@modelcontextprotocol/client";
import { isInputRequiredResult } from "@modelcontextprotocol/client";
import { MCP_ERROR_CODES } from "@rei/protocol";
import { HttpError } from "../http.ts";
import type { SecretStore } from "../secrets.ts";
import { outputValidator } from "./output-validator.ts";

const CONFIRMATIONS_KEY = "mcp-confirmations";
const CONFIRMATION_TTL_MS = 24 * 60 * 60_000;
const MAX_CONFIRMATIONS = 128;
export const MAX_CONFIRMATION_ROUNDS = 5;

type ConfirmationResponse = Pick<ConfirmationForm, "key" | "requestState" | "content">;
type PendingConfirmation = {
  connectorId: string;
  binding: string;
  expiresAt: number;
  response: ConfirmationResponse;
  round: number;
};

export function createConfirmationStore(secrets: SecretStore, now: () => number) {
  return {
    async get(id: string, connectorId: string): Promise<PendingConfirmation | undefined> {
      const pending = (await secrets.read<Record<string, PendingConfirmation>>(CONFIRMATIONS_KEY))?.[id];
      return pending?.connectorId === connectorId && pending.expiresAt > now() ? pending : undefined;
    },

    async save(
      id: string,
      connectorId: string,
      binding: string,
      form: ConfirmationForm,
      round: number,
    ): Promise<number> {
      const time = now();
      const expiresAt = time + CONFIRMATION_TTL_MS;
      const { key, requestState, content } = form;
      await secrets.modify<Record<string, PendingConfirmation>>(CONFIRMATIONS_KEY, (current) => {
        const active = Object.fromEntries(Object.entries(current ?? {}).filter(([, item]) => item.expiresAt > time));
        if (Object.keys(active).length >= MAX_CONFIRMATIONS)
          throw new HttpError(429, "mcp_confirmations_busy", "Too many MCP calls are waiting for confirmation.");
        return {
          ...active,
          [id]: { connectorId, binding, expiresAt, round, response: { key, requestState, content } },
        };
      });
      return expiresAt;
    },

    /** Claim the exact confirmation before dispatch. A concurrent retry cannot reuse it. */
    async take(id: string, connectorId: string, binding?: string): Promise<boolean> {
      let claimed = false;
      await secrets.modify<Record<string, PendingConfirmation>>(CONFIRMATIONS_KEY, (current) => {
        if (!current) return current;
        const pending = current[id];
        if (pending?.connectorId !== connectorId) return current;
        if (binding !== undefined && (pending.binding !== binding || pending.expiresAt <= now())) return current;
        const { [id]: _claimed, ...remaining } = current;
        claimed = true;
        return remaining;
      });
      return claimed;
    },
  };
}

export interface ConfirmationForm {
  key: string;
  question: string;
  message: string;
  requestState: string;
  content: Record<string, string> | undefined;
}

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

function confirmationForm(result: InputRequiredResult): ConfirmationForm {
  const entries = Object.entries(result.inputRequests ?? {});
  const [key, entry] = entries[0] ?? [];
  const request = record(entry);
  const params = record(request.params);
  const schema = record(params.requestedSchema);
  const fields = Object.entries(record(schema.properties));
  const [field, definition] = fields[0] ?? [];
  const property = record(definition);
  const choices = Array.isArray(property.enum)
    ? property.enum
    : Array.isArray(property.oneOf)
      ? property.oneOf.map((option) => record(option).const)
      : [];
  const oneTimeChoice = field && fields.length === 1 && choices.includes("ALLOW_ONCE") && choices.includes("DENY_ONCE");
  const emptyConfirmation = fields.length === 0 && record(params._meta).isConfirmation === true;
  if (
    entries.length !== 1 ||
    !key ||
    request.method !== "elicitation/create" ||
    params.mode !== "form" ||
    typeof params.message !== "string" ||
    schema.type !== "object" ||
    !(oneTimeChoice || emptyConfirmation) ||
    !result.requestState ||
    result.requestState.length > 64_000
  ) {
    throw new HttpError(422, "unsupported_mcp_form", "This MCP server requested input beyond a one-time confirmation.");
  }
  return {
    key,
    requestState: result.requestState,
    question: typeof property.title === "string" ? property.title : "Confirm this request?",
    message: params.message,
    content: oneTimeChoice ? { [field]: "ALLOW_ONCE" } : undefined,
  };
}

/** Per-call limits shared by direct and confirmation-aware MCP tool calls. */
export interface McpToolCallOptions {
  timeout: number;
  resetTimeoutOnProgress: true;
  maxTotalTimeout: number;
}

/** The SDK needs a progress callback to request a token and reset the idle timer on progress notifications. */
export const withProgressKeepalive = (options: McpToolCallOptions) => ({
  ...options,
  onprogress: () => {},
});

/** The SDK keeps its normal validation on legacy calls. A modern call may return input before it has tool output. */
export async function callWithConfirmation(
  client: Client,
  tool: Tool,
  args: Record<string, unknown>,
  options: McpToolCallOptions,
  resume: ConfirmationResponse | undefined,
): Promise<{ result: CallToolResult } | { form: ConfirmationForm }> {
  if (client.getProtocolEra() !== "modern") {
    if (resume)
      throw new HttpError(409, "mcp_confirmation_stale", "The MCP server no longer supports this confirmation.");
    return {
      result: await client.callTool({ name: tool.name, arguments: args }, withProgressKeepalive(options)),
    };
  }

  const { outputSchema, ...definition } = tool;
  // The SDK validates complete output, but an input_required result has no output yet. Validate the final result
  // separately for this path. Keep the tool definition available to the SDK for parameter header mirroring. The
  // validator is shared per schema content: the tool object is freshly listed on every call, and compiling one
  // validator per call would retain every compiled copy in the SDK's AJV cache for the life of the process.
  const output = outputSchema ? await outputValidator(outputSchema) : undefined;
  const params = {
    name: tool.name,
    arguments: args,
    _meta: { "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } } },
    ...(resume
      ? {
          requestState: resume.requestState,
          inputResponses: {
            [resume.key]: { action: "accept", ...(resume.content ? { content: resume.content } : {}) },
          },
        }
      : {}),
  };
  const result = await client.callTool(params, {
    ...withProgressKeepalive(options),
    allowInputRequired: true,
    toolDefinition: definition,
  });
  if (isInputRequiredResult(result)) return { form: confirmationForm(result) };
  if (output && !result.isError) {
    if (result.structuredContent === undefined)
      throw new HttpError(
        502,
        MCP_ERROR_CODES.mcpError,
        "The MCP server did not return its declared structured output.",
      );
    const validation = await output["~standard"].validate(result.structuredContent);
    if (validation.issues)
      throw new HttpError(
        502,
        MCP_ERROR_CODES.mcpError,
        "The MCP server result did not match its declared output schema.",
      );
  }
  return { result };
}
