// Whether this machine has no screen (ADR 0035): the owner's setting, or for `auto`, whether systemd boots it to a
// graphical target. A machine without systemctl counts as headless.
import { execFileSync } from "node:child_process";
import type { HeadlessSetting } from "./settings.ts";

export type DefaultTarget = () => string | undefined;

export const systemdDefaultTarget: DefaultTarget = () => {
  try {
    return execFileSync("systemctl", ["get-default"], {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return undefined;
  }
};

export function isHeadless(setting: HeadlessSetting, target: DefaultTarget = systemdDefaultTarget): boolean {
  if (setting === "on") return true;
  if (setting === "off") return false;
  return target() !== "graphical.target";
}
