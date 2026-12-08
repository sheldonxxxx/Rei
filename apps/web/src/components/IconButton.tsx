import { cn } from "cn";
import type * as React from "react";
import type { ReactNode } from "react";
import { Button } from "@/components/primitives/button.tsx";
import { Icon, type IconName } from "./Icon.tsx";
import { Tip } from "./Tip.tsx";

export interface IconButtonProps
  extends Omit<React.ComponentProps<typeof Button>, "children" | "asChild" | "size" | "variant"> {
  /** Required accessible name (`aria-label`) and fallback tooltip text. */
  label: string;
  /** Optional shorter tooltip text when `label` needs extra context for screen readers. */
  tooltip?: string;
  /** Icon glyph name from `components/Icon.tsx`. */
  icon: IconName;
  /** Optional keyboard shortcut shown inside the tooltip. */
  shortcut?: string;
  /** Tooltip placement side. */
  tipSide?: "top" | "right" | "bottom" | "left";
  /** Toggle state (`aria-pressed`); defaults variant to `"secondary"` when true, `"ghost"` when false/unset. */
  pressed?: boolean;
  /** Controlled expanded state (`aria-expanded`), only applied when explicitly provided. */
  expanded?: boolean;
  /** Render as a link (`<a>`) instead of a `<button>`. */
  href?: string;
  /** Optional download attribute when `href` is set. */
  download?: string | boolean;
  /** Icon button size (`icon-sm` adds a 44px phone tap target). */
  size?: "icon-sm" | "icon-xs" | "icon";
  /** Explicit button variant override. */
  variant?: React.ComponentProps<typeof Button>["variant"];
  /** Optional overlay elements such as an active filter indicator dot. */
  children?: ReactNode;
}

/**
 * Icon-only action button with a required accessible name (`aria-label`) and matching `Tip`.
 *
 * `Tip` wraps a `<span>` rather than the `<Button>` itself so `TooltipTrigger`'s `data-state` never overwrites
 * a parent Radix trigger's (`DropdownMenuTrigger`, `PopoverTrigger`, `ToggleGroupItem`) `data-state` on `<Button>`.
 */
export function IconButton({
  label,
  tooltip,
  icon,
  shortcut,
  tipSide,
  pressed,
  expanded,
  href,
  download,
  size = "icon-sm",
  variant,
  className,
  type = "button",
  children,
  ref,
  ...buttonProps
}: IconButtonProps) {
  const resolvedVariant = variant ?? (pressed ? "secondary" : "ghost");
  const resolvedClassName = cn(size === "icon-sm" && "max-md:size-11", className);
  const sharedProps = {
    ...buttonProps,
    ref,
    variant: resolvedVariant,
    size,
    "aria-label": label,
    ...(pressed !== undefined ? { "aria-pressed": pressed } : {}),
    ...(expanded !== undefined ? { "aria-expanded": expanded } : {}),
    className: resolvedClassName,
  };

  return (
    <Tip label={tooltip ?? label} shortcut={shortcut} side={tipSide}>
      <span className="inline-flex">
        {href !== undefined ? (
          <Button asChild {...sharedProps}>
            <a href={href} {...(download !== undefined ? { download } : {})}>
              <Icon name={icon} />
              {children}
            </a>
          </Button>
        ) : (
          <Button type={type} {...sharedProps}>
            <Icon name={icon} />
            {children}
          </Button>
        )}
      </span>
    </Tip>
  );
}
