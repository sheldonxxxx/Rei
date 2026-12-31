import { leaveSafely } from "../lib/unsaved.tsx";
import { IconButton } from "./IconButton.tsx";

/**
 * Standard back navigation icon button (`icon-sm`, 44px on phones, matching tooltip and accessible name). It asks first
 * while a form in the window has unsaved edits.
 */
export function BackButton({
  label = "Back",
  href,
  onClick,
  className,
}: {
  label?: string;
  href?: string;
  onClick?: () => void;
  className?: string;
}) {
  return (
    <IconButton
      icon="back"
      label={label}
      href={href}
      onClick={onClick && (() => leaveSafely(onClick))}
      className={className}
    />
  );
}
