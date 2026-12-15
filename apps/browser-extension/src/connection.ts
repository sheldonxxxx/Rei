// The extension's socket to Rei Link on this Mac (spec §4.5): it finds Rei Link on the first of ports 47610–47619
// that answers, pairs once with the six-digit code Rei.app shows, then says hello with the stored secret every time.
// It reconnects with backoff while Rei Link is away, and pings while connected so Chrome keeps the service worker.
import {
  type BrowserEvent,
  type BrowserInfo,
  type BrowserSettings,
  type FromRelay,
  RELAY_PATH,
  RELAY_PORTS,
  type ToRelay,
} from "./wire.ts";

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
  /** The link to Rei Link closed after it was up: let go of every tab. */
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

export class RelayConnection {
  readonly #deps: ConnectionDeps;
  #state: ConnectionState = { state: "connecting" };
  #socket: SocketLike | undefined;
  #timer: unknown;
  #ping: unknown;
  #attempt = 0;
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
      this.#set({ state: "unpaired" });
      return;
    }
    this.#connect({ type: "hello", secret, browser: this.#deps.browser });
  }

  /** Pairs with the code Rei.app shows (six digits). */
  pair(code: string): void {
    const trimmed = code.replace(/\s+/g, "");
    if (!/^\d{6}$/.test(trimmed)) {
      this.#set({ state: "refused", reason: "The code is the six digits Rei shows under This Mac → Browser." });
      return;
    }
    this.#connect({ type: "pair", code: trimmed, browser: this.#deps.browser, id: this.#deps.extensionId });
  }

  /** Forgets the pairing and closes the socket. */
  async unpair(): Promise<void> {
    await this.#deps.storage.remove([SECRET_KEY]);
    this.#stop();
    this.#set({ state: "unpaired" });
  }

  send(frame: ToRelay): void {
    if (this.#socket?.readyState === OPEN && this.#state.state === "connected")
      this.#socket.send(JSON.stringify(frame));
  }

  event(event: BrowserEvent): void {
    this.send({ type: "event", event });
  }

  /** Tries each port in turn with `first` as the opening frame. */
  #connect(first: ToRelay): void {
    this.#stop();
    const generation = ++this.#generation;
    this.#set({ state: "connecting" });
    const tryPort = (index: number) => {
      if (generation !== this.#generation) return;
      const port = RELAY_PORTS[index];
      if (port === undefined) {
        this.#set({ state: "offline" });
        this.#retry(first, generation);
        return;
      }
      let answered = false;
      let ready = false;
      const socket = this.#deps.socket(`ws://127.0.0.1:${port}${RELAY_PATH}`);
      this.#socket = socket;
      const next = () => {
        if (answered) return;
        answered = true;
        this.#clearTimer();
        socket.onclose = socket.onerror = socket.onmessage = null;
        socket.close();
        tryPort(index + 1);
      };
      socket.onerror = next;
      socket.onclose = () => {
        if (!ready) return next();
        this.#lost(first, generation);
      };
      socket.onopen = () => {
        socket.send(JSON.stringify(first));
        this.#timer = this.#deps.setTimeout(next, ANSWER_MS);
      };
      socket.onmessage = (message) => {
        let frame: FromRelay;
        try {
          frame = JSON.parse(String(message.data)) as FromRelay;
        } catch {
          return next();
        }
        if (!ready) {
          if (frame.type === "paired") {
            void this.#deps.storage.set({ [SECRET_KEY]: frame.secret });
            // Reconnecting after this says hello with the new secret.
            first = { type: "hello", secret: frame.secret, browser: this.#deps.browser };
            return;
          }
          if (frame.type === "refused") {
            answered = true;
            this.#clearTimer();
            socket.onclose = null;
            socket.close();
            if (first.type === "hello") void this.#deps.storage.remove([SECRET_KEY]);
            this.#set({ state: "refused", reason: frame.reason });
            return;
          }
          if (frame.type !== "ready") return next();
          answered = ready = true;
          this.#clearTimer();
          this.#attempt = 0;
          this.#set({ state: "connected", port });
          this.#deps.onBlocked(frame.blocked);
          this.#deps.onDownloadDir?.(frame.downloadDir);
          if (frame.settings) this.#deps.onSettings?.(frame.settings);
          this.#keepAlive(socket);
          return;
        }
        this.#handle(frame, socket);
      };
    };
    tryPort(0);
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

  #lost(first: ToRelay, generation: number): void {
    if (generation !== this.#generation) return;
    this.#socket = undefined;
    this.#stopPing();
    this.#deps.onDisconnect();
    this.#set({ state: "offline" });
    this.#retry(first, generation);
  }

  #retry(first: ToRelay, generation: number): void {
    const delay = BACKOFF_MS[Math.min(this.#attempt, BACKOFF_MS.length - 1)]!;
    this.#attempt++;
    this.#timer = this.#deps.setTimeout(() => {
      if (generation === this.#generation) this.#connect(first);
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
    this.#clearTimer();
    this.#stopPing();
    const socket = this.#socket;
    this.#socket = undefined;
    if (socket) {
      socket.onclose = socket.onerror = socket.onmessage = socket.onopen = null;
      socket.close();
    }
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
