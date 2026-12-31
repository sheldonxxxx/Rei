import { cn } from "cn";
import type * as React from "react";
import type { ReactNode } from "react";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/primitives/alert-dialog.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/primitives/dialog.tsx";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/primitives/sheet.tsx";
import { isImeKey } from "../lib/ime.ts";
import { useMediaQuery } from "../lib/route.ts";
import { IconButton } from "./IconButton.tsx";

const FOCUSABLE =
  'input:not([disabled]):not([type="hidden"]), textarea:not([disabled]), select:not([disabled]), button:not([disabled]):not([data-modal-close]), a[href], [tabindex]:not([tabindex="-1"])';

/** Focus the first body/footer interactive control instead of the header Close button so opening never pops the Close tooltip. */
function defaultOpenAutoFocus(event: Event) {
  const container = event.target instanceof HTMLElement ? event.target : null;
  if (!container) return;
  event.preventDefault();
  const target =
    container.querySelector<HTMLElement>("[autofocus]:not([disabled])") ??
    Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE)).find((el) => !el.closest("[data-modal-close]")) ??
    container;
  target.focus();
}

export interface ModalProps {
  open?: boolean;
  onClose: () => void;
  title: ReactNode;
  srTitle?: boolean;
  description?: ReactNode;
  nav?: ReactNode;
  navLabel?: string;
  mobileNav?: ReactNode;
  mobileBack?: ReactNode;
  headerExtra?: ReactNode;
  customHeader?: ReactNode;
  footer?: ReactNode;
  variant?: "default" | "viewer";
  busy?: boolean;
  closeLabel?: string;
  closeClassName?: string;
  wide?: boolean;
  contentRef?: React.Ref<HTMLDivElement>;
  bodyRef?: React.Ref<HTMLDivElement>;
  fallbackFocus?: React.RefObject<HTMLElement | null>;
  onOpenAutoFocus?: (event: Event) => void;
  onCloseAutoFocus?: (event: Event) => void;
  onEscapeKeyDown?: (event: KeyboardEvent) => void;
  onClickCapture?: React.MouseEventHandler<HTMLDivElement>;
  className?: string;
  bodyClassName?: string;
  children: ReactNode;
}

/**
 * Unified wide application window (`Modal`).
 *
 * - Wide viewports (`>=768px`): fixed `min(60rem,92vw) x min(46rem,88dvh)` dialog with optional left `nav` rail,
 *   scrollable content (or full-bleed `viewer` body), top-right Close button with `"Close · Esc"` tip, and divider footer.
 * - Phone viewports (`<768px`): full-height bottom `Sheet` with header bar (optional `mobileBack`, centred title, Close).
 * - Setting `busy` blocks Escape, backdrop dismissal, and the Close button everywhere.
 */
