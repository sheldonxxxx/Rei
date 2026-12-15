import type { Device } from "@rei/protocol";

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** What a native device lends over its link (ADR 0033); undefined for a device that cannot lend. */
export function lendingText(link: Device["link"]): string | undefined {
  if (!link) return undefined;
  if (!link.online || !link.offers) return "Not linked";
  const { browser, workspace, mcp } = link.offers;
  const parts = [
    ...(browser ? [browser.name] : []),
    ...(workspace && workspace.folders.length > 0 ? [plural(workspace.folders.length, "folder", "folders")] : []),
    ...(mcp.length > 0 ? [plural(mcp.length, "MCP server", "MCP servers")] : []),
  ];
  return parts.length > 0 ? `Lending: ${parts.join(", ")}` : "Linked, lending nothing";
}

/** Native devices with an open link right now. */
export function connectedDevices(devices: readonly Device[] | null | undefined): Device[] {
  return (devices ?? []).filter((device) => device.link?.online === true);
}

/** One line for a connected device (or a count when several are connected). */
export function connectedDevicesLabel(devices: readonly Device[]): string {
  if (devices.length === 1) {
    const device = devices[0]!;
    return `${device.label || "Unnamed device"}: ${lendingText(device.link) ?? "Linked"}`;
  }
  return `${devices.length} connected devices`;
}
