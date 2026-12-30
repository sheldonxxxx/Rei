import { estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import {
  CompactionTask,
  type ContextView,
  type ConversationId,
  defineDoc,
  LiveDoc,
  type Tx,
} from "@earendil-works/pi-durable";
import type { Ledger } from "../conversation/ledger.ts";

export const HOME_COMPACTION_FOCUS =
  "Keep a concise working summary for this ongoing chat. Preserve active topics, user decisions and constraints, " +
  "open questions, next actions, and exact identifiers needed to resume. Fold in the previous summary. " +
  'Do not record "today" or a "current date" in the summary; anchor relative dates from earlier turns ("today", "tonight", "tomorrow") to explicit YYYY-MM-DD dates. ' +
  "Omit superseded details and bulky tool output. Aim for at most 1,200 tokens.";

export const IDLE_COMPACTION_FOCUS = `${HOME_COMPACTION_FOCUS} Preserve the wording of recent human decisions and requests that fall outside the verbatim window.`;

/**
 * A crossed Home budget survives a restart while the conversation is still busy. `head` is the newest summary or reset
 * entry when the crossing was measured (0: none). A later one replaces the context that was measured.
 */
export const HomeBudgetCompactionDoc = defineDoc<{ pending?: true; head?: number }>({
  kind: "rei.home-budget-compaction",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({}),
  checkpointWhen: () => true,
});

export type IdleCompactionState = {
  checkedRun?: string;
  checkedHumanRun?: string;
};

/** One decision per quiet period, committed in the same Pi transaction as the compaction task. */
export const HomeIdleCompactionDoc = defineDoc<IdleCompactionState>({
  kind: "rei.home-idle-compaction",
  version: 3,
  // Recheck quiet periods so trigger- and report-heavy Home chats also compact once idle.
  migrate: () => ({}),
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({}),
  checkpointWhen: () => true,
});

export function latestHumanRun(ledger: Ledger): { id: string; at: number } | undefined {
  const id = ledger.order.findLast((id) => {
    const run = ledger.byId[id];
    return run?.kind === "input" && run.role === "user" && run.direct && !run.assignedBy;
  });
  return id ? { id, at: ledger.byId[id]!.createdAt } : undefined;
}

export function latestInputRun(ledger: Ledger): { id: string; at: number } | undefined {
  const id = ledger.order.findLast((id) => ledger.byId[id]?.kind === "input");
  return id ? { id, at: ledger.byId[id]!.createdAt } : undefined;
}

export function isIdleCompactionDue(
  human: { id: string; at: number } | undefined,
  input: { id: string; at: number } | undefined,
  checked: IdleCompactionState,
  now: number,
  idleGapMs: number,
): boolean {
  if (!input) return false;
  // Reports and triggers do not reset an unchecked human quiet period.
  if (human && checked.checkedHumanRun !== human.id && now - human.at >= idleGapMs) return true;
  // Once the human quiet period is checked (or in a chat with only background runs), new inputs start a fresh quiet period.
  return checked.checkedRun !== input.id && now - input.at >= idleGapMs;
}

/** The most recent two placed inputs, newest first. */
export function recentInputEntries(ledger: Ledger): number[] {
  const entries: number[] = [];
  for (let i = ledger.order.length - 1; i >= 0 && entries.length < 2; i--) {
    const run = ledger.byId[ledger.order[i]!];
    if (run?.kind === "input" && run.entryId !== undefined) entries.push(run.entryId);
  }
  return entries;
}

export function hasIdleCompactionWork(view: ContextView, ledger: Ledger, keepRecentTokens: number): boolean {
  const previousInput = recentInputEntries(ledger)[1];
  if (previousInput === undefined) return false;
  const recent = view.entries.findIndex((entry) => entry.id === previousInput);
  if (recent < 1) return false;
  let olderTokens = 0;
  let totalTokens = 0;
  for (let i = view.head ? 1 : 0; i < view.contributions.length; i++) {
    for (const message of view.contributions[i]!) {
      if (message.role === "system") continue;
      const count = estimateMessageTokens(message);
      if (i < recent) olderTokens += count;
      totalTokens += count;
    }
  }
  // Count only unsummarized dialogue and tool results. Prompt changes and the last summary cannot justify a new one.
  const minOlderTokens = Math.min(2_000, Math.max(256, Math.floor(keepRecentTokens / 4)));
  return olderTokens >= minOlderTokens && totalTokens >= keepRecentTokens + minOlderTokens;
}

export async function enqueueHomeCompaction(tx: Tx, conversationId: ConversationId, instructions: string) {
  const live = await tx.doc(LiveDoc, conversationId);
  const taskId = await tx.createTask(
    CompactionTask,
    { reason: "threshold", instructions },
    { ownership: { kind: "conversation" }, background: true },
  );
  live.compactions = [{ taskId, trigger: "threshold", blocking: false, attempt: 1 }];
}
