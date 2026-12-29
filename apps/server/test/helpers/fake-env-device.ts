// A linked device that lends folders (ADR 0033, tickets 08 and 09) without a Mac: it links in memory and answers the
// `env` and `env-outside` channels by running the local `pi-env serve` from @earendil-works/pi-env and piping the
// stream to its stdin and stdout, as Rei Link does (Rei Link adds Seatbelt around `env`).
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { localDaemon } from "@earendil-works/pi-env";
import { type DeviceOffers, decodeStreamFrame, encodeStreamFrame } from "@rei/protocol";
import type { DeviceLinks, LinkConnection } from "../../src/devices/links.ts";

/** The pi-env daemon the package ships for this machine, or undefined where it ships none. */
export function piEnvBinary(): string | undefined {
  try {
    const bin = localDaemon();
    return existsSync(bin) ? bin : undefined;
  } catch {
    return undefined;
  }
}

export interface FakeEnvDeviceOptions {
  id?: string;
  label?: string;
  offers?: DeviceOffers;
}

/** A device whose `env` streams reach a local pi-env daemon. */
export class FakeEnvDevice {
  readonly id: string;
  readonly label: string;
  /** Channels opened, in order (`env`, `env-outside`). */
  readonly opened: string[] = [];
  readonly #links: DeviceLinks;
  readonly #bin: string;
  #conn: LinkConnection | undefined;
  readonly #children = new Map<string, ChildProcess>();
  #offers: DeviceOffers;
  #ending = false;

  constructor(links: DeviceLinks, options: FakeEnvDeviceOptions = {}) {
    const bin = piEnvBinary();
    if (!bin) throw new Error("no pi-env daemon for this machine");
    this.#bin = bin;
    this.#links = links;
    this.id = options.id ?? "dev_mac1";
    this.label = options.label ?? "Mac";
    this.#offers = options.offers ?? { browser: null, workspace: null, mcp: [] };
  }

  get online(): boolean {
    return this.#conn !== undefined;
  }

  link(offers: DeviceOffers = this.#offers): void {
    this.#offers = offers;
    this.#conn = this.#links.attach(
      { id: this.id, label: this.label },
      {
        sendText: (text) => this.#frame(JSON.parse(text)),
        sendBinary: (bytes) => this.#binary(bytes),
        close: () => undefined,
      },
    );
    this.#conn.text(JSON.stringify({ type: "hello", protocol: 1, client: { kind: "macos", version: "1" }, offers }));
  }

  offer(offers: DeviceOffers): void {
    this.#offers = offers;
    this.#conn?.text(JSON.stringify({ type: "offers", offers }));
  }

  /** The link drops: every stream ends and its daemon with it. */
  drop(): void {
    this.#conn?.closed();
    this.#conn = undefined;
    for (const child of this.#children.values()) child.stdin?.end();
    this.#children.clear();
  }

  /** The daemon ends while the next message to it is on its way, as when a device ends an idle sandbox. */
  endBeforeNextMessage(): void {
    this.#ending = true;
  }

  #frame(frame: { type: string; id?: string; channel?: string; method?: string; params?: Record<string, unknown> }) {
    if (frame.type !== "call") return;
    const reply = (f: unknown) => this.#conn?.text(JSON.stringify(f));
    if ((frame.channel !== "env" && frame.channel !== "env-outside") || frame.method !== "open") {
      reply({ type: "error", id: frame.id, code: "unavailable", message: "Not lent." });
      return;
    }
    const stream = String(frame.params?.stream ?? "");
    const token = String(frame.params?.token ?? "");
    if (!/^[0-9a-f]{32}$/.test(stream) || !/^[0-9a-f]+$/.test(token)) {
      reply({ type: "error", id: frame.id, code: "failed", message: "Bad open." });
      return;
    }
    this.opened.push(frame.channel);
    const child = spawn(this.#bin, ["serve", "--token", token], { stdio: ["pipe", "pipe", "ignore"] });
    this.#children.set(stream, child);
    child.stdout!.on("data", (chunk: Buffer) => this.#conn?.binary(encodeStreamFrame(stream, new Uint8Array(chunk))));
    child.on("error", () => child.emit("exit"));
    child.on("exit", () => {
      if (this.#children.get(stream) !== child) return;
      this.#children.delete(stream);
      this.#conn?.binary(encodeStreamFrame(stream, new Uint8Array(0)));
    });
    reply({ type: "result", id: frame.id, result: {} });
  }

  #binary(bytes: Uint8Array): void {
    const frame = decodeStreamFrame(bytes);
    const child = frame && this.#children.get(frame.stream);
    if (!frame || !child) return;
    if (this.#ending) {
      this.#ending = false;
      child.kill();
      return;
    }
    if (frame.data.length === 0) {
      this.#children.delete(frame.stream);
      child.stdin!.end();
    } else child.stdin!.write(frame.data);
  }
}