export function Modal({
  open = true,
  onClose,
  title,
  srTitle = false,
  description,
  nav,
  navLabel,
  mobileNav,
  mobileBack,
  headerExtra,
  customHeader,
  footer,
  variant = "default",
  busy = false,
  closeLabel = "Close",
  closeClassName,
  wide: wideOverride,
  contentRef,
  bodyRef,
  fallbackFocus,
  onOpenAutoFocus,
  onCloseAutoFocus,
  onEscapeKeyDown,
  onClickCapture,
  className,
  bodyClassName,
  children,
}: ModalProps) {
  const mediaWide = useMediaQuery("(min-width: 768px)");
  const wide = wideOverride ?? mediaWide;

  const closeButton = (
    <IconButton
      icon="close"
      label={closeLabel}
      tooltip="Close"
      shortcut="Esc"
      disabled={busy}
      data-modal-close=""
      className={cn("text-muted-foreground", closeClassName)}
      onClick={() => !busy && onClose()}
    />
  );

  const handleOpenChange = (next: boolean) => {
    if (!next && !busy) onClose();
  };

  const handleEscape = (event: KeyboardEvent) => {
    // An Escape that closes an input method's candidate list is not meant for the window.
    if (busy || isImeKey(event)) {
      event.preventDefault();
      return;
    }
    onEscapeKeyDown?.(event);
  };

  const handleInteractOutside = (event: Event) => {
    if (busy) event.preventDefault();
  };

  const resolvedOpenAutoFocus = onOpenAutoFocus ?? defaultOpenAutoFocus;

  if (wide) {
    return (
      <Dialog open={open} onOpenChange={handleOpenChange}>
        <DialogContent
          ref={contentRef}
          showCloseButton={false}
          fallbackFocus={fallbackFocus}
          {...(!description ? { "aria-describedby": undefined } : {})}
          onOpenAutoFocus={resolvedOpenAutoFocus}
          onCloseAutoFocus={onCloseAutoFocus}
          onEscapeKeyDown={handleEscape}
          onPointerDownOutside={handleInteractOutside}
          onInteractOutside={handleInteractOutside}
          onClickCapture={onClickCapture}
          className={cn(
            "h-[min(46rem,88dvh)] max-h-[88dvh] gap-0 overflow-hidden overscroll-contain p-0 md:max-w-[min(60rem,92vw)]",
            nav ? "grid grid-cols-[12rem_minmax(0,1fr)]" : "flex flex-col",
            className,
          )}
        >
          {nav ? (
            <>
              <nav
                className="settings-nav flex min-h-0 flex-col gap-5 overflow-y-auto overscroll-contain border-r bg-sidebar px-3 py-6"
                aria-label={navLabel}
              >
                <DialogTitle className={cn("truncate px-3 text-lg", srTitle && "sr-only")}>{title}</DialogTitle>
                {description && <DialogDescription className="px-3">{description}</DialogDescription>}
                {nav}
              </nav>
              <div className="flex min-h-0 min-w-0 flex-col">
                <div
                  ref={bodyRef}
                  className={cn(
                    variant === "viewer"
                      ? "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
                      : "settings-body min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain p-8 pt-10 [scrollbar-gutter:stable]",
                    bodyClassName,
                  )}
                >
                  {children}
                </div>
                {footer && (
                  <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t bg-popover px-8 py-4">
                    {footer}
                  </div>
                )}
              </div>
              <div className="absolute top-3 right-3 z-10">{closeButton}</div>
            </>
          ) : (
            <>
              {customHeader ? (
                <>
                  {srTitle && <DialogTitle className="sr-only">{title}</DialogTitle>}
                  {customHeader}
                </>
              ) : (
                <header className="flex min-h-14 shrink-0 items-center gap-3 border-b px-6 py-3.5">
                  <div className="min-w-0 flex-1">
                    <DialogTitle className={cn("truncate text-base", srTitle && "sr-only")}>{title}</DialogTitle>
                    {description && <DialogDescription className="mt-0.5">{description}</DialogDescription>}
                  </div>
                  {headerExtra}
                  {closeButton}
                </header>
              )}
              <div
                ref={bodyRef}
                className={cn(
                  variant === "viewer"
                    ? "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
                    : "min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain p-6",
                  bodyClassName,
                )}
              >
                {children}
              </div>
              {footer && (
                <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t bg-popover px-6 py-4">
                  {footer}
                </div>
              )}
            </>
          )}
        </DialogContent>
      </Dialog>
    );
  }

  return (
    <Sheet open={open} onOpenChange={handleOpenChange}>
      <SheetContent
        ref={contentRef}
        side="bottom"
        showCloseButton={false}
        aria-modal="true"
        {...(!description ? { "aria-describedby": undefined } : {})}
        onOpenAutoFocus={resolvedOpenAutoFocus}
        onCloseAutoFocus={onCloseAutoFocus}
        onEscapeKeyDown={handleEscape}
        onPointerDownOutside={handleInteractOutside}
        onInteractOutside={handleInteractOutside}
        onClickCapture={onClickCapture}
        className={cn(
          "sheet inset-0 flex h-dvh w-full flex-col border-0 pt-[var(--safe-t)] data-[side=bottom]:h-dvh",
          className,
        )}
      >
        {customHeader ? (
          <>
            {srTitle && <SheetTitle className="sr-only">{title}</SheetTitle>}
            {customHeader}
          </>
        ) : (
          <header className="settings-head flex min-h-14 shrink-0 items-center gap-2 border-b px-3 py-2">
            {mobileBack ?? <span className="w-8 shrink-0" aria-hidden="true" />}
            <div className="min-w-0 flex-1 text-center">
              <SheetTitle className={cn("truncate", srTitle && "sr-only")}>{title}</SheetTitle>
              {description && <SheetDescription className="truncate text-xs">{description}</SheetDescription>}
            </div>
            {headerExtra}
            {closeButton}
          </header>
        )}
        {mobileNav}
        <div
          ref={bodyRef}
          className={cn(
            variant === "viewer"
              ? "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
              : cn(
                  "settings-body min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain px-5 pt-6",
                  footer ? "pb-6" : "pb-[calc(2rem+var(--safe-b))]",
                ),
            bodyClassName,
          )}
        >
          {children}
        </div>
        {footer && (
          <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t bg-popover px-5 pt-3 pb-[calc(1rem+var(--safe-b))] [&>button]:flex-1">
            {footer}
          </div>
        )}
      </SheetContent>
    </Sheet>
  );
}

