// Where Rei Link for Linux keeps its files (spec §4.2), following the XDG base directories. Settings, the credential,
// secrets and the browser pairing are private files (0600) in private folders (0700).
import { homedir } from "node:os";
import { join } from "node:path";

export interface Paths {
  /** `$XDG_CONFIG_HOME/rei-link` */
  config: string;
  settings: string;
  credential: string;
  secrets: string;
  browser: string;
  /** `$XDG_DATA_HOME/rei-link/downloads`: browser downloads waiting for the server. */
  downloads: string;
  /** The list of those downloads the server has not confirmed yet, beside that folder. */
  stagedList: string;
  /** `$XDG_CACHE_HOME/rei-link/sandbox`: caches that sandboxed commands may write. */
  sandboxCache: string;
  /** `$XDG_STATE_HOME/rei-link`: MCP server logs. */
  state: string;
  /** `$XDG_RUNTIME_DIR/rei-link`: the control socket. */
  runtime: string;
  control: string;
  /** The user's systemd unit. */
  unit: string;
  home: string;
}

export function linkPaths(env: NodeJS.ProcessEnv = process.env, home = env.HOME || homedir()): Paths {
  const xdg = (name: string, fallback: string) => {
    const value = env[name];
    return value?.startsWith("/") ? value : join(home, fallback);
  };
  const config = join(xdg("XDG_CONFIG_HOME", ".config"), "rei-link");
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  const runtimeBase = env.XDG_RUNTIME_DIR?.startsWith("/") ? env.XDG_RUNTIME_DIR : join("/tmp", `rei-link-${uid}`);
  const runtime = join(runtimeBase, "rei-link");
  const data = join(xdg("XDG_DATA_HOME", ".local/share"), "rei-link");
  return {
    config,
    settings: join(config, "link.json"),
    credential: join(config, "credential.json"),
    secrets: join(config, "secrets.json"),
    browser: join(config, "browser.json"),
    downloads: join(data, "downloads"),
    stagedList: join(data, "unconfirmed-downloads.json"),
    sandboxCache: join(xdg("XDG_CACHE_HOME", ".cache"), "rei-link", "sandbox"),
    state: join(xdg("XDG_STATE_HOME", ".local/state"), "rei-link"),
    runtime,
    control: join(runtime, "control.sock"),
    unit: join(xdg("XDG_CONFIG_HOME", ".config"), "systemd", "user", "rei-link.service"),
    home,
  };
}
