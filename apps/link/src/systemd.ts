// The systemd user unit that runs the service (spec §4.2), and lingering, which starts the user's services at boot
// without a login.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname } from "node:path";

/** The unit file: `node <rei-link> serve`, restarted when it fails. */
export function unitFile(node: string, script: string): string {
  const quote = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `"${s.replace(/(["\\$`])/g, "\\$1")}"`);
  return `[Unit]
Description=Rei Link: lend this machine to Rei
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${quote(node)} ${quote(script)} serve
Restart=on-failure
RestartSec=5
# Children (pi-env, MCP servers) run in their own process groups; stop them all with the service.
KillMode=control-group

[Install]
WantedBy=default.target
`;
}

export function writeUnit(path: string, node: string, script: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, unitFile(node, script), { mode: 0o644 });
}

export function systemctl(...args: string[]): string {
  return execFileSync("systemctl", ["--user", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** Whether the user's services start at boot without a login; undefined when loginctl cannot tell. */
export function lingering(): boolean | undefined {
  try {
    const out = execFileSync("loginctl", ["show-user", userInfo().username, "--property=Linger"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
    });
    return /Linger=yes/.test(out);
  } catch {
    return undefined;
  }
}

export function serviceActive(): boolean {
  try {
    return systemctl("is-active", "rei-link.service") === "active";
  } catch {
    return false;
  }
}
