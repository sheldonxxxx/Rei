import { cn } from "cn";
import { useEffect, useRef, useState } from "react";
import { Input } from "@/components/primitives/input.tsx";
import { isImeKey } from "../lib/ime.ts";
import { Tip } from "./Tip.tsx";

/**
 * Inline-editable heading button that swaps to an `<Input>` on click.
 * Pressing Enter or blurring commits non-empty trimmed changes; Escape cancels without saving.
 */
export function InlineEditTitle({
  value,
  onSave,
  label,
  editTip = "Click to rename",
  className,
  inputClassName,
}: {
  value: string;
  onSave: (next: string) => void | Promise<void>;
  /** Accessible name for the editing `<Input>`. */
  label: string;
  /** Tooltip shown on the clickable title button. */
  editTip?: string;
  className?: string;
  inputClassName?: string;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (editing) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [editing]);

  async function commit() {
    const trimmed = draft.trim();
    setEditing(false);
    if (!trimmed || trimmed === value) return;
    await onSave(trimmed);
  }

  if (editing) {
    return (
      <Input
        ref={inputRef}
        aria-label={label}
        className={cn("h-8 max-w-xs font-semibold", inputClassName)}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => void commit()}
        onKeyDown={(e) => {
          if (isImeKey(e)) return;
          if (e.key === "Enter") void commit();
          if (e.key === "Escape") {
            setDraft(value);
            setEditing(false);
          }
        }}
      />
    );
  }

  return (
    <Tip label={editTip}>
      <button
        type="button"
        className={cn(
          "min-w-0 truncate rounded-2xl px-2 py-0.5 text-left text-base font-semibold outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/30",
          className,
        )}
        onClick={() => {
          setDraft(value);
          setEditing(true);
        }}
      >
        {value}
      </button>
    </Tip>
  );
}
