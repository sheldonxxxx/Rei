// The device links (ADR 0033, docs/device-link.md): one open WebSocket per device, which says what the device lends and
// carries the server's calls, byte streams and the device's file transfers. The socket itself lives in
// src/node/device-link.ts; this registry only sees text and binary frames, so it stays free of Node.

import { compile } from "@earendil-works/pi-schema";
import {
  DEVICE_LINK_PROTOCOL,
  type DeviceLinkState,
  type DeviceOffers,
  type DeviceToServer,
  DeviceToServerSchema,
  decodeStreamFrame,
  encodeStreamFrame,
  LINK_CLOSE_REPLACED,
  type LinkErrorCode,
  type ServerToDevice,
  STREAM_CHUNK_BYTES,
} from "@rei/protocol";
import type { StagedFile, UploadSpool } from "../storage/upload-spool.ts";
import type { Clock } from "../util/clock.ts";
import { randomBytes, sha256Hex, toHex } from "../util/encoding.ts";
import type { Logger } from "../util/log.ts";

/** What the registry needs from an open WebSocket. */
export interface LinkSocket {
  sendText(text: string): void;
  sendBinary(bytes: Uint8Array): void;
  close(code: number, reason: string): void;
}

/** The node layer feeds a connection's frames through this. */
export interface LinkConnection {
  text(text: string): void;
  binary(bytes: Uint8Array): void;
  /** The socket closed, for any reason. */
  closed(): void;
}

/** A call the device refused or could not answer; the message is meant for the model as it stands. */
export class LinkCallError extends Error {
  readonly code: LinkErrorCode;
  constructor(code: LinkErrorCode, message: string) {
    super(message);
    this.name = "LinkCallError";
    this.code = code;
  }
}

/** A byte stream to a program on the device (pi-env, an MCP server). */
export interface DeviceStream {
  readonly id: string;
  write(bytes: Uint8Array): void;
  /** Ends the stream on both sides. */
  close(): void;
  /** Data that arrived before the first listener is delivered to it. */
  onData(listener: (bytes: Uint8Array) => void): void;
  /** Once: "closed" when the device ended the stream, or why it ended otherwise. */
  onEnd(listener: (reason: string) => void): void;
}

/** An event a device sent, with the file that followed it when there was one. */
export interface DeviceEvent {
  event: unknown;
  /** Legacy in-memory bytes when no transfer spool is configured. */
  file?: Uint8Array;
  /** Streamed, verified staging file on disk (production path). */
  staged?: StagedFile;
  /** Why the announced file did not arrive whole. */
  fileError?: string;
}

export interface DeviceLinksDeps {
  clock: Clock;
  log: Logger;
  /** Where incoming transfer chunks are staged while their SHA-256 is checked (production: disk spool). */
  spool?: UploadSpool;
  /**
   * The largest file transfer accepted (default 100 MiB; Settings → Runtime). Read when a device links and when a
   * transfer is announced, so a change reaches a device the next time it links.
   */
  transferLimitBytes?: number | (() => number);
}

const DEFAULT_TRANSFER_LIMIT = 100 * 1024 * 1024;
const OFFLINE = "The device is offline.";
/** How long a new connection may take to say `hello`. */
const HELLO_TIMEOUT_MS = 30_000;
const checkFrame = compile(DeviceToServerSchema);

interface PendingCall {
  resolve(value: unknown): void;
  reject(error: LinkCallError): void;
}

interface StreamState {
  ended: boolean;
  buffered: Uint8Array[];
  data?: (bytes: Uint8Array) => void;
  end?: (reason: string) => void;
  endReason?: string;
}

interface ChunkQueue {
  iterable: AsyncIterable<Uint8Array>;
  push(chunk: Uint8Array): void;
  end(): void;
  fail(error: Error): void;
}

interface Transfer {
  channel: string;
  event: unknown;
  size: number;
  sha256: string;
  chunks?: Uint8Array[];
  staging?: { queue: ChunkQueue; staged: Promise<StagedFile> };
  received: number;
  failed?: string;
}

