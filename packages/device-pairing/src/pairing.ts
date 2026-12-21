// Pairing codes and the localhost pairing/authentication crypto shared by the extension (popup and service worker) and
// Rei Link for Linux. The Mac's Rei Link implements the same protocol in apps/macos/ReiLink/BrowserPairing.swift.

export const CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const CODE_LENGTH = 8;
export const PAIRING_ITERATIONS = 100_000;
export const PAIRING_HOST = "127.0.0.1";
export const PAIRING_PROTOCOL = "rei-browser-pair-v1";
export const AUTH_PROTOCOL = "rei-browser-auth-v1";

export type ProofRole = "server" | "client";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Cleans input as the owner types or pastes it into the popup (`XXXX-XXXX`, partial input allowed). */
export function formatPairingInput(raw: string): string {
  let chars = "";
  for (const character of raw.toUpperCase()) {
    if (character === "-" || /\s/.test(character)) continue;
    const mapped = character === "O" ? "0" : character === "I" || character === "L" ? "1" : character;
    if (!CODE_ALPHABET.includes(mapped)) continue;
    chars += mapped;
    if (chars.length === CODE_LENGTH) break;
  }
  return chars.length > 4 ? `${chars.slice(0, 4)}-${chars.slice(4)}` : chars;
}

/** Validates and canonicalizes an eight-character Crockford Base32 code. O→0 and I/L→1; invalid input is undefined. */
export function normalizePairingCode(raw: string): string | undefined {
  let normalized = "";
  for (const character of raw.toUpperCase()) {
    if (character === "-" || /\s/.test(character)) continue;
    const mapped = character === "O" ? "0" : character === "I" || character === "L" ? "1" : character;
    if (!CODE_ALPHABET.includes(mapped)) return undefined;
    normalized += mapped;
  }
  return normalized.length === CODE_LENGTH ? normalized : undefined;
}

/** `XXXX-XXXX` for a valid code; anything else is returned unchanged. */
export function formatPairingCode(code: string): string {
  const normalized = normalizePairingCode(code);
  return normalized ? `${normalized.slice(0, 4)}-${normalized.slice(4)}` : code;
}

