// The pi-env daemon Rei Link runs for the `env` and `env-outside` channels: the Linux binary from the
// @earendil-works/pi-env package, checked against the hashes this release pins (pi-env.sha256) before every start.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export interface PiEnvBinary {
  path: string;
  version: string;
}

/** Reads `version x.y.z` and `<arch> <sha256>` lines. */
export function parsePins(text: string): { version: string; hashes: Record<string, string> } {
  let version = "";
  const hashes: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const [key, value] = line.trim().split(/\s+/);
    if (!key || !value) continue;
    if (key === "version") version = value;
    else if (/^[0-9a-f]{64}$/.test(value)) hashes[key] = value;
  }
  return { version, hashes };
}

const ARCH: Record<string, string> = { x64: "x64", arm64: "arm64" };

/**
 * The checked binary for this machine, or a sentence saying why there is none. REI_LINK_PI_ENV names another binary
 * (development and tests); it is not checked.
 */
export function piEnvBinary(env: NodeJS.ProcessEnv = process.env): PiEnvBinary | string {
  const pinsText = (() => {
    try {
      return readFileSync(new URL("../pi-env.sha256", import.meta.url), "utf8");
    } catch {
      return "";
    }
  })();
  const pins = parsePins(pinsText);
  if (env.REI_LINK_PI_ENV) return { path: env.REI_LINK_PI_ENV, version: pins.version || "dev" };
  const arch = ARCH[process.arch];
  if (!arch) return `This machine's processor (${process.arch}) has no pi-env binary.`;
  let root: string;
  try {
    root = dirname(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-env"))));
  } catch {
    return "The pi-env package is missing: reinstall rei-link.";
  }
  const path = join(root, "bin", `pi-env-linux-${arch}`, "pi-env");
  const expected = pins.hashes[arch];
  if (!expected) return "This release pins no pi-env binary for this machine.";
  try {
    const actual = createHash("sha256").update(readFileSync(path)).digest("hex");
    if (actual !== expected) return "The pi-env binary does not match this release: reinstall rei-link.";
  } catch {
    return "The pi-env binary is missing: reinstall rei-link.";
  }
  return { path, version: pins.version };
}
