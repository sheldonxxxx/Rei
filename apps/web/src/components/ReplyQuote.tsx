import type { MessageReference } from "@rei/protocol";
import { cn } from "@/lib/utils.ts";
import { IconButton } from "./IconButton.tsx";

interface Props {
  reference: MessageReference;
  author: string;
  variant: "bubble" | "composer";
  onJump?: ((messageId: string) => void) | undefined;
  onClear?: (() => void) | undefined;
  className?: string | undefined;
}

/**
 * Compact quoted message block used both inside user bubbles (pointing to an
 * earlier message) and at the top of the composer while drafting a reply.
 */
export function ReplyQuote({ reference, author, variant, onJump, onClear, className }: Props) {
  const preview = reference.preview || "Message";
  const body = (
    <>
      <span aria-hidden="true" className="w-0.5 shrink-0 self-stretch rounded-full bg-primary" />
      <span className="min-w-0 flex-1 text-left">
        <span className="block truncate text-xs font-semibold text-foreground/85">
          {variant === "composer" ? `Replying to ${author}` : author}
        </span>
        <span
          className={cn(
            "block text-xs text-muted-foreground [overflow-wrap:anywhere]",
            variant === "composer" ? "truncate" : "line-clamp-2",
          )}
        >
          {preview}
        </span>
      </span>
    </>
  );

  if (variant === "composer") {
    return (
      <div
        className={cn(
          "reply-quote-composer flex min-w-0 items-center gap-1.5 rounded-2xl bg-muted/70 py-1.5 pl-2.5 pr-1",
          className,
        )}
      >
        {onJump ? (
          <button
            type="button"
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-2xl border-0 bg-transparent p-0 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
            aria-label={`Jump to referenced message from ${author}`}
            onClick={() => onJump(reference.messageId)}
          >
            {body}
          </button>
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-2">{body}</div>
        )}
        {onClear && (
          <IconButton icon="close" label="Cancel reply" className="shrink-0 text-muted-foreground" onClick={onClear} />
        )}
      </div>
    );
  }

  const bubbleClass = cn(
    "reply-quote mb-2 flex w-full min-w-0 items-center gap-2 rounded-2xl bg-background/60 px-2.5 py-1.5 text-left",
    onJump &&
      "cursor-pointer border-0 transition-colors hover:bg-background/80 outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
    className,
  );
  if (onJump) {
    return (
      <button
        type="button"
        className={bubbleClass}
        aria-label={`Jump to referenced message from ${author}`}
        onClick={() => onJump(reference.messageId)}
      >
        {body}
      </button>
    );
  }
  return <div className={bubbleClass}>{body}</div>;
}
