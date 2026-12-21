// Rei Link's version: written into the npm bundle at build time (scripts/link-package.mjs defines __REI_LINK_VERSION__);
// a checkout reads apps/link/package.json.
import { readFileSync } from "node:fs";

declare const __REI_LINK_VERSION__: string | undefined;

export function linkVersion(): string {
  if (typeof __REI_LINK_VERSION__ === "string") return __REI_LINK_VERSION__;
  try {
    const raw = readFileSync(new URL("../package.json", import.meta.url), "utf8");
    const version = (JSON.parse(raw) as { version?: unknown }).version;
    return typeof version === "string" ? version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}
