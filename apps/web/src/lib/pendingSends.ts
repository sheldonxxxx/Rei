import type { PendingMessage } from "../state/session.ts";

// Messages the server has not confirmed yet. Each has its own record in local storage, so it outlives the tab, and two
// tabs on one chat do not overwrite each other's.
const PREFIX = "rei:pending:";
const keyOf = (sessionId: string, requestId: string) => `${PREFIX}${sessionId}:${requestId}`;

function parse(raw: string | null): PendingMessage[] {
  try {
    const value: unknown = JSON.parse(raw ?? "[]");
    return (Array.isArray(value) ? value : [value]).filter(
      (p): p is PendingMessage => typeof p?.requestId === "string" && typeof p.text === "string",
    );
  } catch {
    return [];
  }
}
function keysOf(sessionId: string): string[] {
  const start = `${PREFIX}${sessionId}:`;
  return Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)).filter(
    (k): k is string => k?.startsWith(start) === true,
  );
}

/** The unconfirmed sends of a chat, oldest first. Whatever was on its way when the app closed asks to be retried. */
export function loadPendingSends(sessionId: string): PendingMessage[] {
  try {
    // Earlier versions kept the list in session storage, which ends with the tab.
    const old = `${PREFIX}${sessionId}`;
    for (const p of parse(sessionStorage.getItem(old)))
      if (!p.messageId) localStorage.setItem(keyOf(sessionId, p.requestId), JSON.stringify(p));
    sessionStorage.removeItem(old);
    return keysOf(sessionId)
      .flatMap((key) => parse(localStorage.getItem(key)))
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((p) => ({ ...p, sending: false, error: p.error ?? "Delivery was interrupted. Retry to confirm." }));
  } catch {
    return [];
  }
}

/** Stores what changed between two lists. A message is dropped once the server has it, or once it left the list. */
export function storePendingSends(
  sessionId: string,
  before: readonly PendingMessage[],
  now: readonly PendingMessage[],
): void {
  try {
    const kept = new Set(now.filter((p) => !p.messageId).map((p) => p.requestId));
    for (const p of before) if (!kept.has(p.requestId)) localStorage.removeItem(keyOf(sessionId, p.requestId));
    for (const p of now)
      if (!p.messageId && !before.includes(p)) localStorage.setItem(keyOf(sessionId, p.requestId), JSON.stringify(p));
  } catch {
    // Delivery still works without browser storage.
  }
}

/** Forgets every unconfirmed send of a deleted chat. */
export function clearPendingSends(sessionId: string): void {
  try {
    for (const key of keysOf(sessionId)) localStorage.removeItem(key);
  } catch {
    // Browser storage is optional.
  }
}
