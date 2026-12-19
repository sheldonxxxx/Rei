// Mid-session sandbox network updates. Pi renders prompt sections before every model request; a section already shown
// in the transcript stays stable unless the network state changed. State is keyed by a digest of the exact rendered
// section text, so an uncommitted render cannot affect a retry and a rewind compares against what that branch showed.

import type { SandboxNetworkMode } from "@rei/protocol";
import type { AppStore } from "../store/store.ts";
import { fnv1a64Hex } from "../util/encoding.ts";

/** The network states a rendered sandbox or device section can describe. */
export type SandboxNetworkState = SandboxNetworkMode | "device_enabled" | "device_disabled";

const NETWORK_STATES: readonly SandboxNetworkState[] = [
  "block",
  "whitelist",
  "any",
  "device_enabled",
  "device_disabled",
];
const isNetworkState = (value: unknown): value is SandboxNetworkState =>
  typeof value === "string" && (NETWORK_STATES as readonly string[]).includes(value);

/** What the keys of one tree's conversations start with; they are deleted with the tree. */
export const sandboxNetworkPrefix = (treeId: string): string => `sandbox-network:${treeId}:`;
/** Per-conversation key for the sandbox network state already shown in its transcript. */
export const sandboxNetworkKey = (treeId: string, conversationId: string): string =>
  `${sandboxNetworkPrefix(treeId)}${conversationId}`;

const NETWORK_DELTA_PREFIX = "Update: sandbox network access is now ";
const NETWORK_DELTA_SUFFIX = " This supersedes earlier sandbox network instructions.";
const NETWORK_DELTA_BODIES: Record<SandboxNetworkState, string> = {
  block: "disabled in Block mode; sandboxed commands cannot use the network.",
  whitelist: "limited to whitelisted sites; sandboxed commands can reach only whitelisted sites on ports 80 and 443.",
  any: "unrestricted; sandboxed commands can reach any site on ports 80 and 443, including the local network.",
  device_enabled: "enabled; sandboxed commands can now use the network.",
  device_disabled: "disabled; sandboxed commands can no longer use the network.",
};
const networkDeltaText = (state: SandboxNetworkState): string =>
  `${NETWORK_DELTA_PREFIX}${NETWORK_DELTA_BODIES[state]}${NETWORK_DELTA_SUFFIX}`;

const deltaState = (line: string): SandboxNetworkState | undefined =>
  NETWORK_STATES.find((state) => line.startsWith(networkDeltaText(state)));

/** Recovers the state from a previous note when stored history is missing (pre-upgrade chats, lost meta, eviction). */
const inferShownState = (text: string): SandboxNetworkState | undefined => {
  if (text.includes("cannot access the network in Block mode")) return "block";
  if (text.includes("can reach only whitelisted sites")) return "whitelist";
  if (text.includes("can reach any site on ports 80 and 443")) return "any";
  if (text.includes("Sandboxed commands cannot use the network.")) return "device_disabled";
  if (text.includes("Sandboxed commands can use the network.")) return "device_enabled";
  return undefined;
};

const SECTION_OPEN = "<sandbox>\n";
const SECTION_CLOSE = "\n</sandbox>";
const sectionText = (shown: string): string =>
  shown.startsWith(SECTION_OPEN) && shown.endsWith(SECTION_CLOSE)
    ? shown.slice(SECTION_OPEN.length, -SECTION_CLOSE.length)
    : shown;

const MAX_NETWORK_HISTORY = 64;
type NetworkHistory = Record<string, SandboxNetworkState>;
const readNetworkHistory = (raw: string | undefined): NetworkHistory => {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const history: NetworkHistory = {};
    for (const [digest, state] of Object.entries(parsed)) {
      if (isNetworkState(state)) history[digest] = state;
    }
    return history;
  } catch {
    return {};
  }
};

/**
 * Renders the sandbox network section for one conversation. The initial section stays unchanged; after the section
 * was shown in the transcript, a network change appends one explicit superseding update. The network state is keyed
 * by a digest of the exact rendered section it belongs to, so a render that never reached the transcript cannot
 * affect a retry, and rewinding the transcript compares against the section actually shown on that branch.
 */
export function sandboxNetworkSection(
  store: Pick<AppStore, "metaGet" | "metaSet">,
  key: string,
  base: string,
  state: SandboxNetworkState | undefined,
  shown: string | undefined,
): string {
  if (state === undefined) return base;
  const history = readNetworkHistory(store.metaGet(key));
  let dirty = false;
  const remember = (text: string): void => {
    const digest = fnv1a64Hex(text);
    if (history[digest] === state) return;
    history[digest] = state;
    const keys = Object.keys(history);
    for (const old of keys.slice(0, Math.max(0, keys.length - MAX_NETWORK_HISTORY))) delete history[old];
    dirty = true;
  };
  let rendered: string;
  if (shown === undefined) {
    rendered = base;
  } else {
    const text = sectionText(shown);
    const existing = text.split("\n").find((line) => line.startsWith(NETWORK_DELTA_PREFIX));
    const previous =
      history[fnv1a64Hex(text)] ?? (existing === undefined ? inferShownState(text) : deltaState(existing));
    rendered =
      previous === undefined || previous === state
        ? existing === undefined
          ? base
          : `${base}\n${existing}`
        : `${base}\n${networkDeltaText(state)}`;
  }
  remember(rendered);
  if (dirty) store.metaSet(key, JSON.stringify(history));
  return rendered;
}
