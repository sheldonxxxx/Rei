// The toolbar popup: pairing, the connection's state, and lending the current tab to Rei or taking it back.
import type { PopupRequest, PopupStatus } from "./popup-protocol.ts";

declare const chrome: {
  runtime: { sendMessage(message: PopupRequest): Promise<PopupStatus> };
  tabs: { query(q: { active: boolean; currentWindow: boolean }): Promise<{ id?: number }[]> };
};

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

function render(status: PopupStatus): void {
  $("status").textContent = status.text;
  $("error").textContent = status.error ?? "";
  $("error").hidden = status.error === null;
  $("pairing").hidden = status.state !== "unpaired" && status.state !== "refused";
  $("paired").hidden = status.state === "unpaired";
  const lend = $<HTMLButtonElement>("lend");
  const back = $<HTMLButtonElement>("take-back");
  lend.hidden = status.tab !== null;
  lend.disabled = status.state !== "connected";
  back.hidden = status.tab === null;
  back.textContent = status.tab === "lent" ? "Take back" : "Take this tab from Rei";
}

/** The tab the popup was opened on: the active tab of the popup's own window. */
const current = async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id;

const ask = async (request: PopupRequest) => {
  const tabId = await current();
  render(await chrome.runtime.sendMessage(tabId === undefined ? request : { ...request, tabId }));
};

$("pair-form").addEventListener("submit", (event) => {
  event.preventDefault();
  void ask({ type: "pair", code: $<HTMLInputElement>("code").value });
  // Pairing answers over the socket; look again once it has had a moment.
  setTimeout(() => void ask({ type: "status" }), 800);
});
$("lend").addEventListener("click", () => void ask({ type: "lend" }));
$("take-back").addEventListener("click", () => void ask({ type: "takeBack" }));
$("unpair").addEventListener("click", () => void ask({ type: "unpair" }));
void ask({ type: "status" });
