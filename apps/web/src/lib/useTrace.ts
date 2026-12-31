import type { RunTrace } from "@rei/protocol";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Api } from "../api/client.ts";
import { describeError } from "../api/client.ts";

const DEBOUNCE_MS = 500;
/** While a run is going, its steps are fetched again this often (tool calls don't upsert messages). */
const LIVE_POLL_MS = 3_000;

export interface TraceState {
  /** Newest first. */
  runs: RunTrace[];
  loaded: boolean;
  error: string | null;
  olderError?: string | null;
  /** There are older runs than the ones loaded. */
  hasOlder: boolean;
  loadingOlder: boolean;
  loadOlder: (options?: { beforeCommit?: () => void }) => void;
  reload: () => void;
}

/** The newest page of runs, and the ones older than it: loaded on request, or pushed off the newest page by new runs. */
interface KnownRuns {
  /** Newest first, as is `older`. */
  first: RunTrace[];
  firstNext: string | null;
  older: RunTrace[];
  /** Where the next older page starts; undefined until one was loaded (`firstNext` says it then). */
  olderNext: string | null | undefined;
}
const NO_RUNS: KnownRuns = { first: [], firstNext: null, older: [], olderNext: undefined };

/** Whether a fresh newest page still touches the runs known before it, so that nothing between them is missing. */
const joins = (known: KnownRuns, newest: RunTrace[]): boolean => {
  const last = newest.at(-1)?.run.id;
  return known.first.length === 0 || known.first.some((r) => r.run.id === last);
};

/**
 * The known runs with a fresh newest page. The runs it pushed off the end of the page move to the older ones, so a reply
 * further up keeps its activity. A run missing from the middle was removed by the server and is not kept.
 */
function withNewest(known: KnownRuns, newest: RunTrace[], next: string | null): KnownRuns {
  const fresh = { first: newest, firstNext: next };
  // The page holds every run there is, or it no longer touches the ones known before.
  if (next === null || !joins(known, newest)) return { ...NO_RUNS, ...fresh };
  const last = newest.at(-1)?.run.id;
  const pushedOff = known.first.slice(known.first.findIndex((r) => r.run.id === last) + 1);
  return { ...known, ...fresh, older: pushedOff.length > 0 ? [...pushedOff, ...known.older] : known.older };
}

/**
 * The session's step summaries for chat activity and Full mode. It reloads (debounced) whenever `rev` changes, which the
 * chat bumps on message and run upserts, and every few seconds while a run is going, so no new stream events are needed.
 * Request and result payloads are fetched separately, only when the inspector opens them.
 */
export function useTrace(api: Api, sessionId: string, enabled: boolean, rev: string): TraceState {
  const [known, setKnown] = useState<KnownRuns>(NO_RUNS);
  const { first, firstNext, older, olderNext } = known;
  const [loaded, setLoaded] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [olderError, setOlderError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const gen = useRef(0);
  const loadingOlderRef = useRef(false);
  const olderGen = useRef(0);
  const knownRef = useRef(known);
  knownRef.current = known;

  useEffect(() => {
    void api;
    void sessionId;
    olderGen.current += 1;
    loadingOlderRef.current = false;
    setKnown(NO_RUNS);
    setLoaded(false);
    setError(null);
    setOlderError(null);
    setLoadingOlder(false);
  }, [api, sessionId]);

  useEffect(() => {
    if (!enabled) return;
    const mine = ++gen.current;
    clearTimeout(timer.current);
    timer.current = setTimeout(
      async () => {
        try {
          const r = await api.getTrace(sessionId);
          if (mine !== gen.current) return;
          const gap = !joins(knownRef.current, r.runs);
          if (gap) {
            // What was loaded before no longer touches the newest page: start over, and drop an older page on its way.
            olderGen.current += 1;
            loadingOlderRef.current = false;
            setLoadingOlder(false);
          }
          setKnown((k) => withNewest(k, r.runs, r.next));
          setLoaded(true);
          setError(null);
        } catch (e) {
          if (mine === gen.current) setError(describeError(e));
        }
      },
      loaded ? DEBOUNCE_MS : 0,
    );
    return () => {
      clearTimeout(timer.current);
      gen.current++;
    };
    // `loaded` only picks the first delay
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, sessionId, enabled, rev, tick]);

  const live = enabled && first.some((r) => r.run.status === "running" || r.run.status === "queued");
  useEffect(() => {
    if (!live) return;
    const id = setInterval(() => setTick((t) => t + 1), LIVE_POLL_MS);
    return () => clearInterval(id);
  }, [live]);

  const next = olderNext === undefined ? firstNext : olderNext;
  const loadOlder = useCallback(
    (options?: { beforeCommit?: () => void }) => {
      if (!next || loadingOlderRef.current) return;
      const mine = olderGen.current;
      loadingOlderRef.current = true;
      setLoadingOlder(true);
      setOlderError(null);
      api.getTrace(sessionId, next).then(
        (r) => {
          if (mine !== olderGen.current) return;
          if (typeof options?.beforeCommit === "function") options.beforeCommit();
          setKnown((k) => ({ ...k, older: [...k.older, ...r.runs], olderNext: r.next === next ? null : r.next }));
          loadingOlderRef.current = false;
          setLoadingOlder(false);
        },
        (e) => {
          if (mine !== olderGen.current) return;
          const message = describeError(e);
          setError(message);
          setOlderError(message);
          loadingOlderRef.current = false;
          setLoadingOlder(false);
        },
      );
    },
    [api, sessionId, next],
  );

  const runs = useMemo(() => {
    const seen = new Set<string>();
    return [...first, ...older].filter((r) => !seen.has(r.run.id) && seen.add(r.run.id));
  }, [first, older]);
  return {
    runs,
    loaded,
    error,
    olderError,
    hasOlder: next !== null,
    loadingOlder,
    loadOlder,
    reload: useCallback(() => setTick((t) => t + 1), []),
  };
}
