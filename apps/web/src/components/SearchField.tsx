import { cn } from "cn";
import type * as React from "react";
import type { ReactNode } from "react";
import { Input } from "@/components/primitives/input.tsx";
import { isImeKey } from "../lib/ime.ts";
import { Icon } from "./Icon.tsx";
import { IconButton } from "./IconButton.tsx";

export interface SearchFieldProps extends Omit<React.ComponentProps<typeof Input>, "value" | "onChange" | "type"> {
  value: string;
  onChange: (value: string) => void;
  /** Accessible name (`aria-label`). */
  label: string;
  /** Optional dropdown/popover content rendered inside the relative search container (e.g. Knowledge results). */
  children?: ReactNode;
  wrapperClassName?: string;
  onEscape?: () => void;
}

/** Standard `h-8` search input with leading search icon, Escape-to-clear, and clear `IconButton`. */
export function SearchField({
  value,
  onChange,
  label,
  children,
  wrapperClassName,
  className,
  onKeyDown,
  onEscape,
  ...inputProps
}: SearchFieldProps) {
  return (
    <div className={cn("relative min-w-36 max-w-md flex-1", wrapperClassName)}>
      <Icon
        name="search"
        size="sm"
        className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-muted-foreground"
      />
      <Input
        type="search"
        aria-label={label}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (isImeKey(e)) {
            // The input method takes this key: Escape closes its candidate list, not the search.
          } else if (e.key === "Escape" && value !== "") {
            e.preventDefault();
            e.stopPropagation();
            onChange("");
            onEscape?.();
          } else if (e.key === "Escape") {
            onEscape?.();
          }
          onKeyDown?.(e);
        }}
        className={cn("h-8 pl-8 pr-8 text-sm [&::-webkit-search-cancel-button]:hidden", className)}
        {...inputProps}
      />
      {value !== "" && (
        <span className="absolute top-1/2 right-1 -translate-y-1/2">
          <IconButton
            icon="close"
            label="Clear search"
            size="icon-xs"
            className="text-muted-foreground"
            onClick={() => onChange("")}
          />
        </span>
      )}
      {children}
    </div>
  );
}
