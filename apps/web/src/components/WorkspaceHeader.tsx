import { cn } from "cn";
import type { ReactNode } from "react";

/**
 * Shared top bar for workspace screens (`Chat`, `Library`, `Knowledge`, `Spaces`, `SpaceView`, `BackgroundActivity`, Trash).
 * Keeps padding, border, title sizing, toolbar placement, and right-aligned actions consistent across every workspace.
 */
export function WorkspaceHeader({
  back,
  leading,
  title,
  meta,
  toolbar,
  actions,
  chips,
  truncateTitle,
  className,
  hidden,
  inert,
}: {
  back?: ReactNode;
  leading?: ReactNode;
  title: ReactNode;
  meta?: ReactNode;
  toolbar?: ReactNode;
  actions?: ReactNode;
  chips?: ReactNode;
  /** For a title of any length: it gives way to the actions beside it, instead of pushing them to a second row. */
  truncateTitle?: boolean;
  className?: string;
  hidden?: boolean;
  inert?: boolean;
}) {
  return (
    <header
      className={cn(
        "flex min-h-14 flex-wrap items-center gap-2 border-b bg-background px-4 py-2.5 pt-[calc(0.625rem+var(--safe-t))] max-md:px-3",
        className,
      )}
      hidden={hidden}
      inert={inert}
    >
      {/* 9rem holds the back button, the avatar and a few letters: actions wrap only when even that does not fit. */}
      <div className={cn("mr-auto flex min-w-0 items-center gap-2", truncateTitle && "flex-[1_1_9rem]")}>
        {back}
        {leading}
        {typeof title === "string" ? (
          <h1 className="m-0 min-w-0 truncate text-base font-semibold tracking-tight">{title}</h1>
        ) : (
          title
        )}
        {meta}
      </div>
      {toolbar && <div className="flex min-w-0 flex-wrap items-center gap-1.5">{toolbar}</div>}
      {actions && <div className="flex flex-wrap items-center gap-1.5">{actions}</div>}
      {chips && <div className="basis-full">{chips}</div>}
    </header>
  );
}
