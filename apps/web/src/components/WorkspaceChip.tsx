import type { Device, DeviceWorkspace, Session } from "@rei/protocol";
import { cn } from "cn";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/primitives/button.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/primitives/popover.tsx";
import { type Api, describeError } from "../api/client.ts";
import { Icon } from "./Icon.tsx";
import { SearchField } from "./SearchField.tsx";
import { Tip } from "./Tip.tsx";

/** "<folder> on <device>" for a chat that works in a folder on a linked device. */
export function workspaceSummary(workspace: DeviceWorkspace): string {
  return `${workspace.folderName ?? workspace.folderKey} on ${workspace.deviceLabel ?? "a linked device"}`;
}

interface Lent {
  device: Device;
  folders: { key: string; name: string; path: string; readOnly: boolean }[];
}

/** The folders each online device lends right now. */
function lentFolders(devices: Device[]): Lent[] {
  return devices.flatMap((device) => {
    const folders = device.link?.online ? (device.link.offers?.workspace?.folders ?? []) : [];
    return folders.length > 0 ? [{ device, folders }] : [];
  });
}

function Row({
  selected,
  disabled,
  onSelect,
  title,
  detail,
  note,
}: {
  selected: boolean;
  disabled?: boolean;
  onSelect: () => void;
  title: string;
  detail?: string;
  note?: string;
}) {
  return (
    <button
      type="button"
      role="option"
      aria-selected={selected}
      disabled={disabled}
      onClick={onSelect}
      className="flex w-full min-w-0 items-center gap-2 rounded-2xl px-2 py-1.5 text-start text-sm outline-none hover:bg-muted focus-visible:bg-muted focus-visible:ring-2 focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-60"
    >
      <span className="flex size-4 shrink-0 items-center justify-center">
        {selected && <Icon name="check" size="sm" />}
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate">{title}</span>
        {detail && <span className="truncate text-xs text-muted-foreground">{detail}</span>}
      </span>
      {note && <span className="shrink-0 text-xs text-muted-foreground">{note}</span>}
    </button>
  );
}

/** The composer chip that says where a chat works (Rei's sandbox or a folder a linked device lends) and changes it. */
export function WorkspaceChip({ api, session }: { api: Api; session: Session }) {
  const current = session.workspace ?? null;
  const [devices, setDevices] = useState<Device[] | null>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  const load = useCallback(() => {
    if (!api.getDevices) return;
    void api.getDevices().then(
      (res) => {
        if (live.current) setDevices(res.devices);
      },
      () => {},
    );
  }, [api]);
  // One fetch per chat tells whether any device lends folders (the chip is hidden otherwise); each opening refreshes it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `session.id` is the trigger: a different chat checks again.
  useEffect(load, [load, session.id]);

  const lent = devices ? lentFolders(devices) : [];
  if (!current && lent.length === 0) return null;

  const currentDevice = current ? devices?.find((d) => d.id === current.deviceId) : undefined;
  const currentListed =
    !!current &&
    lent.some((l) => l.device.id === current.deviceId && l.folders.some((f) => f.key === current.folderKey));
  const label = current
    ? `${current.folderName ?? current.folderKey} · ${currentDevice?.label ?? current.deviceLabel ?? "Device"}`
    : "Sandbox";

  const q = query.trim().toLowerCase();
  const showSandbox = !q || "sandbox".includes(q) || "rei".includes(q);
  const groups = lent
    .map(({ device, folders }) => ({
      device,
      folders: folders.filter(
        (f) =>
          !q ||
          f.name.toLowerCase().includes(q) ||
          f.path.toLowerCase().includes(q) ||
          device.label.toLowerCase().includes(q),
      ),
    }))
    .filter((g) => g.folders.length > 0);
  const showCurrentUnlisted = !!current && !currentListed;
  const nothing = !showSandbox && groups.length === 0;

  async function choose(workspace: { deviceId: string; folderKey: string } | null) {
    setSaving(true);
    setError(null);
    try {
      await api.updateSession(session.id, { workspace });
      setOpen(false);
    } catch (e) {
      setError(describeError(e));
    } finally {
      if (live.current) setSaving(false);
    }
  }

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          setQuery("");
          setError(null);
          load();
        }
      }}
    >
      <Tip label="Where this chat works">
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-8 max-w-[min(45vw,16rem)] gap-1.5 px-2 text-sm font-normal"
            aria-label={`Works in: ${label}. Change`}
          >
            <Icon name="folder" size="sm" className="shrink-0 text-muted-foreground" />
            <span className="truncate">{label}</span>
          </Button>
        </PopoverTrigger>
      </Tip>
      <PopoverContent
        align="start"
        side="top"
        collisionPadding={8}
        aria-label="Where this chat works"
        className="w-[min(24rem,calc(100vw-1rem))] gap-2 rounded-2xl p-2"
      >
        <SearchField
          value={query}
          onChange={setQuery}
          label="Search folders"
          placeholder="Search folders"
          wrapperClassName="max-w-none"
        />
        <div
          role="listbox"
          aria-label="Folders"
          className={cn("flex max-h-72 flex-col overflow-y-auto", saving && "opacity-70")}
        >
          {showSandbox && (
            <Row
              selected={!current}
              disabled={saving}
              onSelect={() => (current ? void choose(null) : setOpen(false))}
              title="Sandbox"
              detail="Rei's own sandbox"
            />
          )}
          {showCurrentUnlisted && current && (
            <Row
              selected
              disabled
              onSelect={() => {}}
              title={current.folderName ?? current.folderKey}
              detail={currentDevice?.label ?? current.deviceLabel}
              note={currentDevice?.link?.online ? "Not shared now" : "Offline"}
            />
          )}
          {groups.map(({ device, folders }) => (
            <div key={device.id} className="flex flex-col">
              <div className="truncate px-2 pt-2 pb-1 text-xs font-medium text-muted-foreground">{device.label}</div>
              {folders.map((f) => {
                const selected = current?.deviceId === device.id && current.folderKey === f.key;
                return (
                  <Row
                    key={f.key}
                    selected={selected}
                    disabled={saving}
                    onSelect={() =>
                      selected ? setOpen(false) : void choose({ deviceId: device.id, folderKey: f.key })
                    }
                    title={f.name}
                    detail={f.path}
                    note={f.readOnly ? "Read only" : undefined}
                  />
                );
              })}
            </div>
          ))}
          {nothing && <p className="px-2 py-3 text-sm text-muted-foreground">No folders match.</p>}
        </div>
        {error && (
          <p role="alert" className="px-2 text-sm text-destructive">
            {error}
          </p>
        )}
      </PopoverContent>
    </Popover>
  );
}
