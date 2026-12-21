// The protocol version handshake (ADR 0009, docs/contract.md#versions). The contract only grows; PROTOCOL_VERSION goes
// up when it grows in a way a client may want to detect, MIN_CLIENT_PROTOCOL goes up only at the end of a breaking
// change's deprecation window, and MIN_SERVER_PROTOCOL goes up when the apps start to need something older servers lack.

/** The contract this server speaks. */
export const PROTOCOL_VERSION = 3;
/** The oldest client protocol this server still serves; older clients get `client_outdated`. */
export const MIN_CLIENT_PROTOCOL = 3;
/**
 * The oldest server protocol the native apps built from this contract still read. They ask a server that reports less
 * to be updated, instead of failing to read its answers. `npm run models` copies it into the generated Kotlin and Swift.
 */
export const MIN_SERVER_PROTOCOL = 3;

/** Every client names itself and its protocol on every request: `x-rei-client: ios/1`. */
export const CLIENT_HEADER = "x-rei-client";
/** The same, as a query parameter, where a request cannot carry headers (an EventSource). */
export const CLIENT_QUERY = "client";

export const CLIENT_KINDS = ["web", "ios", "android", "macos", "windows", "linux", "cli"] as const;
export type ClientKind = (typeof CLIENT_KINDS)[number];
/** Kinds that receive their device credential in the response body rather than a cookie. */
export const NATIVE_CLIENT_KINDS: readonly ClientKind[] = ["ios", "android", "macos", "windows", "linux", "cli"];

export interface ClientId {
  kind: ClientKind;
  protocol: number;
}

/** Reads `kind/protocol`; undefined for anything else (a missing header is the oldest supported web client). */
export function parseClientId(value: string | undefined | null): ClientId | undefined {
  const match = /^([a-z]+)\/([0-9]{1,6})$/.exec((value ?? "").trim());
  if (!match) return undefined;
  const kind = match[1] as ClientKind;
  if (!CLIENT_KINDS.includes(kind)) return undefined;
  return { kind, protocol: Number(match[2]) };
}

export function clientIdHeader(kind: ClientKind, protocol = PROTOCOL_VERSION): string {
  return `${kind}/${protocol}`;
}
