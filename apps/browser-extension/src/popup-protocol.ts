// What the popup asks the service worker, and the status it shows.
import type { ConnectionState } from "./connection.ts";

/** `tabId`: the tab the popup was opened on (the active tab of its window). */
export type PopupRequest =
  | { type: "status"; tabId?: number }
  | { type: "pair"; code: string; tabId?: number }
  | { type: "unpair"; tabId?: number }
  | { type: "lend"; tabId?: number }
  | { type: "takeBack"; tabId?: number }
  | { type: "continueTakeover"; tabId?: number };

export interface PopupTakeover {
  agent?: string;
  reason?: string;
}

export interface PopupStatus {
  state: ConnectionState["state"];
  /** One line for the popup's status. */
  text: string;
  /** Whether Rei holds the tab the popup was opened on, and how. */
  tab: "opened" | "lent" | null;
  error: string | null;
  /** Active takeover info for the current tab, if any. */
  takeover: PopupTakeover | null;
}

export function popupStatus(
  state: ConnectionState,
  tab: "opened" | "lent" | undefined,
  error?: string,
  takeover?: PopupTakeover,
): PopupStatus {
  const text =
    state.state === "unpaired"
      ? "Not paired. Enter the code Rei shows under Settings → This Mac → Browser."
      : state.state === "connecting"
        ? "Connecting to Rei…"
        : state.state === "connected"
          ? "Connected to Rei on this Mac."
          : state.state === "offline"
            ? "Rei is not lending on this Mac. Turn on lending in Rei."
            : `Rei refused: ${state.reason}`;
  return { state: state.state, text, tab: tab ?? null, error: error ?? null, takeover: takeover ?? null };
}
