import type { SessionUsageResponse, UsagePurpose, UsageTotals } from "@rei/protocol";
import { useEffect, useState } from "react";
import type { Api } from "../../api/client.ts";
import { cacheHitLabel, formatTokenCount, number } from "../usage-shared.tsx";
import { FACTS, NOTE, QUIET, SECTION } from "./factStyles.ts";

const PURPOSE: Record<UsagePurpose, string> = {
  chat: "Chat",
  memory: "Memory maintenance",
  title: "Titles",
  agent_task: "Agent tasks",
  other: "Other",
};

/** One line of a breakdown: what it is, then the tokens in, cached and out, and the calls behind them. */
function Line({ label, usage }: { label: string; usage: UsageTotals }) {
  const t = usage.tokens;
  return (
    <li className="flex flex-col gap-0.5 border-b py-1.5 last:border-b-0">
      <span className="min-w-0 break-words text-sm">{label}</span>
      <span className="text-xs tabular-nums text-muted-foreground">
        {formatTokenCount(t.inputTotal)} in · {formatTokenCount(t.inputCached)} cached ·{" "}
        {formatTokenCount(t.outputTotal)} out · {number(usage.modelCalls)} {usage.modelCalls === 1 ? "call" : "calls"}
      </span>
    </li>
  );
}

/**
 * What this chat cost in tokens, from the model calls Rei recorded for it: the totals, then by purpose and by model.
 * Loads when the Session tab opens and again whenever the chat gains a run.
 */
export function SessionTokenUsage({ api, sessionId, runCount }: { api: Api; sessionId: string; runCount: number }) {
  const [usage, setUsage] = useState<SessionUsageResponse | null>(null);
  const [failed, setFailed] = useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `runCount` reloads the figures when a run is added; the request does not read it.
  useEffect(() => {
    if (typeof api.getSessionUsage !== "function") return;
    let current = true;
    setFailed(false);
    api.getSessionUsage(sessionId).then(
      (r) => {
        if (current) setUsage(r);
      },
      () => {
        if (current) setFailed(true);
      },
    );
    return () => {
      current = false;
    };
  }, [api, sessionId, runCount]);

  if (typeof api.getSessionUsage !== "function") return null;
  const header = <div className={SECTION}>Token usage</div>;
  if (failed) {
    return (
      <>
        {header}
        <p className={QUIET}>Could not load token usage.</p>
      </>
    );
  }
  if (!usage) {
    return (
      <>
        {header}
        <p className={QUIET} role="status">
          Loading…
        </p>
      </>
    );
  }
  const { summary } = usage;
  if (!summary.modelCalls) {
    return (
      <>
        {header}
        <p className={QUIET}>No model calls recorded for this chat yet.</p>
      </>
    );
  }
  const t = summary.tokens;
  const rows: [string, string][] = [
    ["Input", formatTokenCount(t.inputTotal)],
    ["Cached input", formatTokenCount(t.inputCached)],
    ["Uncached input", formatTokenCount(t.inputUncached)],
    ["Output", formatTokenCount(t.outputTotal)],
    ["Total processed", formatTokenCount(t.totalProcessed)],
    ["Cache hit", cacheHitLabel(summary.cacheHitPercent)],
    ["Model calls", number(summary.modelCalls)],
  ];
  return (
    <section aria-label="Token usage" className="flex flex-col gap-1.5">
      {header}
      <dl className={FACTS}>
        {rows.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd className="tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
      {summary.callsUnreported > 0 && (
        <p className={NOTE}>
          {number(summary.callsUnreported)} {summary.callsUnreported === 1 ? "call" : "calls"} without a reliable token
          report; totals count only the reliable ones.
        </p>
      )}
      {usage.byPurpose.length > 1 && (
        <>
          <div className={SECTION}>By purpose</div>
          <ul className="m-0 list-none p-0">
            {usage.byPurpose.map((p) => (
              <Line key={p.purpose} label={PURPOSE[p.purpose]} usage={p.usage} />
            ))}
          </ul>
        </>
      )}
      <div className={SECTION}>By model</div>
      <ul className="m-0 list-none p-0">
        {usage.byModel.map((m) => (
          <Line key={`${m.provider}/${m.model}`} label={`${m.providerName} / ${m.model}`} usage={m.usage} />
        ))}
      </ul>
      <p className={NOTE}>Counted from this chat's recorded model calls, so it stops growing if the chat is deleted.</p>
    </section>
  );
}
