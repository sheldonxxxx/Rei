import type { ClientKind } from "@rei/protocol";
import type { Db } from "../db/db.ts";
import type { Clock } from "../util/clock.ts";
import { isDiskFull } from "../util/disk-full.ts";
import { randomBase32, randomBytes, sha256, sha256Hex, timingSafeEqual, toBase64Url } from "../util/encoding.ts";
import { HttpError } from "../util/errors.ts";
import type { Logger } from "../util/log.ts";
import { type PasskeyRecord, Passkeys, type RelyingParty } from "./passkeys.ts";
import { hashPassword, MIN_PASSWORD_LENGTH, type PasswordRecord, verifyPassword } from "./password.ts";
import { newTotpSecret, otpauthUri, verifyTotp } from "./totp.ts";
import type { WebAuthnEngine } from "./webauthn.ts";

export const SESSION_TTL_MS = 30 * 24 * 3600 * 1000;
export const RATE_WINDOW_MS = 15 * 60 * 1000;
export const RATE_MAX_FAILURES = 5;
const SLIDE_AFTER_MS = 60 * 1000;

/** Reads a device credential carried by the Authorization header. */
export function bearerToken(authorization: string | undefined): string | undefined {
  return /^Bearer\s+([A-Za-z0-9_-]{20,})$/.exec(authorization ?? "")?.[1];
}

/** Where the one-time setup code is kept while no account exists (a 0600 file in the data folder). */
export interface SetupCodeStore {
  read(): string | undefined;
  write(code: string): void;
  remove(): void;
}

interface AccountRow extends Record<string, unknown> {
  password_hash: string;
  password_salt: string;
  iterations: number;
  totp_secret: string;
  totp_last_step: number;
}

/** A signed-in device as the device list shows it (GLOSSARY: Device). */
export interface DeviceRecord {
  id: string;
  label: string;
  kind: ClientKind;
  createdAt: number;
  lastSeenAt: number;
}
/** What a new sign-in says about itself. */
export interface NewDevice {
  kind: ClientKind;
  label: string;
}
/** A fresh device credential: the token goes to the client once and only its hash is kept. */
export interface SignedIn {
  token: string;
  deviceId: string;
}
interface DeviceRow {
  id: string;
  token_hash: string;
  label: string;
  client_kind: string;
  created_at: number;
  last_seen_at: number;
  expires_at: number;
  revoked_at: number | null;
}
const WEB_DEVICE: NewDevice = { kind: "web", label: "" };
const toDevice = (row: DeviceRow): DeviceRecord => ({
  id: row.id,
  label: row.label,
  kind: row.client_kind as ClientKind,
  createdAt: row.created_at,
  lastSeenAt: row.last_seen_at,
});

const rateLimited = () => new HttpError(429, "rate_limited", "Too many failed attempts. Try again in 15 minutes.");
const badCredentials = () => new HttpError(401, "bad_credentials", "The password or code is wrong.");
const alreadySetUp = () => new HttpError(409, "already_set_up", "This server already has an account.");
const badSetupCode = () => new HttpError(403, "bad_setup_code", "The setup code is wrong.");

// ---- sign-in by code (ADR 0035) -------------------------------------------------------------------------------------
export const DEVICE_CODE_TTL_MS = 10 * 60 * 1000;
export const DEVICE_CODE_INTERVAL_S = 5;
export const DEVICE_CODE_MAX_PENDING = 5;
const USER_CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** A sign-in by code that is waiting, kept in memory only: a restart forgets it and the device starts again. */
interface PendingDeviceCode {
  userCode: string;
  label: string;
  kind: ClientKind;
  createdAt: number;
  expiresAt: number;
  interval: number;
  lastPollAt: number;
  state: "pending" | "approved" | "denied";
}
/** The canonical eight characters of a typed code (case, hyphens and spaces ignored; O, I and L read as 0, 1, 1). */
export function normalizeUserCode(text: string): string | undefined {
  const canonical = text.toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
  return canonical.length === 8 && [...canonical].every((ch) => USER_CODE_ALPHABET.includes(ch))
    ? canonical
    : undefined;
}
export const formatUserCode = (code: string): string => `${code.slice(0, 4)}-${code.slice(4)}`;
function randomUserCode(): string {
  // 32 divides 256, so each byte's low five bits are uniform.
  return [...randomBytes(8)].map((byte) => USER_CODE_ALPHABET[byte & 31]).join("");
}
const deviceCodeNotFound = () =>
  new HttpError(404, "not_found", "That code is wrong, already used or expired. Check the code on the device.");

