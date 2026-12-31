import type { ReactNode } from "react";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

// Settings forms report whether they hold edits the server does not have yet. The Settings window reads the
// combined answer to ask before it closes or switches section, and to warn before the page unloads.

interface UnsavedState {
  anyDirty: boolean;
  report: (id: string, dirty: boolean) => void;
}

const UnsavedContext = createContext<UnsavedState>({ anyDirty: false, report: () => {} });

/** Holds the set of forms that currently have unsaved edits. */
export function UnsavedChangesProvider({ children }: { children: ReactNode }) {
  const [dirtyIds, setDirtyIds] = useState<ReadonlySet<string>>(() => new Set());
  const report = useCallback((id: string, dirty: boolean) => {
    setDirtyIds((previous) => {
      if (previous.has(id) === dirty) return previous;
      const next = new Set(previous);
      if (dirty) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);
  const anyDirty = dirtyIds.size > 0;

  useEffect(() => {
    if (!anyDirty) return;
    // The browser shows its own generic prompt; the page only has to ask for it.
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [anyDirty]);

  const value = useMemo(() => ({ anyDirty, report }), [anyDirty, report]);
  return <UnsavedContext.Provider value={value}>{children}</UnsavedContext.Provider>;
}

/** True while any form under the provider has unsaved edits. */
export function useAnyUnsaved(): boolean {
  return useContext(UnsavedContext).anyDirty;
}

/** Reports this form's dirty state to the nearest provider, and clears it when the form unmounts. */
export function useReportUnsaved(dirty: boolean): void {
  const { report } = useContext(UnsavedContext);
  const id = useId();
  useEffect(() => {
    report(id, dirty);
  }, [report, id, dirty]);
  useEffect(() => () => report(id, false), [report, id]);
}

/**
 * Whether `value` differs from the last saved snapshot. Call `markSaved` with the same shape whenever the server
 * has the values (after loading them and after a save). Nothing is dirty until the first snapshot is taken; a form that
 * starts empty instead of loading gives its first values as `initial`.
 */
export function useDirtyBaseline(
  value: unknown,
  initial?: unknown,
): { dirty: boolean; markSaved: (saved: unknown) => void } {
  const [baseline, setBaseline] = useState<string | null>(() =>
    initial === undefined ? null : JSON.stringify(initial),
  );
  const markSaved = useCallback((saved: unknown) => setBaseline(JSON.stringify(saved)), []);
  return { dirty: baseline !== null && baseline !== JSON.stringify(value), markSaved };
}

type Ask = (leave: () => void) => void;
/** The open windows that hold unsaved edits, the topmost last. */
const asking: Ask[] = [];

/** While `active`, whatever leaves through `leaveSafely` goes to `ask` first, which runs it once the user agrees. */
export function useAskBeforeLeaving(active: boolean, ask: Ask): void {
  const latest = useRef(ask);
  useLayoutEffect(() => {
    latest.current = ask;
  });
  useEffect(() => {
    if (!active) return;
    const mine: Ask = (leave) => latest.current(leave);
    asking.push(mine);
    return () => {
      asking.splice(asking.indexOf(mine), 1);
    };
  }, [active]);
}

/** Runs `leave` (going back to a list, another tab, a notification's chat), asking first while a form has unsaved edits. */
export function leaveSafely(leave: () => void): void {
  const ask = asking.at(-1);
  if (ask) ask(leave);
  else leave();
}
