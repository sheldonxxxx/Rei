// Small HTTP helpers shared by the route modules (Web APIs only).
import type { ErrorInfo } from "@rei/protocol";

export const errorResponse = (status: number, error: ErrorInfo, headers?: HeadersInit): Response =>
  new Response(JSON.stringify({ error }), { status, headers: { "content-type": "application/json", ...headers } });

export const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.status = status;
    this.code = code;
  }
}

/**
 * The request body, or null once it passes `max` bytes. Counts while reading, so a body without Content-Length (or with
 * a false one) is cut off at the limit instead of being buffered in full. Throws when the body cannot be read.
 */
export async function readBodyLimited(req: Request, max: number): Promise<Uint8Array<ArrayBuffer> | null> {
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) return null;
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

/** The request body as text, within `max` bytes; throws HttpError(400) otherwise. */
export async function readTextLimited(req: Request, max: number): Promise<string> {
  let bytes: Uint8Array | null;
  try {
    bytes = await readBodyLimited(req, max);
  } catch {
    throw new HttpError(400, "bad_request", "The request body could not be read.");
  }
  if (!bytes) throw new HttpError(400, "bad_request", "The request body is too large.");
  return new TextDecoder().decode(bytes);
}

/** The request body as a JSON object, within `max` bytes; throws HttpError(400) otherwise. */
export async function readJsonObject(req: Request, max = 64 * 1024): Promise<Record<string, unknown>> {
  const text = await readTextLimited(req, max);
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not an object");
    return parsed as Record<string, unknown>;
  } catch {
    throw new HttpError(400, "bad_request", "The body must be a JSON object.");
  }
}

export const b64u = {
  encode(bytes: Uint8Array): string {
    let s = "";
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  },
  /** Throws on anything outside the base64url alphabet. */
  decode(text: string): Uint8Array<ArrayBuffer> {
    if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new Error("not base64url");
    const pad = text.replace(/-/g, "+").replace(/_/g, "/");
    const bin = atob(pad + "=".repeat((4 - (pad.length % 4)) % 4));
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  },
};

export async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}
