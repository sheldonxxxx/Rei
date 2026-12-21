// What this machine lends (spec §4.2): the Mac's LinkSettings, minus what only a desktop app needs, plus `headless`.
// Only `rei-link` on this machine changes it (ADR 0035): the server can read what is lent, never set it.
import { createHash, randomBytes } from "node:crypto";
import { readJson, writePrivateJson } from "./files.ts";

export type HeadlessSetting = "auto" | "on" | "off";
export type TabPlacement = "group" | "window";

/** A folder a chat can work in. `key` stays the same while it is added, so a bound chat finds it again. */
export interface FolderConfig {
  key: string;
  name: string;
  path: string;
  readOnly: boolean;
}

/** A stdio MCP server. Environment values are in secrets.json under the server's key, never here. */
export interface McpServerConfig {
  key: string;
  name: string;
  /** A path, or a program name looked up on the login shell's PATH. */
  command: string;
  arguments: string[];
  /** Where it runs; undefined is the home folder. */
  workingDirectory?: string;
  /** Names of the environment variables it gets. */
  environment: string[];
  enabled: boolean;
}

export interface LinkSettings {
  /** The link is open while this is on (`rei-link start` / `stop`). */
  lend: boolean;
  folders: FolderConfig[];
  /** Sandboxed commands may use the network. */
  sandboxNetwork: boolean;
  /** More paths readable inside the sandbox. */
  extraReadable: string[];
  /** Shared caches writable inside the sandbox; none by default. */
  buildCaches: string[];
  mcpServers: McpServerConfig[];
  /** Lend the browser the Rei extension is paired from. */
  browser: boolean;
  browserSaveToDownloads: boolean;
  browserHumanInput: boolean;
  browserTabPlacement: TabPlacement;
  /** Sites the agent may never open in the browser (origins). */
  blockedOrigins: string[];
  headless: HeadlessSetting;
}

export const DEFAULT_SETTINGS: LinkSettings = {
  lend: true,
  folders: [],
  sandboxNetwork: false,
  extraReadable: [],
  buildCaches: [],
  mcpServers: [],
  browser: false,
  browserSaveToDownloads: false,
  browserHumanInput: false,
  browserTabPlacement: "group",
  blockedOrigins: [],
  headless: "auto",
};

const KEY = /^[a-z0-9_-]{1,40}$/;
export const validKey = (key: unknown): key is string => typeof key === "string" && KEY.test(key);

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
const bool = (value: unknown, fallback: boolean) => (typeof value === "boolean" ? value : fallback);
const text = (value: unknown) => (typeof value === "string" ? value : "");

function folder(raw: unknown): FolderConfig | undefined {
  const r = record(raw);
  const key = r.key;
  const name = text(r.name).trim();
  const path = text(r.path).trim();
  if (!validKey(key) || !name || !path.startsWith("/") || path.length > 1024) return undefined;
  return { key, name, path, readOnly: bool(r.readOnly, false) };
}

function mcpServer(raw: unknown): McpServerConfig | undefined {
  const r = record(raw);
  const key = r.key;
  const name = text(r.name).trim();
  const command = text(r.command).trim();
  if (!validKey(key) || !name || !command) return undefined;
  const workingDirectory = text(r.workingDirectory).trim();
  return {
    key,
    name,
    command,
    arguments: strings(r.arguments),
    ...(workingDirectory ? { workingDirectory } : {}),
    environment: strings(r.environment).filter((n) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(n)),
    enabled: bool(r.enabled, true),
  };
}

/** Reads saved settings leniently: a missing or malformed field takes its default, and one bad entry costs only itself. */
export function parseSettings(raw: unknown): LinkSettings {
  const r = record(raw);
  const unique = <T extends { key: string }>(items: (T | undefined)[]) => {
    const seen = new Set<string>();
    return items.filter((item): item is T => item !== undefined && !seen.has(item.key) && Boolean(seen.add(item.key)));
  };
  const headless = r.headless === "on" || r.headless === "off" ? r.headless : "auto";
  return {
    lend: bool(r.lend, DEFAULT_SETTINGS.lend),
    folders: unique((Array.isArray(r.folders) ? r.folders : []).map(folder)),
    sandboxNetwork: bool(r.sandboxNetwork, false),
    extraReadable: strings(r.extraReadable),
    buildCaches: strings(r.buildCaches),
    mcpServers: unique((Array.isArray(r.mcpServers) ? r.mcpServers : []).map(mcpServer)),
    browser: bool(r.browser, false),
    browserSaveToDownloads: bool(r.browserSaveToDownloads, false),
    browserHumanInput: bool(r.browserHumanInput, false),
    browserTabPlacement: r.browserTabPlacement === "window" ? "window" : "group",
    blockedOrigins: strings(r.blockedOrigins),
    headless,
  };
}

export function loadSettings(path: string): LinkSettings {
  return parseSettings(readJson(path));
}

export function saveSettings(path: string, settings: LinkSettings): void {
  writePrivateJson(path, settings);
}

/** A new key from a name: its letters and digits, then six random hex digits, unique among `taken`. */
export function newKey(name: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24)
    .replace(/-+$/, "");
  const base = slug || "item";
  for (;;) {
    const key = `${base}-${randomBytes(3).toString("hex")}`;
    if (!used.has(key)) return key;
  }
}

/**
 * SHA-256 (hex) over the command, arguments, environment names and working directory, exactly as the Mac computes it
 * (McpServerConfig.fingerprint): a changed definition is a new one to the server, which asks for approval again.
 */
export function mcpFingerprint(
  server: Pick<McpServerConfig, "command" | "arguments" | "environment" | "workingDirectory">,
) {
  const parts = {
    arguments: server.arguments,
    command: server.command,
    environment: [...new Set(server.environment)].sort(),
    workingDirectory: server.workingDirectory ?? "",
  };
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}
