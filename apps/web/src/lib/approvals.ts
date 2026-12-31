import type { Approval, Message } from "@rei/protocol";

export const executionLabels: Record<NonNullable<Approval["execution"]>, string> = {
  ran: "Ran",
  failed: "Failed",
  needs_approval: "Fresh approval needed",
  interrupted: "Interrupted · May have run",
};

const TARGET_FIELDS = ["to", "recipient", "destination", "query", "url", "path", "title", "name", "id"];

/** A short label for the stored, display-safe call. The full arguments remain available in Details. */
export function approvalDescription(approval: Approval): { action: string; target?: string } {
  const preview = approval.preview;
  if (preview?.kind !== "mcp-provider") return { action: approval.summary };
  const prefix = `${preview.connectorName.toLowerCase()}-`;
  const name = preview.tool.replaceAll("_", "-");
  const verb = (name.toLowerCase().startsWith(prefix) ? name.slice(prefix.length) : name).replaceAll("-", " ");
  const action = `${preview.connectorName} · ${verb.charAt(0).toUpperCase()}${verb.slice(1)}`;
  try {
    const args = (JSON.parse(approval.argsPreview) as { arguments?: Record<string, unknown> }).arguments ?? {};
    const entries = Object.entries(args);
    const first = TARGET_FIELDS.map((key) => entries.find(([field]) => field === key)).find(Boolean) ?? entries[0];
    if (!first) return { action };
    const [key, value] = first;
    const text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : JSON.stringify(value);
    const short = text.length > 128 ? `${text.slice(0, 127)}…` : text;
    return { action, target: `${key.replaceAll("_", " ")} “${short}”` };
  } catch {
    return { action: approval.summary };
  }
}

export function approvalGroups(approvals: Approval[]): Map<string, Approval[]> {
  const groups = new Map<string, Approval[]>();
  for (const request of approvals) {
    const id = request.groupId;
    if (!id) continue;
    const group = groups.get(id);
    if (group) group.push(request);
    else groups.set(id, [request]);
  }
  return groups;
}

/** A stretch of a reply between approval cards, drawn as a message of its own. */
export interface ReplyPiece extends Message {
  /** The reply it is a stretch of: what Copy, Branch and Fork act on. */
  whole?: Message;
}

/** The first part written after the card was asked for. A part that does not say when it was written counts as after. */
function partAfter(reply: Message, card: Message): number {
  const asked = card.approval?.createdAt ?? card.createdAt;
  const parts = reply.parts ?? [];
  const at = parts.findIndex((p) => p.type === "text" && !(p.at !== undefined && p.at <= asked));
  return at === -1 ? parts.length : at;
}

/** The stretches each cut reply gave last time, so a reply that hasn't changed keeps the same ones. */
const cutReplies = new WeakMap<Message, { cards: Message[]; pieces: ReplyPiece[] }>();

/** One reply cut at its decided cards, with the cards between the stretches. */
function cutReply(m: Message, cards: Message[]): ReplyPiece[] {
  const known = cutReplies.get(m);
  if (known && known.cards.length === cards.length && known.cards.every((c, i) => c === cards[i])) return known.pieces;
  const pieces = cut(m, cards);
  cutReplies.set(m, { cards, pieces });
  return pieces;
}

function cut(m: Message, cards: Message[]): ReplyPiece[] {
  const out: ReplyPiece[] = [];
  let start = 0;
  const id = () => (start === 0 ? m.id : `${m.id}~${start}`);
  for (const card of cards) {
    const end = partAfter(m, card);
    if (end > start) {
      const parts = m.parts!.slice(start, end);
      out.push({
        id: id(),
        sessionId: m.sessionId,
        role: "assistant",
        runId: null,
        text: "",
        parts,
        status: "complete",
        createdAt: m.createdAt,
        ...(start === 0 && m.thinking ? { thinking: m.thinking } : {}),
        whole: m,
      });
      start = end;
    }
    out.push(card);
  }
  if (start === 0) {
    out.push(m);
    return out;
  }
  const { parts = [], thinking: _, ...rest } = m;
  const left = parts.slice(start);
  out.push({ ...rest, id: id(), ...(left.length > 0 ? { parts: left } : { text: "" }), whole: m });
  return out;
}

/** The cards still waiting for an answer. Requests decided together wait until every one of them has been answered. */
function waitingCards(messages: Message[]): Message[] {
  const pending = messages.filter((m) => m.approval?.status === "pending");
  const groups = new Set(pending.map((m) => m.approval!.groupId).filter((id) => id !== undefined));
  return messages.filter(
    (m) => m.approval?.status === "pending" || (m.approval?.groupId && groups.has(m.approval.groupId)),
  );
}

/**
 * A card waiting for your answer is always the last thing in the chat, so you can't miss it. A decided one sits where it
 * was asked for: under the updates written before it and above what followed. The server files the cards after the run's
 * last item, so each run's reply is cut at its decided cards. The first piece keeps the reply's id; only the last one carries how the reply ended, its files and
 * its actions. A decided card whose run has no reply in view stays where it is.
 */
export function placeApprovalCards(messages: Message[]): ReplyPiece[] {
  const replyAt = new Map<string, number>();
  messages.forEach((m, i) => {
    if (m.role === "assistant" && m.runId !== null) replyAt.set(m.runId, i);
  });
  const waiting = waitingCards(messages);
  const placed = new Set(waiting);
  const byRun = new Map<string, Message[]>();
  for (const m of messages) {
    if (m.role !== "approval" || m.runId === null || !replyAt.has(m.runId) || placed.has(m)) continue;
    byRun.set(m.runId, [...(byRun.get(m.runId) ?? []), m]);
  }
  if (byRun.size === 0 && waiting.length === 0) return messages;

  for (const cards of byRun.values()) for (const card of cards) placed.add(card);
  const out: ReplyPiece[] = [];
  messages.forEach((m, i) => {
    if (placed.has(m)) return;
    const cards = m.role === "assistant" && m.runId !== null && replyAt.get(m.runId) === i ? byRun.get(m.runId) : null;
    if (cards) out.push(...cutReply(m, cards));
    else out.push(m);
  });
  return [...out, ...waiting];
}

/** Puts replies cut by `placeApprovalCards` back together, each where its first piece was. */
export function wholeReplies(pieces: ReplyPiece[]): Message[] {
  const seen = new Set<Message>();
  return pieces.flatMap((m) => {
    if (!m.whole) return [m];
    if (seen.has(m.whole)) return [];
    seen.add(m.whole);
    return [m.whole];
  });
}
