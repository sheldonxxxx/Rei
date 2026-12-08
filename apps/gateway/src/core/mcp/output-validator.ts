// The JSON-Schema validator for a tool's declared output. `fromJsonSchema` compiles into the SDK's module-wide AJV
// cache, which is keyed by the schema object itself and never evicted; a tool listing hands us a fresh object for the
// same schema on every call, so compiling per call retains one validator, and all of its generated source, for the
// life of the process. Remember the wrapper per schema content instead: the first call for a schema compiles it, and
// every call after that reuses it.
import { fromJsonSchema } from "@modelcontextprotocol/client";
import { canonical } from "./canonical.ts";

export type OutputValidator = ReturnType<typeof fromJsonSchema>;

/** Tool schemas change rarely. The bound stops a server that keeps changing its catalog from growing this map; the
 * SDK still holds what it compiles, so a schema that changes on every listing costs memory per distinct version. */
export const OUTPUT_VALIDATOR_CACHE_MAX = 64;

/** SHA-256 of the canonical schema: the key never holds a copy of the schema itself. */
async function digest(text: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function createOutputValidators(
  compile: (schema: object) => OutputValidator,
  max = OUTPUT_VALIDATOR_CACHE_MAX,
): (schema: object) => Promise<OutputValidator> {
  const validators = new Map<string, OutputValidator>();
  return async (schema) => {
    const key = await digest(canonical(schema));
    const cached = validators.get(key);
    if (cached) return cached;
    // Compile before storing: a schema the engine rejects throws to the caller and leaves nothing behind.
    const compiled = compile(schema);
    validators.set(key, compiled);
    if (validators.size > max) {
      const oldest = validators.keys().next().value;
      if (oldest !== undefined) validators.delete(oldest);
    }
    return compiled;
  };
}

export const outputValidator = createOutputValidators((schema) => fromJsonSchema(schema));
