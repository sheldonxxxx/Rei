import { IconButton } from "./IconButton.tsx";

/** Standard back navigation icon button (`icon-sm`, 44px on phones, matching tooltip and accessible name). */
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
  return <IconButton icon="back" label={label} href={href} onClick={onClick} className={className} />;
}