/** A pull-based async chunk source fed by incoming binary frames: spool.stage writes each chunk as it arrives. */
function chunkQueue(): ChunkQueue {
  const buffered: Uint8Array[] = [];
  let ended = false;
  let failure: Error | undefined;
  let wake: (() => void) | undefined;
  const notify = () => {
    const next = wake;
    wake = undefined;
    next?.();
  };
  async function* iterate(): AsyncGenerator<Uint8Array> {
    for (;;) {
      while (buffered.length === 0 && !ended && !failure) await new Promise<void>((resolve) => (wake = resolve));
      if (failure) throw failure;
      if (buffered.length > 0) {
        yield buffered.shift()!;
        continue;
      }
      if (ended) return;
    }
  }
  return {
    iterable: iterate(),
    push(chunk) {
      if (ended || failure) return;
      buffered.push(chunk);
      notify();
    },
    end() {
      ended = true;
      notify();
    },
    fail(error) {
      failure = error;
      notify();
    },
  };
}

interface Link {
  readonly deviceId: string;
  readonly label: string;
  readonly socket: LinkSocket;
  readonly connectedAt: number;
  online: boolean;
  closed: boolean;
  offers: DeviceOffers | undefined;
  readonly calls: Map<string, PendingCall>;
  readonly streams: Map<string, StreamState>;
  readonly transfers: Map<string, Transfer>;
  /** Events are delivered in the order they arrived, files included (a file waits for its checksum). */
  delivery: Promise<void>;
  /** Closes a connection that never says `hello`. */
  greeting?: ReturnType<typeof setTimeout>;
}

export class DeviceLinks {
  readonly #clock: Clock;
  readonly #log: Logger;
  readonly #spool: UploadSpool | undefined;
  readonly #limit: () => number;
  readonly #links = new Map<string, Link>();
  readonly #pending = new Map<string, Set<Link>>();
  readonly #eventListeners = new Map<string, Set<(event: DeviceEvent) => void>>();
  readonly #changeListeners = new Set<(deviceId: string) => void>();
  #nextCall = 0;

  constructor(deps: DeviceLinksDeps) {
    this.#clock = deps.clock;
    this.#log = deps.log;
    this.#spool = deps.spool;
    const limit = deps.transferLimitBytes ?? DEFAULT_TRANSFER_LIMIT;
    this.#limit = typeof limit === "function" ? limit : () => limit;
  }

  /**
   * A new connection for a device whose credential the node layer has checked. It counts as online once its `hello`
   * arrives; that `hello` closes an older link of the same device.
   */
  attach(device: { id: string; label: string }, socket: LinkSocket): LinkConnection {
    const link: Link = {
      deviceId: device.id,
      label: device.label,
      socket,
      connectedAt: this.#clock.now(),
      online: false,
      closed: false,
      offers: undefined,
      calls: new Map(),
      streams: new Map(),
      transfers: new Map(),
      delivery: Promise.resolve(),
    };
    let pending = this.#pending.get(device.id);
    if (!pending) {
      pending = new Set();
      this.#pending.set(device.id, pending);
    }
    pending.add(link);
    // Not greeting leaves it open for good otherwise: nothing else closes a connection that says nothing.
    link.greeting = setTimeout(() => {
      link.socket.close(1008, "no hello");
      this.#closed(link);
    }, HELLO_TIMEOUT_MS);
    let gone = false;
    return {
      text: (text) => {
        if (!gone) this.#text(link, text);
      },
      binary: (bytes) => {
        if (!gone) this.#binary(link, bytes);
      },
      closed: () => {
        if (gone) return;
        gone = true;
        this.#closed(link);
      },
    };
  }

  online(deviceId: string): boolean {
    return this.#links.get(deviceId)?.online === true;
  }