export function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function fromBase64Url(text: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new Error("Invalid base64url");
  const base64 = text.replaceAll("-", "+").replaceAll("_", "/");
  const binary = atob(base64 + "=".repeat((4 - (base64.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

export function randomBytes(length: number): Uint8Array {
  return globalThis.crypto.getRandomValues(new Uint8Array(length));
}

export function randomNonce(): string {
  return base64Url(randomBytes(32));
}

/** True for a canonical base64url encoding of exactly 32 bytes (nonces and HMAC-SHA256 values). */
export function isBase64Url32(value: unknown): value is string {
  if (typeof value !== "string" || value.length !== 43) return false;
  try {
    const bytes = fromBase64Url(value);
    return bytes.length === 32 && base64Url(bytes) === value;
  } catch {
    return false;
  }
}

export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let index = 0; index < a.length; index++) diff |= a.charCodeAt(index) ^ b.charCodeAt(index);
  return diff === 0;
}

export interface EphemeralKeyPair {
  privateKey: CryptoKey;
  /** Uncompressed P-256 public point (65 bytes). */
  publicKey: Uint8Array;
}

export async function generateEphemeralKeyPair(): Promise<EphemeralKeyPair> {
  const pair = await globalThis.crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
  const publicKey = new Uint8Array(await globalThis.crypto.subtle.exportKey("raw", pair.publicKey));
  return { privateKey: pair.privateKey, publicKey };
}

function bytesOf(data: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  return copy;
}

function publicJwk(raw: Uint8Array): JsonWebKey {
  if (raw.length !== 65 || raw[0] !== 4) throw new Error("Invalid P-256 public key");
  return {
    kty: "EC",
    crv: "P-256",
    x: base64Url(raw.slice(1, 33)),
    y: base64Url(raw.slice(33, 65)),
    ext: true,
  };
}

/** Imports a raw private scalar with its public point (used by shared test vectors). */
export async function importEphemeralPrivateKey(privateKey: Uint8Array, publicKey: Uint8Array): Promise<CryptoKey> {
  if (privateKey.length !== 32) throw new Error("Invalid P-256 private key");
  return globalThis.crypto.subtle.importKey(
    "jwk",
    { ...publicJwk(publicKey), d: base64Url(privateKey) },
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"],
  );
}

export async function deriveSharedSecret(privateKey: CryptoKey, peerPublicKey: Uint8Array): Promise<Uint8Array> {
  const peer = await globalThis.crypto.subtle.importKey(
    "raw",
    bytesOf(peerPublicKey),
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const bits = await globalThis.crypto.subtle.deriveBits({ name: "ECDH", public: peer }, privateKey, 256);
  return new Uint8Array(bits);
}

export interface PairingKeys {
  codeKey: Uint8Array;
  channelKey: Uint8Array;
  confirmKey: Uint8Array;
}

export async function derivePairingKeys(
  code: string,
  salt: Uint8Array,
  sharedSecret: Uint8Array,
): Promise<PairingKeys> {
  const normalized = normalizePairingCode(code);
  if (!normalized) throw new Error("Invalid pairing code");
  const password = await globalThis.crypto.subtle.importKey("raw", encoder.encode(normalized), "PBKDF2", false, [
    "deriveBits",
  ]);
  const codeKey = new Uint8Array(
    await globalThis.crypto.subtle.deriveBits(
      { name: "PBKDF2", hash: "SHA-256", salt: bytesOf(salt), iterations: PAIRING_ITERATIONS },
      password,
      256,
    ),
  );
  const seed = new Uint8Array(codeKey.length + sharedSecret.length);
  seed.set(codeKey, 0);
  seed.set(sharedSecret, codeKey.length);
  const hkdf = await globalThis.crypto.subtle.importKey("raw", seed, "HKDF", false, ["deriveBits"]);
  const derive = async (info: string) =>
    new Uint8Array(
      await globalThis.crypto.subtle.deriveBits(
        { name: "HKDF", hash: "SHA-256", salt: bytesOf(salt), info: encoder.encode(info) },
        hkdf,
        256,
      ),
    );
  return {
    codeKey,
    channelKey: await derive(`${PAIRING_PROTOCOL}/channel`),
    confirmKey: await derive(`${PAIRING_PROTOCOL}/confirm`),
  };
}

export function pairingContext(
  role: ProofRole,
  port: number,
  route: string,
  clientNonce: string,
  serverNonce: string,
): string {
  return `${PAIRING_PROTOCOL}\n${role}\n${PAIRING_HOST}:${port}\n${route}\n${clientNonce}\n${serverNonce}`;
}

export function pairingAad(port: number, route: string, clientNonce: string, serverNonce: string): string {
  return `${PAIRING_PROTOCOL}\nseal\n${PAIRING_HOST}:${port}\n${route}\n${clientNonce}\n${serverNonce}`;
}

export function authContext(
  role: ProofRole,
  port: number,
  route: string,
  clientNonce: string,
  serverNonce: string,
): string {
  return `${AUTH_PROTOCOL}\n${role}\n${PAIRING_HOST}:${port}\n${route}\n${clientNonce}\n${serverNonce}`;
}

async function hmacSha256(key: Uint8Array, message: string): Promise<Uint8Array> {
  const imported = await globalThis.crypto.subtle.importKey(
    "raw",
    bytesOf(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(await globalThis.crypto.subtle.sign("HMAC", imported, encoder.encode(message)));
}

export async function pairingHmac(
  key: Uint8Array,
  role: ProofRole,
  port: number,
  route: string,
  clientNonce: string,
  serverNonce: string,
): Promise<string> {
  return base64Url(await hmacSha256(key, pairingContext(role, port, route, clientNonce, serverNonce)));
}

export async function authHmac(
  secret: string,
  role: ProofRole,
  port: number,
  route: string,
  clientNonce: string,
  serverNonce: string,
): Promise<string> {
  return base64Url(await hmacSha256(encoder.encode(secret), authContext(role, port, route, clientNonce, serverNonce)));
}

export interface SealedSecret {
  iv: string;
  ciphertext: string;
  tag: string;
}

export async function sealSecret(
  secret: string,
  channelKey: Uint8Array,
  aad: string,
  iv: Uint8Array = randomBytes(12),
): Promise<SealedSecret> {
  if (iv.length !== 12) throw new Error("Invalid AES-GCM nonce");
  const key = await globalThis.crypto.subtle.importKey("raw", bytesOf(channelKey), "AES-GCM", false, ["encrypt"]);
  const sealed = new Uint8Array(
    await globalThis.crypto.subtle.encrypt(
      { name: "AES-GCM", iv: bytesOf(iv), additionalData: encoder.encode(aad), tagLength: 128 },
      key,
      encoder.encode(secret),
    ),
  );
  if (sealed.length < 16) throw new Error("Invalid sealed secret");
  return {
    iv: base64Url(iv),
    ciphertext: base64Url(sealed.slice(0, sealed.length - 16)),
    tag: base64Url(sealed.slice(sealed.length - 16)),
  };
}

export async function openSecret(sealed: SealedSecret, channelKey: Uint8Array, aad: string): Promise<string> {
  const key = await globalThis.crypto.subtle.importKey("raw", bytesOf(channelKey), "AES-GCM", false, ["decrypt"]);
  const iv = fromBase64Url(sealed.iv);
  if (iv.length !== 12) throw new Error("Invalid AES-GCM nonce");
  const ciphertext = fromBase64Url(sealed.ciphertext);
  const tag = fromBase64Url(sealed.tag);
  const combined = new Uint8Array(ciphertext.length + tag.length);
  combined.set(ciphertext, 0);
  combined.set(tag, ciphertext.length);
  const plain = await globalThis.crypto.subtle.decrypt(
    { name: "AES-GCM", iv: bytesOf(iv), additionalData: encoder.encode(aad), tagLength: 128 },
    key,
    combined,
  );
  return decoder.decode(plain);
}
