import { cn } from "cn";
import type * as React from "react";

/** Shared interactive row/card button with standard focus ring, hover surface, and disabled state. */
export function RowButton({ className, type = "button", ...props }: React.ComponentProps<"button">) {
  return (
    <button
      type={type}
      className={cn(
        "cursor-pointer text-left outline-none transition-colors hover:bg-muted/60 focus-visible:ring-3 focus-visible:ring-ring/30 disabled:pointer-events-none disabled:cursor-default disabled:opacity-50",
        className,
      )}
      {...props}
    />
  );
}