  hasPending(deviceId: string): boolean {
    return (this.#pending.get(deviceId)?.size ?? 0) > 0;
  }

  offers(deviceId: string): DeviceOffers | undefined {
    const link = this.#links.get(deviceId);
    return link?.online ? link.offers : undefined;
  }

  /** What a device list shows for a device. */
  state(deviceId: string): DeviceLinkState {
    const link = this.#links.get(deviceId);
    if (!link?.online || !link.offers) return { online: false };
    return { online: true, connectedAt: link.connectedAt, offers: link.offers };
  }

  list(): { deviceId: string; label: string; connectedAt: number; offers: DeviceOffers }[] {
    return [...this.#links.values()]
      .filter((l) => l.online && l.offers)
      .map((l) => ({ deviceId: l.deviceId, label: l.label, connectedAt: l.connectedAt, offers: l.offers! }));
  }

  /** Closes a device's link (revocation, sign-out), including connections waiting for `hello`. */
  close(deviceId: string, code: number, reason: string): void {
    const link = this.#links.get(deviceId);
    if (link) {
      link.socket.close(code, reason);
      this.#closed(link);
    }
    const pending = this.#pending.get(deviceId);
    if (pending) {
      for (const pendingLink of [...pending]) {
        pendingLink.socket.close(code, reason);
        this.#closed(pendingLink);
      }
    }
  }

  closeAll(code: number, reason: string): void {
    const ids = new Set([...this.#links.keys(), ...this.#pending.keys()]);
    for (const deviceId of ids) this.close(deviceId, code, reason);
  }

  /** Fired when a device links, unlinks or changes what it lends. */
  onChange(listener: (deviceId: string) => void): () => void {
    this.#changeListeners.add(listener);
    return () => this.#changeListeners.delete(listener);
  }

  onEvent(deviceId: string, channel: string, listener: (event: DeviceEvent) => void): () => void {
    const key = `${deviceId}\u0000${channel}`;
    const listeners = this.#eventListeners.get(key) ?? new Set();
    this.#eventListeners.set(key, listeners);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.#eventListeners.delete(key);
    };
  }

  /** Calls the device; rejects with a LinkCallError when it refuses, misses the deadline, or goes offline. */
  call(
    deviceId: string,
    channel: string,
    method: string,
    params: unknown,
    options: { timeoutMs: number; signal?: AbortSignal | undefined },
  ): Promise<unknown> {
    const link = this.#links.get(deviceId);
    if (!link?.online) return Promise.reject(new LinkCallError("unavailable", OFFLINE));
    if (options.signal?.aborted) return Promise.reject(new LinkCallError("cancelled", "The call was cancelled."));
    const id = `c${++this.#nextCall}`;
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settle = () => {
        link.calls.delete(id);
        if (timer) clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
      };
      const cancel = (error: LinkCallError) => {
        if (!link.calls.has(id)) return;
        settle();
        this.#send(link, { type: "cancel", id });
        reject(error);
      };
      const onAbort = () => cancel(new LinkCallError("cancelled", "The call was cancelled."));
      link.calls.set(id, {
        resolve: (value) => {
          settle();
          resolve(value);
        },
        reject: (error) => {
          settle();
          reject(error);
        },
      });
      timer = setTimeout(
        () => cancel(new LinkCallError("timeout", "The device did not answer in time.")),
        options.timeoutMs,
      );
      options.signal?.addEventListener("abort", onAbort, { once: true });
      this.#send(link, { type: "call", id, channel, method, params, deadlineMs: options.timeoutMs });
    });
  }

  /** Opens a byte stream on a channel; resolves once the device has started what is behind it. */
  async openStream(
    deviceId: string,
    channel: string,
    params: Record<string, unknown> = {},
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<DeviceStream> {
    const link = this.#links.get(deviceId);
    if (!link?.online) throw new LinkCallError("unavailable", OFFLINE);
    const id = toHex(randomBytes(16));
    const state: StreamState = { ended: false, buffered: [] };
    link.streams.set(id, state);
    try {
      await this.call(
        deviceId,
        channel,
        "open",
        { ...params, stream: id },
        {
          timeoutMs: options.timeoutMs ?? 30_000,
          signal: options.signal,
        },
      );
    } catch (error) {
      link.streams.delete(id);
      throw error;
    }
    if (state.ended) throw new LinkCallError("unavailable", state.endReason ?? OFFLINE);
    const end = (reason: string) => this.#endStream(link, id, reason);
    return {
      id,
      write: (bytes) => {
        if (state.ended) return;
        for (let at = 0; at < bytes.length; at += STREAM_CHUNK_BYTES)
          link.socket.sendBinary(encodeStreamFrame(id, bytes.subarray(at, at + STREAM_CHUNK_BYTES)));
      },
      close: () => {
        if (state.ended) return;
        link.socket.sendBinary(encodeStreamFrame(id, new Uint8Array(0)));
        end("closed by the server");
      },
      onData: (listener) => {
        state.data = listener;
        for (const bytes of state.buffered.splice(0)) listener(bytes);
      },
      onEnd: (listener) => {
        if (state.ended) listener(state.endReason ?? "closed");
        else state.end = listener;
      },
    };
  }

  #send(link: Link, frame: ServerToDevice): void {
    link.socket.sendText(JSON.stringify(frame));
  }

  #text(link: Link, text: string): void {
    let frame: unknown;
    try {
      frame = JSON.parse(text);
    } catch {
      frame = undefined;
    }
    if (!checkFrame.check(frame)) {
      this.#invalid(link, "frame");
      return;
    }
    const message = frame as DeviceToServer;
    if (!link.online && message.type !== "hello") {
      this.#invalid(link, "before hello");
      return;
    }
    switch (message.type) {
      case "hello":
        this.#hello(link, message);
        return;
      case "offers":
        link.offers = message.offers;
        this.#log.info("device.offers_changed", offerCounts(message.offers));
        this.#changed(link.deviceId);
        return;
      case "result":
        link.calls.get(message.id)?.resolve(message.result);
        return;
      case "error":
        this.#log.info("device.call_failed", { code: message.code });
        link.calls.get(message.id)?.reject(new LinkCallError(message.code, message.message));
        return;
      case "event":
        if (message.transfer) {
          const { stream, size, sha256 } = message.transfer;
          const limit = this.#limit();
          const failed = size > limit ? "The file is larger than the server accepts." : undefined;
          const transfer: Transfer = {
            channel: message.channel,
            event: message.event,
            size,
            sha256,
            received: 0,
            ...(failed ? { failed } : {}),
          };
          if (this.#spool && !failed) {
            const queue = chunkQueue();
            const staged = this.#spool.stage(queue.iterable, { prefix: new Uint8Array(), maxBytes: limit });
            void staged.catch((error: unknown) => {
              transfer.failed ??= error instanceof Error ? error.message : "The file could not be staged.";
            });
            transfer.staging = { queue, staged };
          } else {
            transfer.chunks = [];
          }
          link.transfers.set(stream, transfer);
          return;
        }
        this.#deliver(link, async () => this.#emit(link.deviceId, message.channel, { event: message.event }));
        return;
    }
  }

