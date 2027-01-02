// The extension's socket to Rei Link on this computer (spec §4.2): it finds Rei Link on the first of ports 47610–47619
// that answers and proves it is paired, pairs once with the eight-character Crockford Base32 code Rei.app shows
// (ephemeral P-256 ECDH + PBKDF2/HKDF/AES-GCM; the code and secret never cross the socket in plaintext), then proves
// the stored secret both ways with HMAC-SHA256 on every connect. It reconnects with backoff while Rei Link is away,
// and pings while connected so Chrome keeps the service worker.
import {
  authHmac,
  type BrowserEvent,
  type BrowserInfo,
  type BrowserSettings,
  base64Url,
  constantTimeEqual,
  derivePairingKeys,
  deriveSharedSecret,
  type EphemeralKeyPair,
  type FromRelay,
  fromBase64Url,
  generateEphemeralKeyPair,
  isBase64Url32,
  normalizePairingCode,
  openSecret,
  pairingAad,
  pairingHmac,
  RELAY_PATH,
  RELAY_PORTS,
  randomBytes,
  randomNonce,
  type ToRelay,
} from "@rei/device-pairing";

export const SECRET_KEY = "reiLinkSecret";
const ANSWER_MS = 3_000;
const PING_MS = 20_000;
const BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 30_000] as const;

export type ConnectionState =
  /** No pairing yet: the popup asks for the code. */
  | { state: "unpaired" }
  | { state: "connecting" }
  | { state: "connected"; port: number }
  /** Rei Link is not running, or lending is off. */
  | { state: "offline" }
  /** Rei Link refused the code or the pairing; nothing retries until the owner pairs again. */
  | { state: "refused"; reason: string };

/** What the connection needs from its surroundings (the service worker passes the real ones). */
export interface ConnectionDeps {
  storage: {
    get(keys: string[]): Promise<Record<string, unknown>>;
    set(items: Record<string, unknown>): Promise<void>;
    remove(keys: string[]): Promise<void>;
  };
  browser: BrowserInfo;
  /** chrome.runtime.id: Rei Link pins the extension that paired. */
  extensionId: string;
  socket: (url: string) => SocketLike;
  onCall(method: string, params: Record<string, unknown>): Promise<unknown>;
  onBlocked(blocked: string[]): void;
  /** Rei Link's private staging folder for downloads, when it is connected. */
  onDownloadDir?(dir: string | undefined): void;
  /** Browser settings from Rei Link (tab placement), in `ready` and on later updates. */
  onSettings?(settings: BrowserSettings): void;
  /** The link to Rei Link closed after it was up, or the owner ended it: let go of every tab. */
  onDisconnect(): void;
  onState(state: ConnectionState): void;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/** The part of WebSocket the connection uses. */
export interface SocketLike {
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
  readonly readyState: number;
  send(data: string): void;
  close(): void;
}

const OPEN = 1;

interface PairAttempt {
  code: string;
  privateKey: CryptoKey;
  publicKey: Uint8Array;
  salt: Uint8Array;
  clientNonce: string;
}

type Mode = { kind: "hello"; secret: string } | { kind: "pair"; code: string };

interface ScanFailures {
  refusal?: string;
  pairProofFailed?: boolean;
  authProofFailed?: boolean;
}

type PortPhase =
  | "await_pair_challenge"
  | "verifying_pair_challenge"
  | "await_paired"
  | "verifying_paired"
  | "await_challenge"
  | "verifying_challenge"
  | "await_ready"
  | "connected";

interface PortContext {
  port: number;
  clientNonce: string;
  phase: PortPhase;
  channelKey?: Uint8Array;
  pairingServerNonce?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export class RelayConnection {
  readonly #deps: ConnectionDeps;
  #state: ConnectionState = { state: "connecting" };
  #socket: SocketLike | undefined;
  #timer: unknown;
  #ping: unknown;
  #attempt = 0;
  #mode: Mode | undefined;
  /** Bumped by every new start, so a late answer from an older attempt is ignored. */
  #generation = 0;

  constructor(deps: ConnectionDeps) {
    this.#deps = deps;
  }

  get state(): ConnectionState {
    return this.#state;
  }

  /** Connects with the stored secret, or waits for a pairing code when there is none. */
  async start(): Promise<void> {
    const secret = await this.#secret();
    if (!secret) {
      this.#stop();
      this.#set({ state: "unpaired" });
      return;
    }
    this.#stop();
    const generation = this.#generation;
    this.#activate(generation, { kind: "hello", secret });
  }

  /** Pairs with the eight-character Crockford Base32 code Rei.app shows (`XXXX-XXXX`, or without the hyphen). */
  async pair(code: string): Promise<void> {
    const normalized = normalizePairingCode(code);
    if (!normalized) {
      this.#stop();
      this.#set({
        state: "refused",
        reason:
          "The code is eight characters (XXXX-XXXX): from Rei under This Mac → Browser on a Mac, or from `rei-link browser pair` on Linux.",
      });
      return;
    }
    this.#stop();
    this.#activate(this.#generation, { kind: "pair", code: normalized });
  }

