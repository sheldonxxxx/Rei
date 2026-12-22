// The service (`rei-link serve`, run by systemd): it holds the link while lending is on, builds the offers from the
// settings and what each lender reports, answers `rei-link` commands over the control socket, and keeps the credential
// alive. Lenders (folders, MCP servers, the browser) plug in with their channels, offers and control operations.
import type { Server } from "node:net";
import type { Logger } from "@rei/logging";
import { type DeviceOffers, NO_OFFERS } from "@rei/protocol";
import { ServerApi } from "./api.ts";
import { type ControlAnswer, type ControlRequest, serveControl } from "./control.ts";
import { type Credential, credentialExposure, loadCredential, removeCredential } from "./credential.ts";
import { exposure } from "./files.ts";
import { type DefaultTarget, isHeadless, systemdDefaultTarget } from "./headless.ts";
import { type CallHandler, LinkClient, type LinkState } from "./link-client.ts";
import type { Paths } from "./paths.ts";
import { type LinkSettings, loadSettings, saveSettings } from "./settings.ts";

/** What a lender needs from the service. */
export interface LenderContext {
  link: LinkClient;
  paths: Paths;
  log: Logger;
  /** The lender's offer or status changed: send the offers again. */
  changed(): void;
}

/** One kind of thing this machine lends. */
export interface Lender {
  /** Channel names it answers (the part of a channel before any `:`). */
  readonly channels: readonly string[];
  /** New settings, and whether the link is lending; stop what is no longer lent. */
  apply(settings: LinkSettings, lending: boolean, headless: boolean): void;
  /** Its part of the offers. */
  offers(): Partial<DeviceOffers>;
  call: CallHandler;
  /** What `rei-link status` shows for it. */
  status(): Record<string, unknown>;
  /** Control operations it answers, by name. */
  readonly ops?: Readonly<Record<string, (request: ControlRequest) => Promise<ControlAnswer> | ControlAnswer>>;
  /** Stops everything it started, at once. */
  stop(): void;
}

export interface ServiceOptions {
  paths: Paths;
  log: Logger;
  version: string;
  lenders?: (context: LenderContext) => Lender[];
  fetcher?: typeof fetch;
  defaultTarget?: DefaultTarget;
  /** How often to prove the credential still works (and extend it). */
  keepAliveMs?: number;
  backoff?: (attempt: number) => number;
}

export interface ServiceStatus {
  state: LinkState | "signed_out";
  origin?: string;
  label?: string;
  deviceId?: string;
  lending: boolean;
  headless: boolean;
  problem?: string;
  connectedAt?: number;
  busy: number;
  offers: DeviceOffers;
  lenders: Record<string, unknown>;
}

export class LinkService {
  readonly link: LinkClient;
  #settings: LinkSettings;
  #credential: Credential | undefined;
  #headless = true;
  #signedOut: string | undefined;
  #control: Server | undefined;
  #keepAlive: NodeJS.Timeout | undefined;
  #closed = false;
  readonly #lenders: Lender[];
  readonly #options: ServiceOptions;