export class AuthService {
  readonly #db: Db;
  readonly #clock: Clock;
  readonly #codes: SetupCodeStore;
  readonly #log: Logger;
  #setupCode: string | undefined;
  readonly #issuer: string;
  readonly #passkeys: Passkeys;
  readonly #revocationListeners = new Map<string, Set<() => void>>();
  /** Attempts of each kind still being checked. They count as failures until they finish. */
  readonly #pending = new Map<string, number>();
  /** Sign-ins by code that are waiting, by the SHA-256 (hex) of their device code. */
  readonly #deviceCodes = new Map<string, PendingDeviceCode>();

  constructor(db: Db, clock: Clock, codes: SetupCodeStore, log: Logger, webauthn: WebAuthnEngine, issuer = "Rei") {
    this.#passkeys = new Passkeys(db, clock, webauthn, issuer);
    this.#db = db;
    this.#clock = clock;
    this.#codes = codes;
    this.#log = log;
    this.#issuer = issuer;
  }

  hasAccount(): boolean {
    return this.#db.get<{ id: number }>("SELECT id FROM account WHERE id = 1") !== undefined;
  }

  /**
   * On start: with no account, make sure a setup code exists (reuse the file's, else generate and write it) and return
   * it for the caller to print. With an account, delete any leftover code file and return undefined.
   */
  prepareSetupCode(): string | undefined {
    if (this.hasAccount()) {
      this.#codes.remove();
      this.#setupCode = undefined;
      return undefined;
    }
    let code = this.#codes.read()?.trim();
    if (!code || code.length < 8) {
      code = randomBase32(12);
      this.#codes.write(code);
    }
    this.#setupCode = code;
    return code;
  }

  // ---- rate limit ----------------------------------------------------------------------------------------------------

