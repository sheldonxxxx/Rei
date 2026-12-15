// An MCP client transport over a device link byte stream (ADR 0033, channel `mcp:<key>`): newline-delimited JSON-RPC,
// as a stdio MCP server speaks it. Rei Link pipes the stream to the server's stdin and from its stdout.
import { type JSONRPCMessage, parseJSONRPCMessage, type Transport } from "@modelcontextprotocol/client";
import type { DeviceLinks, DeviceStream } from "../devices/links.ts";

/** A line longer than this is not a message: the stream is closed. */
const MAX_LINE_CHARS = 64 * 1024 * 1024;
const OPEN_TIMEOUT_MS = 30_000;

export class LinkTransport implements Transport {
  onclose?: (() => void) | undefined;
  onerror?: ((error: Error) => void) | undefined;
  onmessage?: (<T extends JSONRPCMessage>(message: T) => void) | undefined;

  readonly #links: DeviceLinks;
  readonly #deviceId: string;
  readonly #key: string;
  readonly #encoder = new TextEncoder();
  readonly #decoder = new TextDecoder();
  #stream: DeviceStream | undefined;
  #buffer = "";
  #closed = false;

  constructor(links: DeviceLinks, deviceId: string, key: string) {
    this.#links = links;
    this.#deviceId = deviceId;
    this.#key = key;
  }

  /** Opens the stream: the device starts the MCP server behind it. */
  async start(): Promise<void> {
    const stream = await this.#links.openStream(this.#deviceId, `mcp:${this.#key}`, {}, { timeoutMs: OPEN_TIMEOUT_MS });
    this.#stream = stream;
    stream.onData((bytes) => this.#data(bytes));
    stream.onEnd(() => this.#ended());
  }

  async send(message: JSONRPCMessage): Promise<void> {
    if (!this.#stream || this.#closed) throw new Error("The device's MCP server is not connected.");
    this.#stream.write(this.#encoder.encode(`${JSON.stringify(message)}\n`));
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#stream?.close();
    this.#ended();
  }

  #data(bytes: Uint8Array): void {
    if (this.#closed) return;
    this.#buffer += this.#decoder.decode(bytes, { stream: true });
    for (let end = this.#buffer.indexOf("\n"); end >= 0; end = this.#buffer.indexOf("\n")) {
      const line = this.#buffer.slice(0, end).replace(/\r$/, "");
      this.#buffer = this.#buffer.slice(end + 1);
      if (line.trim() === "") continue;
      let message: JSONRPCMessage;
      try {
        message = parseJSONRPCMessage(JSON.parse(line));
      } catch (error) {
        // A stdio server may print other lines; they are not messages.
        this.onerror?.(error instanceof Error ? error : new Error(String(error)));
        continue;
      }
      this.onmessage?.(message);
    }
    if (this.#buffer.length > MAX_LINE_CHARS) {
      this.onerror?.(new Error("The device's MCP server sent a line that is too long."));
      void this.close();
    }
  }

  #ended(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#buffer = "";
    this.onclose?.();
  }
}