  #hello(link: Link, message: Extract<DeviceToServer, { type: "hello" }>): void {
    if (link.closed) return;
    clearTimeout(link.greeting);
    const pending = this.#pending.get(link.deviceId);
    if (pending) {
      pending.delete(link);
      if (pending.size === 0) this.#pending.delete(link.deviceId);
    }
    if (link.online) {
      this.#invalid(link, "second hello");
      return;
    }
    if (message.protocol !== DEVICE_LINK_PROTOCOL) {
      link.socket.close(1008, "unsupported protocol");
      this.#closed(link);
      return;
    }
    const older = this.#links.get(link.deviceId);
    if (older && older !== link) {
      older.socket.close(LINK_CLOSE_REPLACED, "replaced");
      this.#closed(older, false);
    }
    link.online = true;
    link.offers = message.offers;
    this.#links.set(link.deviceId, link);
    this.#send(link, {
      type: "welcome",
      deviceId: link.deviceId,
      label: link.label,
      limits: { transferBytes: this.#limit() },
    });
    this.#log.info("device.link_open", { kind: message.client.kind, ...offerCounts(message.offers) });
    this.#changed(link.deviceId);
  }

  #binary(link: Link, bytes: Uint8Array): void {
    if (!link.online) {
      this.#invalid(link, "before hello");
      return;
    }
    const frame = decodeStreamFrame(bytes);
    if (!frame) {
      this.#invalid(link, "binary");
      return;
    }
    const stream = link.streams.get(frame.stream);
    if (stream) {
      if (frame.data.length === 0) {
        this.#endStream(link, frame.stream, "closed");
        return;
      }
      // Copy: the frame's buffer may be reused by the socket.
      const data = frame.data.slice();
      if (stream.data) stream.data(data);
      else stream.buffered.push(data);
      return;
    }
    const transfer = link.transfers.get(frame.stream);
    if (!transfer) return; // a stream that just ended
    if (frame.data.length > 0) {
      if (transfer.failed) return;
      transfer.received += frame.data.length;
      if (transfer.received > transfer.size) {
        transfer.failed = "The file was longer than announced.";
        transfer.staging?.queue.fail(new Error(transfer.failed));
      } else if (transfer.staging) {
        transfer.staging.queue.push(frame.data.slice());
      } else {
        transfer.chunks!.push(frame.data.slice());
      }
      return;
    }
    link.transfers.delete(frame.stream);
    if (transfer.staging) {
      if (transfer.failed) transfer.staging.queue.fail(new Error(transfer.failed));
      else transfer.staging.queue.end();
    }
    this.#deliver(link, () => this.#finishTransfer(link.deviceId, transfer));
  }

  #deliver(link: Link, work: () => Promise<void>): void {
    link.delivery = link.delivery.then(work).catch((error: unknown) => {
      this.#log.warn("device.event_failed", { error: error instanceof Error ? error.name : "error" });
    });
  }

  async #finishTransfer(deviceId: string, transfer: Transfer): Promise<void> {
    let fileError = transfer.failed;
    if (transfer.staging) {
      let staged: StagedFile | undefined;
      try {
        staged = await transfer.staging.staged;
      } catch (error) {
        fileError ??= error instanceof Error ? error.message : "The file could not be staged.";
      }
      if (staged) {
        if (!fileError && staged.size !== transfer.size) fileError = "The file ended early.";
        if (!fileError && staged.sha256 !== transfer.sha256) fileError = "The file did not match its checksum.";
        if (fileError) {
          await staged.dispose();
          staged = undefined;
        }
      }
      if (fileError) this.#log.warn("device.transfer_failed", { channel: transfer.channel.split(":")[0] });
      this.#emit(
        deviceId,
        transfer.channel,
        staged
          ? { event: transfer.event, staged }
          : { event: transfer.event, fileError: fileError ?? "it did not arrive" },
      );
      return;
    }
    let file: Uint8Array<ArrayBuffer> | undefined;
    if (!fileError && transfer.received !== transfer.size) fileError = "The file ended early.";
    if (!fileError) {
      file = new Uint8Array(transfer.size);
      let at = 0;
      for (const chunk of transfer.chunks ?? []) {
        file.set(chunk, at);
        at += chunk.length;
      }
      if ((await sha256Hex(file)) !== transfer.sha256) {
        fileError = "The file did not match its checksum.";
        file = undefined;
      }
    }
    if (fileError) this.#log.warn("device.transfer_failed", { channel: transfer.channel.split(":")[0] });
    this.#emit(deviceId, transfer.channel, { event: transfer.event, ...(file ? { file } : { fileError }) });
  }

  #endStream(link: Link, id: string, reason: string): void {
    const state = link.streams.get(id);
    if (!state || state.ended) return;
    state.ended = true;
    state.endReason = reason;
    link.streams.delete(id);
    state.end?.(reason);
  }

  #emit(deviceId: string, channel: string, event: DeviceEvent): void {
    for (const listener of [...(this.#eventListeners.get(`${deviceId}\u0000${channel}`) ?? [])]) {
      try {
        listener(event);
      } catch (error) {
        this.#log.warn("device.event_listener_failed", { error: error instanceof Error ? error.name : "error" });
      }
    }
  }

  #invalid(link: Link, what: string): void {
    this.#log.warn("device.link_invalid_frame", { what });
    link.socket.close(1008, "invalid frame");
    this.#closed(link);
  }

  /** Settles everything the link had open; `announce` is false when a newer link of the device takes over. */
  #closed(link: Link, announce = true): void {
    link.closed = true;
    clearTimeout(link.greeting);
    const pending = this.#pending.get(link.deviceId);
    if (pending) {
      pending.delete(link);
      if (pending.size === 0) this.#pending.delete(link.deviceId);
    }
    const current = this.#links.get(link.deviceId) === link;
    if (current) this.#links.delete(link.deviceId);
    const wasOnline = link.online;
    link.online = false;
    for (const call of [...link.calls.values()]) call.reject(new LinkCallError("unavailable", OFFLINE));
    link.calls.clear();
    for (const id of [...link.streams.keys()]) this.#endStream(link, id, "the device went offline");
    for (const transfer of link.transfers.values()) transfer.staging?.queue.fail(new Error("The device went offline."));
    link.transfers.clear();
    if (wasOnline) this.#log.info("device.link_closed", {});
    if (wasOnline && current && announce) this.#changed(link.deviceId);
  }

  #changed(deviceId: string): void {
    for (const listener of [...this.#changeListeners]) {
      try {
        listener(deviceId);
      } catch (error) {
        this.#log.warn("device.change_listener_failed", { error: error instanceof Error ? error.name : "error" });
      }
    }
  }
}

const offerCounts = (offers: DeviceOffers) => ({
  browser: offers.browser !== null,
  folders: offers.workspace?.folders.length ?? 0,
  mcp: offers.mcp.length,
});
