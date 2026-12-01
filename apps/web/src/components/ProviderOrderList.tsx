import { cn } from "cn";
import { type ReactNode, useState } from "react";
import { Badge } from "@/components/primitives/badge.tsx";
import { Button } from "@/components/primitives/button.tsx";
import { Switch } from "@/components/primitives/switch.tsx";
import { Icon } from "./Icon.tsx";
import { Tip } from "./Tip.tsx";

type ProviderRow<Id extends string> = {
  id: Id;
  name: string;
  enabled: boolean;
  configured: boolean;
  status: string;
  configuration?: {
    open: boolean;
    controls: string;
    toggle(): void;
    fields: ReactNode;
  };
};

export function ProviderOrderList<Id extends string>({
  label,
  rows,
  firstReady,
  busy,
  move,
  setEnabled,
}: {
  label: string;
  rows: ProviderRow<Id>[];
  firstReady?: Id | undefined;
  busy: boolean;
  move(id: Id, destination: number): void;
  setEnabled(id: Id, enabled: boolean): void;
}) {
  const [dragged, setDragged] = useState<Id | null>(null);
  return (
    <ol aria-label={label} className="m-0 flex list-none flex-col divide-y rounded-2xl border px-3">
      {rows.map(({ id, name, enabled, configured, status, configuration }, index) => (
        <li
          key={id}
          aria-label={name}
          onDragOver={(event) => {
            if (dragged && !busy) event.preventDefault();
          }}
          onDrop={(event) => {
            if (!dragged || busy) return;
            event.preventDefault();
            move(dragged, index);
            setDragged(null);
          }}
          className="min-w-0 py-3"
        >
          <div className="flex items-center gap-2">
            <Tip label={`Drag ${name} to reorder`}>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={`Drag ${name} to reorder`}
                draggable={!busy}
                disabled={busy}
                onDragStart={(event) => {
                  setDragged(id);
                  event.dataTransfer.effectAllowed = "move";
                  event.dataTransfer.setData("text/plain", id);
                }}
                onDragEnd={() => setDragged(null)}
                onKeyDown={(event) => {
                  if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
                  event.preventDefault();
                  move(id, index + (event.key === "ArrowUp" ? -1 : 1));
                }}
              >
                <Icon name="grip" size={14} />
              </Button>
            </Tip>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className={cn("text-sm font-medium", !configured && "text-muted-foreground")}>{name}</span>
                {enabled && id === firstReady && <Badge variant="secondary">First available</Badge>}
              </div>
              <span className="text-xs text-muted-foreground">{status}</span>
            </div>
            <Switch
              size="sm"
              aria-label={`Enable ${name}`}
              checked={enabled}
              disabled={busy}
              onCheckedChange={(checked) => setEnabled(id, checked)}
            />
            <div className="grid shrink-0 grid-cols-[repeat(3,2rem)] items-center">
              {(["up", "down"] as const).map((direction) => {
                const target = index + (direction === "up" ? -1 : 1);
                const buttonLabel = `Move ${name} ${direction}`;
                return (
                  <Tip key={direction} label={buttonLabel}>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label={buttonLabel}
                      disabled={busy || !rows[target]}
                      onClick={() => move(id, target)}
                    >
                      <Icon name={direction} size={14} />
                    </Button>
                  </Tip>
                );
              })}
              {configuration && (
                <Tip label={`Configure ${name}`}>
                  <Button
                    type="button"
                    variant={configuration.open ? "secondary" : "ghost"}
                    size="icon-sm"
                    aria-label={`Configure ${name}`}
                    aria-expanded={configuration.open}
                    aria-controls={configuration.open ? configuration.controls : undefined}
                    disabled={busy}
                    onClick={configuration.toggle}
                  >
                    <Icon name="settings" size={14} />
                  </Button>
                </Tip>
              )}
            </div>
          </div>
          {configuration?.open && configuration.fields}
        </li>
      ))}
    </ol>
  );
}