export interface CompactModalProps {
  open?: boolean;
  onClose: () => void;
  title: ReactNode;
  description?: ReactNode;
  footer?: ReactNode;
  busy?: boolean;
  closeLabel?: string;
  showClose?: boolean;
  alert?: boolean;
  contentRef?: React.Ref<HTMLDivElement>;
  fallbackFocus?: React.RefObject<HTMLElement | null>;
  onOpenAutoFocus?: (event: Event) => void;
  onCloseAutoFocus?: (event: Event) => void;
  onEscapeKeyDown?: (event: KeyboardEvent) => void;
  className?: string;
  children?: ReactNode;
}

/**
 * Compact modal (`md:max-w-md` wide / bottom sheet on phone) for confirmations, short alerts, and one-field prompts.
 */
export function CompactModal({
  open = true,
  onClose,
  title,
  description,
  footer,
  busy = false,
  closeLabel = "Close",
  showClose = true,
  alert = false,
  contentRef,
  fallbackFocus,
  onOpenAutoFocus,
  onCloseAutoFocus,
  onEscapeKeyDown,
  className,
  children,
}: CompactModalProps) {
  const closeButton = showClose ? (
    <IconButton
      icon="close"
      label={closeLabel}
      tooltip="Close"
      shortcut="Esc"
      disabled={busy}
      data-modal-close=""
      className="shrink-0 text-muted-foreground"
      onClick={() => !busy && onClose()}
    />
  ) : null;

  const handleOpenChange = (next: boolean) => {
    if (!next && !busy) onClose();
  };

  const handleEscape = (event: KeyboardEvent) => {
    // An Escape that closes an input method's candidate list is not meant for the window.
    if (busy || isImeKey(event)) {
      event.preventDefault();
      return;
    }
    onEscapeKeyDown?.(event);
  };

  const handleInteractOutside = (event: Event) => {
    if (busy) event.preventDefault();
  };

  if (alert) {
    return (
      <AlertDialog open={open} onOpenChange={handleOpenChange}>
        <AlertDialogContent
          ref={contentRef}
          onOpenAutoFocus={onOpenAutoFocus}
          onCloseAutoFocus={onCloseAutoFocus}
          onEscapeKeyDown={handleEscape}
          className={cn("gap-4", className)}
        >
          <div className="flex items-start justify-between gap-3">
            <AlertDialogHeader className="min-w-0 flex-1 place-items-start text-left">
              <AlertDialogTitle>{title}</AlertDialogTitle>
              {description && (
                <AlertDialogDescription asChild>
                  <div className="flex flex-col gap-2 text-pretty [overflow-wrap:anywhere] [&_p]:m-0">
                    {description}
                  </div>
                </AlertDialogDescription>
              )}
            </AlertDialogHeader>
            {closeButton}
          </div>
          {children}
          {footer && <AlertDialogFooter className="border-t pt-4">{footer}</AlertDialogFooter>}
        </AlertDialogContent>
      </AlertDialog>
    );
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        ref={contentRef}
        size="default"
        showCloseButton={false}
        fallbackFocus={fallbackFocus}
        {...(!description ? { "aria-describedby": undefined } : {})}
        onOpenAutoFocus={onOpenAutoFocus ?? defaultOpenAutoFocus}
        onCloseAutoFocus={onCloseAutoFocus}
        onEscapeKeyDown={handleEscape}
        onPointerDownOutside={handleInteractOutside}
        onInteractOutside={handleInteractOutside}
        className={cn("gap-4", className)}
      >
        <div className="flex items-start justify-between gap-3">
          <DialogHeader className="min-w-0 flex-1">
            <DialogTitle>{title}</DialogTitle>
            {description && (
              <DialogDescription asChild>
                <div className="flex flex-col gap-2 text-pretty [overflow-wrap:anywhere] [&_p]:m-0">{description}</div>
              </DialogDescription>
            )}
          </DialogHeader>
          {closeButton}
        </div>
        {children}
        {footer && <DialogFooter className="border-t pt-4">{footer}</DialogFooter>}
      </DialogContent>
    </Dialog>
  );
}
