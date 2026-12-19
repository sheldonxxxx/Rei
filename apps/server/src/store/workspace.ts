// A chat's or trigger's device workspace (ADR 0033), as stored in the `workspace` column.
import type { DeviceWorkspace } from "@rei/protocol";
import type { StoredWorkspace } from "../devices/exec-backend.ts";

/** A stored device workspace (ADR 0033); undefined for none or one that does not parse. */
export function parseWorkspace(raw: string | null | undefined): StoredWorkspace | undefined {
  if (!raw) return undefined;
  try {
    const v = JSON.parse(raw) as Partial<StoredWorkspace>;
    return typeof v.deviceId === "string" &&
      typeof v.folderKey === "string" &&
      typeof v.folderName === "string" &&
      typeof v.deviceLabel === "string" &&
      typeof v.path === "string"
      ? (v as StoredWorkspace)
      : undefined;
  } catch {
    return undefined;
  }
}
/** What a session or trigger shows of its workspace: present only when it is on a device. */
export const workspaceView = (raw: string | null | undefined): { workspace?: DeviceWorkspace } => {
  const w = parseWorkspace(raw);
  return w
    ? {
        workspace: {
          deviceId: w.deviceId,
          folderKey: w.folderKey,
          folderName: w.folderName,
          deviceLabel: w.deviceLabel,
        },
      }
    : {};
};
