import type { Device } from "@rei/protocol";
import { connectedDevicesLabel, lendingText } from "../lib/devices.ts";
import { DEVICES_PATH } from "../lib/route.ts";
import { Icon } from "./Icon.tsx";
import { Tip } from "./Tip.tsx";

/** The connected native devices at the foot of the sidebar, with what each one lends right now. */
export function ConnectedDevices({ devices }: { devices: Device[] }) {
  if (devices.length === 0) return null;
  return (
    <section className="border-t border-sidebar-border px-2.5 pb-1 pt-2" aria-label="Connected devices">
      <h2 className="px-2.5 pb-1 text-xs font-medium text-muted-foreground">Connected devices</h2>
      <ul className="flex flex-col gap-0.5">
        {devices.map((device) => {
          const name = device.label || "Unnamed device";
          const status = lendingText(device.link) ?? "Linked";
          return (
            <li key={device.id}>
              <a
                href={DEVICES_PATH}
                aria-label={`${name}: ${status}. Manage devices`}
                className="flex w-full min-w-0 items-start gap-2.5 rounded-2xl px-3 py-1.5 text-start text-sm text-sidebar-foreground no-underline outline-none transition-colors hover:bg-muted focus-visible:ring-3 focus-visible:ring-sidebar-ring/40 max-md:min-h-11"
              >
                <span className="relative mt-0.5 inline-grid shrink-0 place-items-center text-muted-foreground">
                  <Icon name="device" size="md" />
                  <span
                    className="absolute -bottom-0.5 -right-0.5 size-2 rounded-full bg-live ring-2 ring-sidebar"
                    aria-hidden="true"
                  />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">{name}</span>
                  <span className="block text-xs leading-snug text-muted-foreground">{status}</span>
                </span>
              </a>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** The collapsed sidebar's device shortcut, with the connected state in its tooltip. */
export function ConnectedDevicesRailLink({ devices }: { devices: Device[] }) {
  if (devices.length === 0) return null;
  const label = connectedDevicesLabel(devices);
  return (
    <Tip side="right" label={label}>
      <a
        href={DEVICES_PATH}
        aria-label={label}
        className="relative grid size-8 place-items-center rounded-full text-sidebar-foreground outline-none transition-colors hover:bg-muted focus-visible:ring-3 focus-visible:ring-sidebar-ring/40"
      >
        <Icon name="device" size="lg" />
        <span
          className="absolute bottom-1 right-1 size-2 rounded-full bg-live ring-2 ring-sidebar"
          aria-hidden="true"
        />
      </a>
    </Tip>
  );
}