  #failures(kind: string): number {
    const since = this.#clock.now() - RATE_WINDOW_MS;
    return (
      this.#db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM login_attempts WHERE kind = ? AND ok = 0 AND at > ?",
        kind,
        since,
      )?.n ?? 0
    );
  }
  /**
   * Reserves an attempt of `kind`, or returns null when the limit is reached. It runs before the first await and counts
   * attempts still being checked, so a burst of parallel requests cannot all pass the check before any failure is
   * recorded. Call the returned function once the attempt is recorded.
   */
  #reserve(kind: string): (() => void) | null {
    const pending = this.#pending.get(kind) ?? 0;
    if (this.#failures(kind) + pending >= RATE_MAX_FAILURES) return null;
    this.#pending.set(kind, pending + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.#pending.get(kind) ?? 1) - 1;
      if (left > 0) this.#pending.set(kind, left);
      else this.#pending.delete(kind);
    };
  }
  #record(kind: string, ok: boolean): void {
    const now = this.#clock.now();
    this.#db.run("INSERT INTO login_attempts (kind, at, ok) VALUES (?, ?, ?)", kind, now, ok ? 1 : 0);
    // Old rows are only needed for the window.
    this.#db.run("DELETE FROM login_attempts WHERE at < ?", now - 24 * RATE_WINDOW_MS);
  }

  // ---- setup -----------------------------------------------------------------------------------------------------------

  async #checkSetupCode(code: string): Promise<void> {
    const release = this.#reserve("setup");
    if (!release) throw rateLimited();
    try {
      const expected = this.#setupCode;
      const ok = expected !== undefined && timingSafeEqual(await sha256(code), await sha256(expected));
      if (!ok) {
        this.#record("setup", false);
        throw badSetupCode();
      }
    } finally {
      release();
    }
  }

  totpEnabled(): boolean {
    return Boolean(this.#db.get<AccountRow>("SELECT * FROM account WHERE id = 1")?.totp_secret);
  }

  async setupStart(setupCode: string, password: string, device: NewDevice = WEB_DEVICE): Promise<SignedIn> {
    if (this.hasAccount()) throw alreadySetUp();
    await this.#checkSetupCode(setupCode);
    if (password.length < MIN_PASSWORD_LENGTH)
      throw new HttpError(400, "weak_password", `The password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
    const record = await hashPassword(password);
    this.#db.run(
      "INSERT INTO account (id, password_hash, password_salt, iterations, totp_secret, created_at) VALUES (1, ?, ?, ?, '', ?)",
      record.hash,
      record.salt,
      record.iterations,
      this.#clock.now(),
    );
    this.#codes.remove();
    this.#setupCode = undefined;
    this.#log.info("auth.account_created");
    return this.#newDevice(device);
  }

  async #checkPassword(password: string): Promise<AccountRow> {
    const release = this.#reserve("security");
    if (!release) throw rateLimited();
    try {
      const account = this.#db.get<AccountRow>("SELECT * FROM account WHERE id = 1");
      if (
        !account ||
        !(await verifyPassword(password, {
          hash: account.password_hash,
          salt: account.password_salt,
          iterations: account.iterations,
        }))
      ) {
        this.#record("security", false);
        throw badCredentials();
      }
      return account;
    } finally {
      release();
    }
  }

  async startTotp(password: string): Promise<{ totpUri: string; totpSecret: string }> {
    await this.#checkPassword(password);
    if (this.totpEnabled()) throw new HttpError(409, "totp_enabled", "Two-factor authentication is already enabled.");
    const secret = newTotpSecret();
    this.#db.run(
      "INSERT OR REPLACE INTO setup_pending (id, password_hash, password_salt, iterations, totp_secret, created_at) VALUES (1, '', '', 0, ?, ?)",
      secret,
      this.#clock.now(),
    );
    return { totpUri: otpauthUri(secret, "owner", this.#issuer), totpSecret: secret };
  }

  async confirmTotp(password: string, code: string): Promise<void> {
    await this.#checkPassword(password);
    const pending = this.#db.get<AccountRow & { created_at: number }>("SELECT * FROM setup_pending WHERE id = 1");
    if (!pending || this.#clock.now() - pending.created_at > 10 * 60_000)
      throw new HttpError(400, "totp_expired", "Authenticator setup expired. Start again.");
    const step = await verifyTotp(pending.totp_secret, code, this.#clock.now(), 0);
    if (step === null) {
      this.#record("security", false);
      throw new HttpError(400, "bad_totp", "The authenticator code is wrong.");
    }
    this.#db.transaction(() => {
      if (this.totpEnabled()) throw new HttpError(409, "totp_enabled", "Two-factor authentication is already enabled.");
      this.#db.run("UPDATE account SET totp_secret = ?, totp_last_step = ? WHERE id = 1", pending.totp_secret, step);
      this.#db.run("DELETE FROM setup_pending");
    });
    this.#log.info("auth.totp_enabled");
  }

  async disableTotp(password: string, code: string): Promise<void> {
    const account = await this.#checkPassword(password);
    if (!account.totp_secret) throw new HttpError(409, "totp_disabled", "Two-factor authentication is already off.");
    const step = await verifyTotp(account.totp_secret, code, this.#clock.now(), account.totp_last_step);
    if (!account.totp_secret || step === null) {
      this.#record("security", false);
      throw badCredentials();
    }
    this.#db.transaction(() => {
      const changed = this.#db.run(
        "UPDATE account SET totp_secret = '', totp_last_step = 0 WHERE id = 1 AND totp_secret = ? AND totp_last_step < ?",
        account.totp_secret,
        step,
      ).changes;
      if (!changed) throw badCredentials();
      this.#db.run("DELETE FROM setup_pending");
    });
    this.#log.info("auth.totp_disabled");
  }

  // ---- login -----------------------------------------------------------------------------------------------------------

  /** Signs in as a new device. One error, `bad_credentials`, whichever part is wrong. */
  async login(password: string, totpCode = "", device: NewDevice = WEB_DEVICE): Promise<SignedIn> {
    const release = this.#reserve("login");
    if (!release) {
      this.#log.warn("auth.rate_limited");
      throw rateLimited();
    }
    try {
      return await this.#login(password, totpCode, device);
    } finally {
      release();
    }
  }

  async #login(password: string, totpCode: string, device: NewDevice): Promise<SignedIn> {
    const account = this.#db.get<AccountRow>("SELECT * FROM account WHERE id = 1");
    const record: PasswordRecord | undefined = account
      ? { hash: account.password_hash, salt: account.password_salt, iterations: account.iterations }
      : undefined;
    // Always run both checks so the response time does not say which part was wrong.
    const passwordOk = record ? await verifyPassword(typeof password === "string" ? password : "", record) : false;
    const step = account?.totp_secret
      ? await verifyTotp(
          account.totp_secret,
          typeof totpCode === "string" ? totpCode : "",
          this.#clock.now(),
          account.totp_last_step,
        )
      : null;
    if (!account || !passwordOk || (account.totp_secret && step === null)) {
      this.#record("login", false);
      this.#log.warn("auth.login_failed");
      throw badCredentials();
    }
    // Burn the step; a concurrent login with the same code loses.
    const burned = !account.totp_secret
      ? 1
      : this.#db.run("UPDATE account SET totp_last_step = ? WHERE id = 1 AND totp_last_step < ?", step, step).changes;
    if (burned === 0) {
      this.#record("login", false);
      throw badCredentials();
    }
    this.#record("login", true);
    this.#log.info("auth.login", { clientKind: device.kind });
    return this.#newDevice(device);
  }

  // ---- sign-in by code (ADR 0035) ------------------------------------------------------------------------------------

  #pruneDeviceCodes(): void {
    const now = this.#clock.now();
    for (const [hash, code] of this.#deviceCodes) if (code.expiresAt <= now) this.#deviceCodes.delete(hash);
  }

  /** Starts a sign-in by code for a native device. The device code is answered once and only its hash is kept. */
  async startDeviceCode(device: NewDevice): Promise<{
    deviceCode: string;
    userCode: string;
    expiresIn: number;
    interval: number;
  }> {
    const deviceCode = toBase64Url(randomBytes(32));
    const hash = await sha256Hex(deviceCode);
    // No await from here to the entry being added, so requests that arrive together cannot all pass the limit.
    this.#pruneDeviceCodes();
    if (this.#deviceCodes.size >= DEVICE_CODE_MAX_PENDING) {
      this.#log.warn("auth.device_code_limit");
      throw new HttpError(429, "rate_limited", "Too many devices are waiting to sign in. Try again in 10 minutes.");
    }
    const taken = new Set([...this.#deviceCodes.values()].map((code) => code.userCode));
    let userCode = randomUserCode();
    while (taken.has(userCode)) userCode = randomUserCode();
    const now = this.#clock.now();
    this.#deviceCodes.set(hash, {
      userCode,
      label: device.label.trim().slice(0, 60),
      kind: device.kind,
      createdAt: now,
      expiresAt: now + DEVICE_CODE_TTL_MS,
      interval: DEVICE_CODE_INTERVAL_S,
      lastPollAt: 0,
      state: "pending",
    });
    this.#log.info("auth.device_code_started", { clientKind: device.kind });
    return {
      deviceCode,
      userCode: formatUserCode(userCode),
      expiresIn: DEVICE_CODE_TTL_MS / 1000,
      interval: DEVICE_CODE_INTERVAL_S,
    };
  }

  /**
   * The waiting device polls: answers its new credential once the owner approved, and errors (`authorization_pending`,
   * `slow_down`, `expired`, `denied`) until then. The device is created at this moment, so an approval nobody collects
   * leaves no credential behind.
   */
  async pollDeviceCode(deviceCode: string): Promise<SignedIn> {
    this.#pruneDeviceCodes();
    const hash = await sha256Hex(typeof deviceCode === "string" ? deviceCode : "");
    const code = this.#deviceCodes.get(hash);
    if (!code) throw new HttpError(400, "expired", "The code expired. Start the sign-in again.");
    const now = this.#clock.now();
    if (code.state === "denied") {
      this.#deviceCodes.delete(hash);
      throw new HttpError(403, "denied", "The sign-in was refused.");
    }
    if (code.state === "approved") {
      this.#deviceCodes.delete(hash);
      this.#log.info("auth.device_code_signed_in", { clientKind: code.kind });
      return this.#newDevice({ kind: code.kind, label: code.label });
    }
    // Half a second of slack for timers that fire a little early.
    if (now - code.lastPollAt < code.interval * 1000 - 500) {
      code.interval += 5;
      code.lastPollAt = now;
      throw new HttpError(400, "slow_down", `Poll at most every ${code.interval} seconds.`);
    }
    code.lastPollAt = now;
    throw new HttpError(400, "authorization_pending", "Waiting for the owner to approve the code.");
  }

  /** The waiting sign-in a typed code names. Wrong codes share one limit of five in 15 minutes. */
  #findDeviceCode(userCode: string): PendingDeviceCode {
    const release = this.#reserve("device_code");
    if (!release) {
      this.#log.warn("auth.rate_limited");
      throw rateLimited();
    }
    try {
      this.#pruneDeviceCodes();
      const canonical = normalizeUserCode(typeof userCode === "string" ? userCode : "");
      const found = canonical
        ? [...this.#deviceCodes.values()].find((code) => code.state === "pending" && code.userCode === canonical)
        : undefined;
      if (!found) {
        this.#record("device_code", false);
        this.#log.warn("auth.device_code_wrong");
        throw deviceCodeNotFound();
      }
      return found;
    } finally {
      release();
    }
  }

  lookupDeviceCode(userCode: string): { label: string; kind: ClientKind; createdAt: number } {
    const code = this.#findDeviceCode(userCode);
    return { label: code.label, kind: code.kind, createdAt: code.createdAt };
  }

  approveDeviceCode(userCode: string, label?: string): void {
    const code = this.#findDeviceCode(userCode);
    const renamed = label?.trim().slice(0, 60);
    if (renamed) code.label = renamed;
    code.state = "approved";
    this.#log.info("auth.device_code_approved", { clientKind: code.kind });
  }

  denyDeviceCode(userCode: string): void {
    const code = this.#findDeviceCode(userCode);
    code.state = "denied";
    this.#log.info("auth.device_code_denied", { clientKind: code.kind });
  }

  // ---- passkeys (ADR 0016) -------------------------------------------------------------------------------------------

  hasPasskeys(): boolean {
    return this.#passkeys.count() > 0;
  }

  passkeys(): PasskeyRecord[] {
    return this.#passkeys.list();
  }

  /** Adding a passkey asks for the password again, like turning on TOTP does. */
  async passkeyRegisterOptions(password: string, rp: RelyingParty) {
    await this.#checkPassword(password);
    return this.#passkeys.registerOptions(rp);
  }

  async passkeyRegister(rp: RelyingParty, challengeId: string, response: Record<string, unknown>, label = "") {
    const passkey = await this.#passkeys.register(rp, challengeId, response, label);
    this.#log.info("auth.passkey_added");
    return passkey;
  }

  renamePasskey(id: string, label: string): PasskeyRecord {
    return this.#passkeys.rename(id, label);
  }

  removePasskey(id: string): void {
    this.#passkeys.remove(id);
    this.#log.info("auth.passkey_removed");
  }

  async passkeyLoginOptions(rp: RelyingParty) {
    if (!this.hasPasskeys()) throw new HttpError(404, "no_passkeys", "No passkey is registered yet.");
    return this.#passkeys.loginOptions(rp);
  }

  /**
   * Signs in as a new device with a passkey. The passkey is a possession factor the person unlocked (user verification
   * is required), so it stands in for the password and the TOTP code. Failures share the password sign-in's limit.
   */
  async passkeyLogin(
    rp: RelyingParty,
    challengeId: string,
    response: Record<string, unknown>,
    device: NewDevice = WEB_DEVICE,
  ): Promise<SignedIn> {
    const release = this.#reserve("login");
    if (!release) {
      this.#log.warn("auth.rate_limited");
      throw rateLimited();
    }
    try {
      return await this.#passkeyLogin(rp, challengeId, response, device);
    } finally {
      release();
    }
  }

  async #passkeyLogin(
    rp: RelyingParty,
    challengeId: string,
    response: Record<string, unknown>,
    device: NewDevice,
  ): Promise<SignedIn> {
    const ok = await this.#passkeys.verifyLogin(rp, challengeId, response);
    if (!ok) {
      this.#record("login", false);
      this.#log.warn("auth.passkey_login_failed");
      throw new HttpError(401, "bad_passkey", "That passkey was not accepted.");
    }
    this.#record("login", true);
    this.#log.info("auth.passkey_login", { clientKind: device.kind });
    return this.#newDevice(device);
  }

  // ---- devices -------------------------------------------------------------------------------------------------------

  async #newDevice(device: NewDevice): Promise<SignedIn> {
    const token = toBase64Url(randomBytes(32));
    const hash = await sha256Hex(token);
    const id = `dev_${toBase64Url(randomBytes(10))
      .toLowerCase()
      .replace(/[^a-z0-9]/g, "")}`;
    const now = this.#clock.now();
    this.#db.run(
      "INSERT INTO auth_sessions (token_hash, id, label, client_kind, created_at, last_seen_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      hash,
      id,
      device.label.trim().slice(0, 60),
      device.kind,
      now,
      now,
      now + SESSION_TTL_MS,
    );
    return { token, deviceId: id };
  }

  /**
   * The live device a credential belongs to, or undefined; slides its 30-day expiry. `label` names a device that has
   * none yet (a sign-in from before devices existed, or a browser that sent no label), once.
   */
  async device(token: string | undefined, label?: string, onSlide?: () => void): Promise<DeviceRecord | undefined> {
    if (!token) return undefined;
    const hash = await sha256Hex(token);
    const row = this.#db.get<DeviceRow>("SELECT * FROM auth_sessions WHERE token_hash = ?", hash);
    const now = this.#clock.now();
    if (!row || row.revoked_at !== null || row.expires_at <= now) return undefined;
    try {
      if (now - row.last_seen_at > SLIDE_AFTER_MS) {
        this.#db.run(
          "UPDATE auth_sessions SET last_seen_at = ?, expires_at = ? WHERE token_hash = ?",
          now,
          now + SESSION_TTL_MS,
          hash,
        );
        row.last_seen_at = now;
        onSlide?.();
      }
      if (row.label === "" && label) {
        row.label = label.slice(0, 60);
        this.#db.run("UPDATE auth_sessions SET label = ? WHERE token_hash = ?", row.label, hash);
      }
    } catch (error) {
      // The credential is good whether or not this could be noted: a full disk must not lock the user out of what they
      // can still read, such as what takes the space.
      if (!isDiskFull(error)) throw error;
    }
    return toDevice(row);
  }

  /** Every live device, most recently seen first. */
  devices(): DeviceRecord[] {
    return this.#db
      .all<DeviceRow>(
        "SELECT * FROM auth_sessions WHERE revoked_at IS NULL AND expires_at > ? ORDER BY last_seen_at DESC, created_at DESC",
        this.#clock.now(),
      )
      .map(toDevice);
  }

  #findLive(id: string): DeviceRow | undefined {
    return this.#db.get<DeviceRow>(
      "SELECT * FROM auth_sessions WHERE id = ? AND revoked_at IS NULL AND expires_at > ?",
      id,
      this.#clock.now(),
    );
  }

  #live(id: string): DeviceRow {
    const row = this.#findLive(id);
    if (!row) throw new HttpError(404, "not_found", "No such device.");
    return row;
  }

  renameDevice(id: string, label: string): DeviceRecord {
    const row = this.#live(id);
    row.label = label.trim().slice(0, 60);
    if (row.label === "") throw new HttpError(400, "bad_request", "Give the device a name.");
    this.#db.run("UPDATE auth_sessions SET label = ? WHERE id = ?", row.label, id);
    return toDevice(row);
  }

  /** Revokes a device: its credential stops working at once. */
  revokeDevice(id: string): void {
    this.#live(id);
    this.#db.run("UPDATE auth_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", this.#clock.now(), id);
    this.#deviceRevoked(id);
    this.#log.info("auth.device_revoked");
  }

  /** Subscribes to revocation while the device is still live. Returns a function to unsubscribe. */
  watchDeviceRevocation(id: string, listener: () => void): (() => void) | undefined {
    // Recheck synchronously in case revocation raced the async credential lookup.
    if (!this.#findLive(id)) return undefined;
    const listeners = this.#revocationListeners.get(id) ?? new Set<() => void>();
    this.#revocationListeners.set(id, listeners);
    listeners.add(listener);
    return () => {
      if (listeners.delete(listener) && listeners.size === 0) this.#revocationListeners.delete(id);
    };
  }

  #deviceRevoked(id: string): void {
    const listeners = this.#revocationListeners.get(id);
    this.#revocationListeners.delete(id);
    for (const listener of listeners ?? []) listener();
  }

  async logout(token: string | undefined): Promise<void> {
    if (!token) return;
    const revoked = this.#db.get<{ id: string }>(
      "UPDATE auth_sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL RETURNING id",
      this.#clock.now(),
      await sha256Hex(token),
    );
    if (revoked) this.#deviceRevoked(revoked.id);
  }
}
