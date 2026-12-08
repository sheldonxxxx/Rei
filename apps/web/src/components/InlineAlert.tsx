import { cn } from "cn";
import type { ReactNode } from "react";
import { Button } from "@/components/primitives/button.tsx";
import { Icon } from "./Icon.tsx";

/**
 * Shared inline alert banner (`error` or `attention`), with an optional `"Try again"` button or custom trailing action.
 */
export function InlineAlert({
  tone = "error",
  children,
  onRetry,
  retryLabel = "Try again",
  action,
  icon,
  id,
  className,
}: {
  tone?: "error" | "attention";
  children: ReactNode;
  onRetry?: () => void;
  retryLabel?: string;
  action?: ReactNode;
  icon?: boolean;
  id?: string;
  className?: string;
}) {
  const showIcon = icon ?? tone === "attention";
  return (
    <div
      id={id}
      role={tone === "error" ? "alert" : "status"}
      className={cn(
        "m-0 flex flex-wrap items-center justify-between gap-2 rounded-2xl px-3.5 py-2.5 text-sm [overflow-wrap:anywhere]",
        tone === "error" ? "bg-destructive/10 text-destructive" : "bg-attention-soft text-attention-text",
        className,
      )}
    >
      <span className="flex min-w-0 flex-1 items-start gap-2">
        {showIcon && <Icon name="alert" className="mt-0.5 shrink-0" />}
        <span className="min-w-0 flex-1">{children}</span>
      </span>
      {onRetry && (
        <Button type="button" variant="ghost" size="sm" onClick={onRetry}>
          {retryLabel}
        </Button>
      )}
      {action}
    </div>
  );
}