  constructor(options: ServiceOptions) {
    this.#options = options;
    this.#settings = loadSettings(options.paths.settings);
    this.link = new LinkClient({
      version: options.version,
      log: options.log,
      ...(options.backoff ? { backoff: options.backoff } : {}),
      onSignedOut: (why) => this.#lostCredential(why),
    });
    this.#lenders =
      options.lenders?.({
        link: this.link,
        paths: options.paths,
        log: options.log,
        changed: () => this.#sync(),
      }) ?? [];
    for (const lender of this.#lenders)
      for (const channel of lender.channels) this.link.handle(channel, (...args) => lender.call(...args));
  }

  get settings(): LinkSettings {
    return this.#settings;
  }

  async start(): Promise<void> {
    this.#control = await serveControl(this.#options.paths.control, (request) => this.#controlRequest(request));
    this.reload();
    const every = this.#options.keepAliveMs ?? 12 * 3600_000;
    this.#keepAlive = setInterval(() => void this.#touch(), every);
    this.#keepAlive.unref();
    this.#options.log.info("service.started");
  }

  /** Reads the settings and credential again and applies them. */
  reload(): void {
    const { paths, log } = this.#options;
    this.#settings = loadSettings(paths.settings);
    const exposed = credentialExposure(paths.credential) ?? exposure(paths.secrets);
    this.#credential = exposed ? undefined : loadCredential(paths.credential);
    if (exposed) {
      this.#signedOut = exposed;
      log.warn("service.credential_exposed");
    } else if (this.#credential) {
      this.#signedOut = undefined;
    }
    this.#headless = isHeadless(this.#settings.headless, this.#options.defaultTarget ?? systemdDefaultTarget);
    this.#sync();
  }

  /** Applies settings to the lenders and the link. */
  #sync(): void {
    // Stopping a lender reports a change (its browser is gone), which must not start everything again.
    if (this.#closed) return;
    const lending = this.#settings.lend && this.#credential !== undefined;
    for (const lender of this.#lenders) lender.apply(this.#settings, lending, this.#headless);
    const offers = this.offers();
    this.link.set(
      lending && this.#credential ? { origin: this.#credential.origin, token: this.#credential.token } : undefined,
      offers,
    );
  }

  offers(): DeviceOffers {
    const merged: DeviceOffers = { ...NO_OFFERS, mcp: [] };
    for (const lender of this.#lenders) {
      const part = lender.offers();
      if (part.browser !== undefined) merged.browser = part.browser;
      if (part.workspace !== undefined) merged.workspace = part.workspace;
      if (part.mcp) merged.mcp = [...merged.mcp, ...part.mcp];
    }
    return merged;
  }

  /** Turns lending on or off, saved, and stops everything at once when off. */
  setLending(on: boolean): void {
    this.#settings = { ...loadSettings(this.#options.paths.settings), lend: on };
    saveSettings(this.#options.paths.settings, this.#settings);
    if (!on) for (const lender of this.#lenders) lender.stop();
    this.#sync();
    this.#options.log.info(on ? "service.lending_on" : "service.lending_off");
  }

  status(): ServiceStatus {
    const lenders: Record<string, unknown> = {};
    for (const lender of this.#lenders) lenders[lender.channels[0] ?? "lender"] = lender.status();
    const signedOut = !this.#credential;
    const problem = signedOut ? (this.#signedOut ?? "Not signed in. Run: rei-link login <server>") : this.link.problem;
    const label = this.link.label ?? this.#credential?.label;
    return {
      state: signedOut ? "signed_out" : this.link.state,
      ...(this.#credential ? { origin: this.#credential.origin, deviceId: this.#credential.deviceId } : {}),
      ...(label ? { label } : {}),
      lending: this.#settings.lend,
      headless: this.#headless,
      ...(problem ? { problem } : {}),
      ...(this.link.connectedAt ? { connectedAt: this.link.connectedAt } : {}),
      busy: this.link.busy,
      offers: this.offers(),
      lenders,
    };
  }

  async #controlRequest(request: ControlRequest): Promise<ControlAnswer> {
    switch (request.op) {
      case "status":
        return { ok: true, status: this.status() };
      case "reload":
        this.reload();
        return { ok: true, status: this.status() };
      case "start":
        this.setLending(true);
        return { ok: true, status: this.status() };
      case "stop":
        this.setLending(false);
        return { ok: true, status: this.status() };
    }
    for (const lender of this.#lenders) {
      const op = lender.ops?.[request.op];
      if (op) return op(request);
    }
    return { ok: false, error: `Unknown request: ${request.op}` };
  }

  async #touch(): Promise<void> {
    const credential = this.#credential;
    if (!credential) return;
    try {
      const signedIn = await new ServerApi(credential.origin, this.#options.fetcher).touch(credential.token);
      if (!signedIn) this.#lostCredential("revoked");
    } catch {
      // Offline or the server is restarting: try again next time.
    }
  }

  #lostCredential(why: "denied" | "revoked"): void {
    this.#options.log.warn("service.signed_out", { reason: why });
    // Remove the file only if it still holds the refused credential: `rei-link login` may have just replaced it.
    const lost = this.#credential?.token;
    if (lost && loadCredential(this.#options.paths.credential)?.token === lost)
      removeCredential(this.#options.paths.credential);
    else if (lost) {
      this.reload();
      return;
    }
    this.#credential = undefined;
    this.#signedOut =
      why === "revoked"
        ? "This machine was signed out on the server. Run: rei-link login <server>"
        : "The server refused this machine's sign-in. Run: rei-link login <server>";
    for (const lender of this.#lenders) lender.stop();
    this.#sync();
  }

  async close(): Promise<void> {
    this.#closed = true;
    clearInterval(this.#keepAlive);
    for (const lender of this.#lenders) lender.stop();
    this.link.close();
    await new Promise<void>((resolve) => (this.#control ? this.#control.close(() => resolve()) : resolve()));
    this.#options.log.info("service.stopped");
  }
}
