// The toolbar popup: pairing, the connection's state, and lending the current tab to Rei or taking it back.
import { formatPairingInput } from "@rei/device-pairing";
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
  const takeoverBox = $("takeover");
  const continueBtn = $<HTMLButtonElement>("continue-takeover");
  if (status.takeover === null) {
    takeoverBox.hidden = true;
    $("takeover-note").textContent = "";
    continueBtn.disabled = false;
  } else {
    takeoverBox.hidden = false;
    $("takeover-note").textContent = status.takeover.reason
      ? `${status.takeover.agent ? `${status.takeover.agent}: ` : ""}${status.takeover.reason}`
      : "You are in control of this tab.";
  }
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

const codeInput = $<HTMLInputElement>("code");
codeInput.addEventListener("input", () => {
  const formatted = formatPairingInput(codeInput.value);
  if (formatted !== codeInput.value) codeInput.value = formatted;
});
codeInput.addEventListener("paste", (event) => {
  const pasted = event.clipboardData?.getData("text");
  if (pasted === undefined) return;
  event.preventDefault();
  codeInput.value = formatPairingInput(pasted);
});

$("pair-form").addEventListener("submit", (event) => {
  event.preventDefault();
  void ask({ type: "pair", code: codeInput.value });
  // Pairing proves the code over an ECDH channel; look again once it has had a moment.
  setTimeout(() => void ask({ type: "status" }), 1200);
});
$("lend").addEventListener("click", () => void ask({ type: "lend" }));
$("take-back").addEventListener("click", () => void ask({ type: "takeBack" }));
$("continue-takeover").addEventListener("click", () => {
  const btn = $<HTMLButtonElement>("continue-takeover");
  btn.disabled = true;
  void ask({ type: "continueTakeover" });
  setTimeout(() => void ask({ type: "status" }), 500);
});
$("unpair").addEventListener("click", () => void ask({ type: "unpair" }));
void ask({ type: "status" });
