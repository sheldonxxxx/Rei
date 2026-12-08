import type { ReactNode } from "react";
import { BackButton } from "./BackButton.tsx";

interface Props {
  /** The section's name: its heading and its name for assistive tech. */
  title: ReactNode;
  titleLabel?: string;
  /** Detail views only: a back button beside the heading ("Back to <list>"). Omit on a list. */
  backLabel?: string;
  onBack?: (() => void) | undefined;
  /** At the right of the heading. */
  actions?: ReactNode;
  className?: string;
  children: ReactNode;
}

/** The frame the Settings sections share, inside the Settings window: a heading (with Back on a detail view), then the content. */
export function PageShell({ title, titleLabel, backLabel = "Back", onBack, actions, className = "", children }: Props) {
  return (
    <section
      className={`page flex min-w-0 flex-col gap-5 ${className}`.trim()}
      aria-label={titleLabel ?? (typeof title === "string" ? title : undefined)}
    >
      <header className="page-head flex flex-wrap items-center gap-2">
        {onBack && <BackButton label={backLabel} onClick={onBack} className="-ml-1.5 text-muted-foreground" />}
        <h3 className="m-0 mr-auto min-w-0 text-xl font-semibold tracking-tight">{title}</h3>
        {actions && <div className="flex flex-wrap items-center gap-1.5">{actions}</div>}
      </header>
      <div className="page-col flex min-w-0 flex-col gap-6">{children}</div>
    </section>
  );
}
