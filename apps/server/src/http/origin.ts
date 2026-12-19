import type { Context } from "hono";

/** The app's public origin for OAuth redirects and its stored fallback: use the browser Origin, then forwarded host. */
export function appOrigin(c: Context): string | undefined {
  const candidates = [
    c.req.header("origin"),
    c.req.header("x-forwarded-host")
      ? `${c.req.header("x-forwarded-proto") ?? "https"}://${c.req.header("x-forwarded-host")}`
      : undefined,
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      const url = new URL(candidate);
      if (url.protocol === "https:" || url.protocol === "http:") return url.origin;
    } catch {
      // try the next one
    }
  }
  return undefined;
}
