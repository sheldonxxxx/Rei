import type { EmbeddingFailure } from "@rei/protocol";
import { cn } from "cn";
import { useEffect, useState } from "react";
import type { Api } from "../api/client.ts";
import { formatWhen } from "../lib/time.ts";
import { InlineAlert } from "./InlineAlert.tsx";

/** One failed call may be a blip; the app-wide warning waits for a second. */
const WARN_AFTER = 2;

/** What the embedding provider is failing with, refetched whenever the index changes. */
export function useEmbeddingFailure(api: Pick<Api, "getIndexStatus">, rev: number): EmbeddingFailure | null {
  const [failing, setFailing] = useState<EmbeddingFailure | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: rev is the stream's refresh signal; a change refetches.
  useEffect(() => {
    let cancelled = false;
    Promise.resolve()
      .then(() => api.getIndexStatus())
      .then((r) => !cancelled && setFailing(r.index.failing ?? null))
      .catch(() => {}); // the warning stays as it was
    return () => {
      cancelled = true;
    };
  }, [api, rev]);
  return failing;
}

const linkClass = "shrink-0 text-sm underline underline-offset-4";

/** The app-wide warning, where it is seen without looking for it. */
export function EmbeddingBanner({ failing, className }: { failing: EmbeddingFailure | null; className?: string }) {
  if (!failing || failing.failures < WARN_AFTER) return null;
  return (
    <InlineAlert
      tone="attention"
      className={cn("embedding-banner", className)}
      action={
        <a className={linkClass} href="/settings/memory">
          Details
        </a>
      }
    >
      Meaning search is failing. {failing.error} Keyword search still works.
    </InlineAlert>
  );
}

/** The full account of the failure, on the Memory page. */
export function EmbeddingStatus({ failing }: { failing: EmbeddingFailure }) {
  return (
    <InlineAlert tone="attention" className="embedding-status items-start">
      <strong className="block font-semibold">Meaning search is failing</strong>
      <span className="block">{failing.error}</span>
      <span className="block">
        Since {formatWhen(failing.since)} · {failing.failures.toLocaleString("en-US")} failed{" "}
        {failing.failures === 1 ? "call" : "calls"}
      </span>
      <span className="block">
        Meaning search over chats and Knowledge is off or out of date; keyword search still works. This clears by itself
        once embedding succeeds again.{" "}
        <a className="underline underline-offset-4" href="/settings/providers/embedding">
          Check the embedding provider
        </a>
      </span>
    </InlineAlert>
  );
}
