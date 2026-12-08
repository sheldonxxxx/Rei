import { cn } from "cn";
import type { ReactNode } from "react";
import { Button } from "@/components/primitives/button.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/primitives/popover.tsx";
import { Icon } from "./Icon.tsx";
import { IconButton } from "./IconButton.tsx";

export interface FilterChip {
  key: string;
  label: string;
  onRemove: () => void;
}

/** Standard filter popover trigger with an active dot indicator and matching `IconButton` tooltip. */
export function FilterButton({
  active = false,
  label = "Filters",
  align = "end",
  contentClassName,
  children,
}: {
  active?: boolean;
  label?: string;
  align?: "start" | "center" | "end";
  contentClassName?: string;
  children: ReactNode;
}) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <IconButton icon="filter" label={label} variant={active ? "secondary" : "ghost"} className="relative">
          {active && (
            <span aria-hidden="true" className="absolute top-1.5 right-1.5 size-1.5 rounded-full bg-primary" />
          )}
        </IconButton>
      </PopoverTrigger>
      <PopoverContent align={align} className={cn("w-64 gap-3", contentClassName)}>
        {children}
      </PopoverContent>
    </Popover>
  );
}

/** Removable active filter pills rendered alongside or below a search/filter toolbar. */
export function FilterChips({
  chips,
  onClearAll,
  showClearAll,
  className,
}: {
  chips: FilterChip[];
  onClearAll?: () => void;
  showClearAll?: boolean;
  className?: string;
}) {
  if (chips.length === 0) return null;
  const displayClearAll = Boolean(onClearAll) && (showClearAll ?? chips.length > 1);
  return (
    <div className={cn("flex flex-wrap items-center gap-1.5", className)}>
      {chips.map((chip) => (
        <Button
          key={chip.key}
          type="button"
          variant="secondary"
          size="xs"
          className="gap-1 rounded-full"
          aria-label={`Remove ${chip.label} filter`}
          onClick={chip.onRemove}
        >
          {chip.label}
          <Icon name="close" data-icon="inline-end" />
        </Button>
      ))}
      {displayClearAll && (
        <Button type="button" variant="ghost" size="xs" onClick={onClearAll}>
          Clear all
        </Button>
      )}
    </div>
  );
}
