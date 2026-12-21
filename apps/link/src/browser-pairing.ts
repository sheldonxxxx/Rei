// Who may use the browser relay (docs/device-link.md, "Your browser"): the one extension the owner paired with an
// eight-character Crockford Base32 code. Pure state, ported from the Mac's BrowserPairing.swift; browser.ts holds
// the socket. The pairing secret is kept in browser.json (0600) instead of the Mac's Keychain.
import { CODE_ALPHABET, CODE_LENGTH, constantTimeEqual, randomBytes } from "@rei/device-pairing";
import { readJson, removeFile, writePrivateJson } from "./files.ts";

export interface Paired {
  secret: string;
  extensionId: string;
}

/** A code is good for ten minutes and one pairing; five wrong tries end it. */
export const CODE_LIFETIME_MS = 10 * 60 * 1000;
export const MAX_WRONG_CODES = 5;

/** A Chrome extension id: 1–64 lowercase ASCII letters. */
export const validExtensionId = (id: unknown): id is string => typeof id === "string" && /^[a-z]{1,64}$/.test(id);

/** "chrome-extension://abc…" → "abc…"; undefined for anything else. */
export function extensionIdOf(origin: string | undefined): string | undefined {
  if (!origin?.startsWith("chrome-extension://")) return undefined;
  const id = origin.slice("chrome-extension://".length);
  return validExtensionId(id) ? id : undefined;
}

/** 40 random bits as 8 Crockford Base32 characters. */
export function newCode(random: () => Uint8Array = () => randomBytes(5)): string {
  let n = 0n;
  for (const byte of random().subarray(0, 5)) n = (n << 8n) | BigInt(byte);
  let code = "";
  for (let i = 0; i < CODE_LENGTH; i++) {
    code = CODE_ALPHABET[Number(n & 31n)] + code;
    n >>= 5n;
  }
  return code;
}

/** 32 random bytes as hex: the long-lived secret the extension proves on every connect. */
export const newSecret = (): string => Buffer.from(randomBytes(32)).toString("hex");

export class BrowserPairing {
  #paired: Paired | undefined;
  #code: { value: string; expires: number } | undefined;
  #wrong = 0;

  constructor(paired: Paired | undefined) {
    this.#paired = paired;
  }

  get paired(): Paired | undefined {
    return this.#paired;
  }

  /** Opens pairing with a fresh code, replacing any earlier one; returns its canonical 8 characters. */
  begin(now: number, code = newCode()): string {
    this.#code = { value: code, expires: now + CODE_LIFETIME_MS };
    this.#wrong = 0;
    return code;
  }

  cancel(): void {
    this.#code = undefined;
  }

  forget(): void {
    this.#paired = undefined;
    this.#code = undefined;
    this.#wrong = 0;
  }

  /** The code shown, unless it has run out. */
  shown(now: number): { value: string; expires: number } | undefined {
    return this.#code && this.#code.expires > now ? this.#code : undefined;
  }

  /**
   * Whether a WebSocket handshake from `origin` may go on: an extension's origin, and once paired only the paired
   * extension's unless a code is open. A web page never gets through.
   */
  allows(origin: string | undefined, now: number): boolean {
    const id = extensionIdOf(origin);
    if (!id) return false;
    if (this.shown(now)) return true;
    return this.#paired?.extensionId === id;
  }

  /** The pairing bound to `extensionId`. */
  pairedFor(extensionId: string): Paired | undefined {
    return extensionId && this.#paired?.extensionId === extensionId ? this.#paired : undefined;
  }

  /** Whether another pairing challenge may start now, counting challenges already open. */
  canStartPair(active: number, now: number): boolean {
    return this.shown(now) !== undefined && this.#wrong + Math.max(0, active) < MAX_WRONG_CODES;
  }

  /** Counts a failed attempt against the open code; returns whether this ended pairing. */
  failAttempt(now: number): boolean {
    if (!this.shown(now)) {
      this.#code = undefined;
      return false;
    }
    this.#wrong += 1;
    if (this.#wrong >= MAX_WRONG_CODES) {
      this.#code = undefined;
      return true;
    }
    return false;
  }

  /** Consumes the open code after the extension proved it knows it; returns the pairing to store. */
  complete(code: string, extensionId: string, secret: string, now: number): Paired | undefined {
    const open = this.shown(now);
    if (!validExtensionId(extensionId) || !open || !constantTimeEqual(code, open.value)) return undefined;
    this.#paired = { secret, extensionId };
    this.#code = undefined;
    this.#wrong = 0;
    return this.#paired;
  }
}

export function loadPaired(path: string): Paired | undefined {
  const raw = readJson(path) as Partial<Paired> | undefined;
  return raw && typeof raw.secret === "string" && /^[0-9a-f]{64}$/.test(raw.secret) && validExtensionId(raw.extensionId)
    ? { secret: raw.secret, extensionId: raw.extensionId }
    : undefined;
}

export function savePaired(path: string, paired: Paired | undefined): void {
  if (paired) writePrivateJson(path, paired);
  else removeFile(path);
}