  /** Forgets the pairing and closes the socket. */
  async unpair(): Promise<void> {
    await this.#deps.storage.remove([SECRET_KEY]);
    this.#stop();
    this.#mode = undefined;
    this.#set({ state: "unpaired" });
  }

  send(frame: ToRelay): void {
    if (this.#socket?.readyState === OPEN && this.#state.state === "connected")
      this.#socket.send(JSON.stringify(frame));
  }

  event(event: BrowserEvent): void {
    this.send({ type: "event", event });
  }

  #activate(generation: number, mode: Mode): void {
    if (generation !== this.#generation) return;
    this.#mode = mode;
    this.#attempt = 0;
    this.#set({ state: "connecting" });
    this.#scan(mode, generation, 0, {});
  }

  /** Scans candidate ports from `index`, authenticating the chosen server before sending any credential proof. */
  #scan(mode: Mode, generation: number, index: number, failures: ScanFailures): void {
    if (generation !== this.#generation) return;
    const port = RELAY_PORTS[index];
    if (port === undefined) {
      this.#scanEnded(mode, generation, failures);
      return;
    }

    let currentMode: Mode = mode;
    const socket = this.#deps.socket(`ws://127.0.0.1:${port}${RELAY_PATH}`);
    this.#socket = socket;
    const context: PortContext =
      currentMode.kind === "pair"
        ? { port, clientNonce: "", phase: "await_pair_challenge" }
        : { port, clientNonce: randomNonce(), phase: "await_challenge" };
    let pairAttempt: PairAttempt | undefined;
    let finished = false;
    let ready = false;

    const finish = () => {
      if (finished) return;
      finished = true;
      this.#clearTimer();
      socket.onopen = socket.onerror = socket.onmessage = socket.onclose = null;
      socket.close();
      if (this.#socket === socket) this.#socket = undefined;
    };
    const current = () => !finished && generation === this.#generation && this.#socket === socket;
    const failPort = () => {
      if (finished) return;
      finish();
      if (generation !== this.#generation) return;
      this.#scan(currentMode, generation, index + 1, failures);
    };
    const arm = () => {
      this.#clearTimer();
      this.#timer = this.#deps.setTimeout(() => {
        if (current()) failPort();
      }, ANSWER_MS);
    };
    const send = (frame: ToRelay): boolean => {
      if (!current() || socket.readyState !== OPEN) {
        failPort();
        return false;
      }
      try {
        socket.send(JSON.stringify(frame));
      } catch {
        failPort();
        return false;
      }
      arm();
      return true;
    };
    const sendHello = (secret: string) => {
      currentMode = { kind: "hello", secret };
      this.#mode = currentMode;
      context.clientNonce = randomNonce();
      context.phase = "await_challenge";
      return send({
        type: "hello",
        extensionId: this.#deps.extensionId,
        browser: this.#deps.browser,
        clientNonce: context.clientNonce,
      });
    };

    socket.onerror = () => {
      if (!finished && !ready) failPort();
    };
    socket.onclose = () => {
      if (!ready) {
        if (!finished) failPort();
        return;
      }
      finished = true;
      this.#lost(currentMode, generation, socket);
    };
    socket.onopen = () => {
      if (!current()) return;
      if (currentMode.kind === "pair") {
        const code = currentMode.code;
        void (async () => {
          try {
            const ephemeral: EphemeralKeyPair = await generateEphemeralKeyPair();
            if (!current() || context.phase !== "await_pair_challenge" || currentMode.kind !== "pair") return;
            const attempt: PairAttempt = {
              code,
              privateKey: ephemeral.privateKey,
              publicKey: ephemeral.publicKey,
              salt: randomBytes(32),
              clientNonce: randomNonce(),
            };
            pairAttempt = attempt;
            context.clientNonce = attempt.clientNonce;
            send({
              type: "pair",
              id: this.#deps.extensionId,
              browser: this.#deps.browser,
              publicKey: base64Url(attempt.publicKey),
              salt: base64Url(attempt.salt),
              clientNonce: attempt.clientNonce,
            });
          } catch {
            if (current()) failPort();
          }
        })();
      } else {
        send({
          type: "hello",
          extensionId: this.#deps.extensionId,
          browser: this.#deps.browser,
          clientNonce: context.clientNonce,
        });
      }
    };
    socket.onmessage = (message) => {
      if (generation !== this.#generation || this.#socket !== socket || (finished && !ready)) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(message.data));
      } catch {
        failPort();
        return;
      }
      if (!isRecord(parsed) || typeof parsed.type !== "string") {
        failPort();
        return;
      }
      const frame = parsed as FromRelay;
      if (ready) {
        this.#handle(frame, socket);
        return;
      }
      void (async () => {
        try {
          if (frame.type === "pair_challenge") {
            if (
              currentMode.kind !== "pair" ||
              context.phase !== "await_pair_challenge" ||
              !pairAttempt ||
              pairAttempt.code !== currentMode.code ||
              typeof frame.publicKey !== "string" ||
              !isBase64Url32(frame.serverNonce) ||
              !isBase64Url32(frame.hmac)
            ) {
              failPort();
              return;
            }
            context.phase = "verifying_pair_challenge";
            const attempt = pairAttempt;
            const peerPublicKey = fromBase64Url(frame.publicKey);
            const shared = await deriveSharedSecret(attempt.privateKey, peerPublicKey);
            const keys = await derivePairingKeys(attempt.code, attempt.salt, shared);
            const serverProof = await pairingHmac(
              keys.confirmKey,
              "server",
              port,
              RELAY_PATH,
              attempt.clientNonce,
              frame.serverNonce,
            );
            if (!current()) return;
            if (!constantTimeEqual(frame.hmac, serverProof)) {
              // A wrong code and a local impostor look the same here. Drop before sending any proof and try the
              // next candidate port.
              failures.pairProofFailed = true;
              failPort();
              return;
            }
            const clientProof = await pairingHmac(
              keys.confirmKey,
              "client",
              port,
              RELAY_PATH,
              attempt.clientNonce,
              frame.serverNonce,
            );
            if (!current()) return;
            context.channelKey = keys.channelKey;
            context.pairingServerNonce = frame.serverNonce;
            context.phase = "await_paired";
            send({ type: "pair_auth", hmac: clientProof });
            return;
          }
          if (frame.type === "paired") {
            if (
              currentMode.kind !== "pair" ||
              context.phase !== "await_paired" ||
              !pairAttempt ||
              !context.channelKey ||
              !context.pairingServerNonce ||
              typeof frame.iv !== "string" ||
              typeof frame.ciphertext !== "string" ||
              typeof frame.tag !== "string"
            ) {
              failPort();
              return;
            }
            context.phase = "verifying_paired";
            const attempt = pairAttempt;
            const channelKey = context.channelKey;
            const aad = pairingAad(port, RELAY_PATH, attempt.clientNonce, context.pairingServerNonce);
            const secret = await openSecret(
              { iv: frame.iv, ciphertext: frame.ciphertext, tag: frame.tag },
              channelKey,
              aad,
            );
            if (!current()) return;
            if (secret.length === 0) {
              failPort();
              return;
            }
            await this.#deps.storage.set({ [SECRET_KEY]: secret });
            if (!current()) return;
            // From here on this is an ordinary paired connection that still has to pass the mutual HMAC challenge.
            if (!sendHello(secret)) return;
            return;
          }
          if (frame.type === "challenge") {
            if (
              context.phase !== "await_challenge" ||
              !isBase64Url32(frame.serverNonce) ||
              !isBase64Url32(frame.hmac)
            ) {
              failPort();
              return;
            }
            context.phase = "verifying_challenge";
            const secret = currentMode.kind === "hello" ? currentMode.secret : undefined;
            if (!secret) {
              failPort();
              return;
            }
            const serverProof = await authHmac(
              secret,
              "server",
              port,
              RELAY_PATH,
              context.clientNonce,
              frame.serverNonce,
            );
            if (!current()) return;
            if (!constantTimeEqual(frame.hmac, serverProof)) {
              // Never send clientHmac to a server that could not prove it knows the paired secret.
              failures.authProofFailed = true;
              failPort();
              return;
            }
            const clientProof = await authHmac(
              secret,
              "client",
              port,
              RELAY_PATH,
              context.clientNonce,
              frame.serverNonce,
            );
            if (!current()) return;
            context.phase = "await_ready";
            send({ type: "auth", hmac: clientProof });
            return;
          }
          if (frame.type === "ready") {
            if (context.phase !== "await_ready" || currentMode.kind !== "hello") {
              failPort();
              return;
            }
            finished = true;
            ready = true;
            context.phase = "connected";
            this.#clearTimer();
            this.#attempt = 0;
            this.#socket = socket;
            this.#mode = currentMode;
            this.#set({ state: "connected", port });
            this.#deps.onBlocked(Array.isArray(frame.blocked) ? frame.blocked : []);
            this.#deps.onDownloadDir?.(typeof frame.downloadDir === "string" ? frame.downloadDir : undefined);
            if (isRecord(frame.settings)) this.#deps.onSettings?.(frame.settings as BrowserSettings);
            this.#keepAlive(socket);
            return;
          }
          if (frame.type === "refused") {
            failures.refusal = typeof frame.reason === "string" ? frame.reason : "Rei refused the browser.";
            failPort();
            return;
          }
          failPort();
        } catch {
          if (current()) {
            failPort();
          }
        }
      })();
    };
  }

  #scanEnded(mode: Mode, generation: number, failures: ScanFailures): void {
    if (generation !== this.#generation) return;
    if (mode.kind === "pair") {
      if (failures.pairProofFailed) {
        this.#set({
          state: "refused",
          reason:
            "That code is not the one Rei shows, or Rei Link is not the one answering. Check the code and try again.",
        });
        return;
      }
      if (failures.refusal !== undefined) {
        this.#set({ state: "refused", reason: failures.refusal });
        return;
      }
    } else {
      if (failures.refusal !== undefined) {
        // A refusal before the server proved its HMAC is unauthenticated: keep the stored secret so an impostor
        // cannot wipe the pairing. Explicit unpair (or re-pairing) is what forgets it.
        this.#set({ state: "refused", reason: failures.refusal });
        return;
      }
      if (failures.authProofFailed) {
        this.#set({
          state: "refused",
          reason:
            "Rei Link could not prove it is paired with this browser. Pair it again (This Mac → Browser in Rei on a Mac, `rei-link browser pair` on Linux).",
        });
        return;
      }
    }
    this.#set({ state: "offline" });
    this.#retry(this.#mode ?? mode, generation);
  }

  #handle(frame: FromRelay, socket: SocketLike): void {
    if (frame.type === "blocked") this.#deps.onBlocked(frame.blocked);
    else if (frame.type === "settings") this.#deps.onSettings?.(frame.settings);
    else if (frame.type === "call")
      void this.#deps.onCall(frame.method, frame.params ?? {}).then(
        (result) =>
          socket.readyState === OPEN &&
          socket.send(JSON.stringify({ type: "result", id: frame.id, result: result ?? {} })),
        (error: unknown) =>
          socket.readyState === OPEN &&
          socket.send(
            JSON.stringify({
              type: "error",
              id: frame.id,
              message: error instanceof Error ? error.message : String(error),
            }),
          ),
      );
  }

  #lost(mode: Mode, generation: number, socket: SocketLike): void {
    if (generation !== this.#generation || this.#socket !== socket) return;
    this.#socket = undefined;
    this.#stopPing();
    this.#clearTimer();
    this.#deps.onDisconnect();
    this.#set({ state: "offline" });
    this.#retry(this.#mode ?? mode, generation);
  }

  #retry(mode: Mode, generation: number): void {
    const delay = BACKOFF_MS[Math.min(this.#attempt, BACKOFF_MS.length - 1)]!;
    this.#attempt++;
    this.#timer = this.#deps.setTimeout(() => {
      if (generation !== this.#generation) return;
      this.#set({ state: "connecting" });
      this.#scan(this.#mode ?? mode, generation, 0, {});
    }, delay);
  }

  #keepAlive(socket: SocketLike): void {
    this.#stopPing();
    const tick = () => {
      if (socket.readyState !== OPEN) return;
      socket.send(JSON.stringify({ type: "ping" }));
      this.#ping = this.#deps.setTimeout(tick, PING_MS);
    };
    this.#ping = this.#deps.setTimeout(tick, PING_MS);
  }

  #stop(): void {
    this.#generation++;
    this.#mode = undefined;
    this.#clearTimer();
    this.#stopPing();
    const socket = this.#socket;
    this.#socket = undefined;
    if (socket) {
      socket.onclose = socket.onerror = socket.onmessage = socket.onopen = null;
      socket.close();
    }
    if (this.#state.state === "connected") this.#deps.onDisconnect();
  }

  #clearTimer(): void {
    if (this.#timer !== undefined) this.#deps.clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  #stopPing(): void {
    if (this.#ping !== undefined) this.#deps.clearTimeout(this.#ping);
    this.#ping = undefined;
  }

  async #secret(): Promise<string | undefined> {
    const stored = (await this.#deps.storage.get([SECRET_KEY]))[SECRET_KEY];
    return typeof stored === "string" && stored !== "" ? stored : undefined;
  }

  #set(state: ConnectionState): void {
    this.#state = state;
    this.#deps.onState(state);
  }
}
