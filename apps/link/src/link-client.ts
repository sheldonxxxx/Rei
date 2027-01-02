// The device link (docs/device-link.md), as the Mac's LinkClient holds it: one WebSocket to the server while lending is
// on. It says what this machine lends, answers the server's calls through the channel handlers registered for them,
// and carries byte streams and file transfers. It reconnects with backoff, stops for good when the server refuses or
// revokes the credential (4401, 4410), and waits a minute when another copy took the link (4409).
import { createReadStream } from "node:fs";
import { compile } from "@earendil-works/pi-schema";
import type { Logger } from "@rei/logging";
import {
  DEVICE_LINK_PATH,
  DEVICE_LINK_PROTOCOL,
  type DeviceOffers,
  decodeStreamFrame,
  encodeStreamFrame,
  LINK_CLOSE_REPLACED,
  LINK_CLOSE_REVOKED,
  LIVE_CLOSE_DENIED,
  NO_OFFERS,
  type ServerToDevice,
  ServerToDeviceSchema,
  STREAM_CHUNK_BYTES,
} from "@rei/protocol";
import WebSocket, { type RawData } from "ws";

/** A call this machine refused or could not do. `message` reaches the agent as it stands: write it for a reader. */
export type LinkErrorCode = "refused" | "unavailable" | "not_found" | "too_large" | "timeout" | "cancelled" | "failed";
export class LinkCallError extends Error {
  readonly code: LinkErrorCode;
  constructor(code: LinkErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export type CallHandler = (channel: string, method: string, params: unknown, signal: AbortSignal) => Promise<unknown>;

export interface LinkStream {
  onData: (data: Uint8Array) => void;
  onClose: () => void;
}

export type LinkState = "off" | "connecting" | "lending" | "signed_out";

export interface LinkTarget {
  origin: string;
  token: string;
}

export interface LinkClientOptions {
  version: string;
  log: Logger;
  /** Called when the server refused or revoked the credential: sign in again. */
  onSignedOut?: (reason: "denied" | "revoked") => void;
  onChange?: () => void;
  /** Backoff in milliseconds for a given attempt (tests shorten it). */
  backoff?: (attempt: number) => number;
  replacedDelayMs?: number;
  /** Interval between keepalive pings (default 25s). */
  pingMs?: number;
  /** Close and reconnect when no traffic/ping/pong arrives within this window (default 75s). */
  deadMs?: number;
  /** WebSocket opening handshake timeout (default 15s). */
  handshakeTimeoutMs?: number;
}

const checkFrame = compile(ServerToDeviceSchema);
const MAX_MESSAGE_BYTES = 64 * 1024 * 1024;
const defaultBackoff = (attempt: number) => Math.min(60_000, 1000 * 2 ** attempt) * (0.75 + Math.random() * 0.5);

const randomStreamId = () => {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
};

export class LinkClient {
  state: LinkState = "off";
  label: string | undefined;
  deviceId: string | undefined;
  problem: string | undefined;
  transferBytes = 0;
  connectedAt: number | undefined;

  readonly #options: LinkClientOptions;
  #target: LinkTarget | undefined;
  #offers: DeviceOffers = NO_OFFERS;
  /** The offers this connection's hello carried: ones set before the welcome are sent after it. */
  #helloOffers: DeviceOffers = NO_OFFERS;
  #socket: WebSocket | undefined;
  #generation = 0;
  #attempt = 0;
  #retry: NodeJS.Timeout | undefined;
  #watchdog: NodeJS.Timeout | undefined;
  #lastActivity = 0;
  readonly #handlers = new Map<string, CallHandler>();
  readonly #calls = new Map<string, { abort: AbortController; background: boolean }>();
  readonly #streams = new Map<string, LinkStream>();
  #fileQueue: Promise<void> = Promise.resolve();
  /** The streams of a link that closes are being ended; what that calls back may not open the next link. */
  #ending = false;

  constructor(options: LinkClientOptions) {
    this.#options = options;
  }

  /** Calls in flight that are agent activity (idle browser polling does not count). */
  get busy(): number {
    let n = 0;
    for (const call of this.#calls.values()) if (!call.background) n++;
    return n;
  }

  /** A handler for calls on a channel: `env`, `env-outside`, `browser`, or `mcp` for every `mcp:<key>`. */
  handle(channel: string, handler: CallHandler): void {
    this.#handlers.set(channel, handler);
  }

  /** Routes binary frames on `id` to `stream` until either side closes it. */
  openStream(id: string, stream: LinkStream): void {
    this.#streams.set(id, stream);
  }

  /** Bytes queued on the open WebSocket awaiting flush. */
  get bufferedAmount(): number {
    return this.#socket?.readyState === WebSocket.OPEN ? this.#socket.bufferedAmount : 0;
  }

  /** Sends data on a stream in frames of at most 1 MiB. */
  send(id: string, data: Uint8Array, onDrain?: () => void): void {
    const socket = this.#socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    if (data.length === 0) {
      onDrain?.();
      return;
    }
    for (let offset = 0; offset < data.length; offset += STREAM_CHUNK_BYTES) {
      const chunk = data.subarray(offset, offset + STREAM_CHUNK_BYTES);
      const isLast = offset + STREAM_CHUNK_BYTES >= data.length;
      socket.send(encodeStreamFrame(id, chunk), (error) => {
        if (error) return;
        if (isLast) onDrain?.();
      });
    }
  }

  /** Ends a stream on both sides. */
  closeStream(id: string): void {
    const stream = this.#streams.get(id);
    if (!stream) return;
    this.#streams.delete(id);
    const socket = this.#socket;
    if (socket?.readyState === WebSocket.OPEN) socket.send(encodeStreamFrame(id, new Uint8Array()), () => {});
    stream.onClose();
  }

  sendEvent(channel: string, event: unknown): void {
    this.#frame({ type: "event", channel, event });
  }

  /**
   * Sends an event followed by a file: announces the transfer, streams the file in 1 MiB chunks with backpressure,
   * then closes the stream. Transfers go one at a time; one queued for an old connection is dropped.
   */
  sendFileEvent(channel: string, event: unknown, file: { path: string; size: number; sha256: string }): Promise<void> {
    const generation = this.#generation;
    const run = async () => {
      const socket = this.#socket;
      if (generation !== this.#generation || !socket || socket.readyState !== WebSocket.OPEN) return;
      const stream = randomStreamId();
      await new Promise<void>((resolve, reject) =>
        socket.send(
          JSON.stringify({ type: "event", channel, event, transfer: { stream, size: file.size, sha256: file.sha256 } }),
          (error) => (error ? reject(error) : resolve()),
        ),
      );
      try {
        for await (const chunk of createReadStream(file.path, { highWaterMark: STREAM_CHUNK_BYTES })) {
          if (generation !== this.#generation || this.#socket !== socket || socket.readyState !== WebSocket.OPEN)
            return;
          await new Promise<void>((resolve, reject) =>
            socket.send(encodeStreamFrame(stream, chunk as Uint8Array), (error) => (error ? reject(error) : resolve())),
          );
        }
      } finally {
        if (generation === this.#generation && this.#socket === socket && socket.readyState === WebSocket.OPEN)
          socket.send(encodeStreamFrame(stream, new Uint8Array()), () => {});
      }
    };
    this.#fileQueue = this.#fileQueue.then(run, run).catch(() => {});
    return this.#fileQueue;
  }

  /** Opens, updates or closes the link. `target` undefined closes it; a new origin or token reconnects. */
  set(target: LinkTarget | undefined, offers: DeviceOffers): void {
    const changedTarget = target?.origin !== this.#target?.origin || target?.token !== this.#target?.token;
    const changedOffers = JSON.stringify(offers) !== JSON.stringify(this.#offers);
    this.#target = target;
    this.#offers = offers;
    if (this.#ending) return;
    if (!target) {
      this.#disconnect();
      this.state = "off";
      this.problem = undefined;
      this.#changed();
      return;
    }
    if (changedTarget || !this.#socket) {
      if (changedTarget) this.#attempt = 0;
      if (changedTarget || !this.#retry) this.#connect();
    } else if (changedOffers && this.state === "lending") {
      this.#frame({ type: "offers", offers });
    }
  }

  /** Closes the link for good, as on shutdown. */
  close(): void {
    this.#target = undefined;
    this.#disconnect();
    this.#target = undefined;
    this.state = "off";
    this.#changed();
  }

  #connect(): void {
    this.#disconnect();
    const target = this.#target;
    if (!target) return;
    const url = new URL(DEVICE_LINK_PATH, target.origin);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(url, {
      headers: { authorization: `Bearer ${target.token}` },
      maxPayload: MAX_MESSAGE_BYTES,
      perMessageDeflate: false,
      followRedirects: false,
      handshakeTimeout: this.#options.handshakeTimeoutMs ?? 15_000,
    });
    this.#socket = socket;
    const generation = ++this.#generation;
    const pingMs = this.#options.pingMs ?? 25_000;
    const deadMs = this.#options.deadMs ?? 75_000;
    this.state = "connecting";
    this.#changed();
    socket.on("open", () => {
      if (generation !== this.#generation) return;
      this.#lastActivity = Date.now();
      clearInterval(this.#watchdog);
      const intervalMs = Math.max(10, Math.min(pingMs, deadMs));
      this.#watchdog = setInterval(() => {
        if (generation !== this.#generation || this.#socket !== socket) {
          clearInterval(this.#watchdog);
          this.#watchdog = undefined;
          return;
        }
        const idleMs = Date.now() - this.#lastActivity;
        if (idleMs >= deadMs) {
          this.problem = "The link stopped responding.";
          this.#options.log.warn("link.timeout", { idleMs });
          clearInterval(this.#watchdog);
          this.#watchdog = undefined;
          socket.terminate();
          return;
        }
        if (socket.readyState === WebSocket.OPEN) {
          try {
            socket.ping();
          } catch {
            socket.terminate();
          }
        }
      }, intervalMs);
      this.#watchdog.unref?.();
      this.#helloOffers = this.#offers;
      this.#frame({
        type: "hello",
        protocol: DEVICE_LINK_PROTOCOL,
        client: { kind: "linux", version: this.#options.version },
        offers: this.#offers,
      });
    });
    socket.on("ping", () => {
      if (generation === this.#generation) this.#lastActivity = Date.now();
    });
    socket.on("pong", () => {
      if (generation === this.#generation) this.#lastActivity = Date.now();
    });
    socket.on("message", (data: RawData, isBinary: boolean) => {
      if (generation !== this.#generation) return;
      this.#lastActivity = Date.now();
      const bytes = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
      if (isBinary) this.#binary(bytes);
      else this.#text(bytes.toString("utf8"));
    });
    socket.on("close", (code: number, reason: Buffer) => {
      if (generation !== this.#generation) return;
      this.#closed(code, reason.toString("utf8"));
    });
    socket.on("error", (error: Error) => {
      if (generation !== this.#generation) return;
      this.problem = error.message;
      this.#options.log.warn("link.error", { code: (error as NodeJS.ErrnoException).code ?? "socket" });
    });
  }

  #text(text: string): void {
    let frame: ServerToDevice;
    try {
      const parsed: unknown = JSON.parse(text);
      if (!checkFrame.check(parsed)) return;
      frame = parsed as ServerToDevice;
    } catch {
      return;
    }
    switch (frame.type) {
      case "welcome":
        this.label = frame.label;
        this.deviceId = frame.deviceId;
        this.transferBytes = frame.limits.transferBytes;
        this.#attempt = 0;
        this.state = "lending";
        this.problem = undefined;
        this.connectedAt = Date.now();
        this.#options.log.info("link.connected");
        // Offers set while waiting for the welcome were not sent: the server still holds the hello's.
        if (JSON.stringify(this.#offers) !== JSON.stringify(this.#helloOffers))
          this.#frame({ type: "offers", offers: this.#offers });
        this.#changed();
        return;
      case "call":
        this.#call(frame.id, frame.channel, frame.method, frame.params);
        return;
      case "cancel": {
        const call = this.#calls.get(frame.id);
        if (!call) return;
        this.#calls.delete(frame.id);
        call.abort.abort();
        if (!call.background) this.#changed();
        return;
      }
    }
  }

  #call(id: string, channel: string, method: string, params: unknown): void {
    const name = channel.split(":", 1)[0] ?? channel;
    const handler = this.#handlers.get(name);
    if (!handler) {
      this.#frame({ type: "error", id, code: "unavailable", message: "This machine does not lend that." });
      return;
    }
    const background =
      channel === "browser" &&
      method === "tab.send" &&
      (params as { background?: unknown } | null)?.background === true;
    const abort = new AbortController();
    this.#calls.set(id, { abort, background });
    if (!background) this.#changed();
    void (async () => {
      let reply: unknown;
      try {
        reply = { type: "result", id, result: (await handler(channel, method, params, abort.signal)) ?? {} };
      } catch (error) {
        if (error instanceof LinkCallError) reply = { type: "error", id, code: error.code, message: error.message };
        else if (abort.signal.aborted)
          reply = { type: "error", id, code: "cancelled", message: "The call was cancelled." };
        else reply = { type: "error", id, code: "failed", message: (error as Error).message.slice(0, 1000) };
      }
      const finished = this.#calls.get(id);
      if (!finished || finished.abort !== abort) return;
      this.#calls.delete(id);
      this.#frame(reply);
      if (!finished.background) this.#changed();
    })();
  }

  #binary(bytes: Uint8Array): void {
    const frame = decodeStreamFrame(bytes);
    const stream = frame && this.#streams.get(frame.stream);
    if (!frame || !stream) return;
    if (frame.data.length === 0) {
      this.#streams.delete(frame.stream);
      stream.onClose();
    } else {
      stream.onData(frame.data);
    }
  }

  #closed(code: number, reason: string): void {
    this.#disconnect();
    this.#options.log.info("link.closed", { code });
    if (code === LIVE_CLOSE_DENIED || code === LINK_CLOSE_REVOKED || reason === "denied" || reason === "revoked") {
      const why = code === LINK_CLOSE_REVOKED || reason === "revoked" ? "revoked" : "denied";
      this.#target = undefined;
      this.state = "signed_out";
      this.problem =
        why === "revoked"
          ? "This machine was signed out on the server. Run: rei-link login"
          : "The server refused this machine's sign-in. Run: rei-link login";
      this.#changed();
      this.#options.onSignedOut?.(why);
      return;
    }
    if (code === LINK_CLOSE_REPLACED || reason === "replaced") {
      this.problem = "Another copy of Rei Link took over this machine's link.";
      this.#scheduleRetry(this.#options.replacedDelayMs ?? 60_000);
      return;
    }
    if (!this.problem) this.problem = `The link closed (${code}).`;
    this.#scheduleRetry((this.#options.backoff ?? defaultBackoff)(this.#attempt));
    this.#attempt++;
  }

  #scheduleRetry(ms: number): void {
    this.state = this.#target ? "connecting" : "off";
    this.#changed();
    clearTimeout(this.#retry);
    this.#retry = setTimeout(() => {
      this.#retry = undefined;
      if (this.#target && !this.#socket) this.#connect();
    }, ms);
    this.#retry.unref?.();
  }

  #disconnect(): void {
    clearTimeout(this.#retry);
    this.#retry = undefined;
    clearInterval(this.#watchdog);
    this.#watchdog = undefined;
    this.#generation++;
    this.#fileQueue = Promise.resolve();
    const socket = this.#socket;
    this.#socket = undefined;
    if (socket) {
      socket.removeAllListeners("open");
      socket.removeAllListeners("message");
      socket.removeAllListeners("ping");
      socket.removeAllListeners("pong");
      socket.on("error", () => {});
      if (socket.readyState === WebSocket.OPEN) socket.close(1000);
      else socket.terminate();
    }
    for (const call of this.#calls.values()) call.abort.abort();
    this.#calls.clear();
    const ended = [...this.#streams.values()];
    this.#streams.clear();
    this.#ending = true;
    try {
      for (const stream of ended) stream.onClose();
    } finally {
      this.#ending = false;
    }
    this.connectedAt = undefined;
  }

  #frame(frame: unknown): void {
    const socket = this.#socket;
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(frame), () => {});
  }

  #changed(): void {
    this.#options.onChange?.();
  }
}
