// A loopback DevTools endpoint that looks like a whole browser to Playwright (`chromium.connectOverCDP`) and sends
// page traffic to a TabSource: tabs reached one at a time, such as the owner's Chrome through the Rei extension (ADR
// 0033, spec §4.5). The extension's chrome.debugger has no Target.* or Browser.* methods, so the relay answers those
// itself and gives each tab the sessions Playwright expects. The production device browser now uses DirectCdpDriver
// over the TabSource directly; this relay remains for the legacy device-mode Playwright tests and ad hoc use.
//
// Sessions, as Chrome has them and Playwright uses them:
// - the root (no sessionId) and browser sessions (`Target.attachToBrowserTarget`) take browser-level commands;
// - each tab has one primary page session, auto-attached at the root once the client sends `Target.setAutoAttach`;
// - `Target.attachToTarget` adds alias sessions to a tab (Playwright's `newCDPSession`);
// - child sessions (out-of-process frames, workers) are the tab's own, attached by the tab's `Target.setAutoAttach`,
//   and keep their ids.
// One debugger attachment serves all of a tab's sessions, so the relay keeps what Chrome keeps per session: an event
// goes to the sessions that enabled its domain (the primary when none did), a domain's enable reaches the tab once,
// and its disable only when the last session lets go.
//
// One client per relay; the endpoint's path is unguessable, and only loopback connections without an Origin are
// accepted. When the client leaves, the relay closes and closes its tabs. Unsupported browser-level methods return a CDP error and are logged as `device.relay_unsupported`.
import { randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { type RawData, type WebSocket, WebSocketServer } from "ws";
import { LENT_URL, type OpenedTab, type TabSize, type TabSource } from "../browser/tab-source.ts";
import type { Logger } from "../util/log.ts";

export interface DeviceCdpRelayOptions {
  source: TabSource;
  log: Logger;
  /** The size a new tab is opened at until the client sets its window bounds. */
  size?: TabSize;
  /** What `Browser.getVersion` answers; Playwright reads the version and whether the browser is headless. */
  version?: { product: string; userAgent: string };
}

interface Command {
  id: number;
  method: string;
  params?: Record<string, unknown>;
  sessionId?: string;
}

interface Target {
  targetId: string;
  tabId: string;
  url: string;
  title: string;
  windowId: number;
  size: TabSize;
  /** The auto-attached page session; undefined until the client asks for auto-attach, or after it detached. */
  primary?: string;
  /** Child session ids of the tab's frames and workers. */
  children: Set<string>;
  /** The target of the tab that opened this one. */
  openerId?: string;
}

interface Session {
  id: string;
  /** The session the attach was sent on, where its detach is reported; undefined for the root. */
  parent: string | undefined;
  target?: Target;
  /** Domains this session enabled (`Page`, `Fetch`, ...), and `Page.screencast` while it screencasts. */
  domains: Set<string>;
}

class CdpError extends Error {
  readonly code: number;
  constructor(message: string, code = -32000) {
    super(message);
    this.code = code;
  }
}

const UNSUPPORTED = -32601;
const MAX_MESSAGE = 64 * 1024 * 1024;
/** Enables that change state per call; each one reaches the tab. */
const PARAMETERISED_ENABLES = new Set(["Fetch"]);
const SCREENCAST = "Page.screencast";
const UNCLAIMED_MS = 30_000;

export class DeviceCdpRelay {
  readonly #opts: Required<Pick<DeviceCdpRelayOptions, "size">> & DeviceCdpRelayOptions;
  readonly #server: WebSocketServer;
  readonly #path: string;
  readonly #contextId = randomUUID();
  readonly #browserTargetId = randomUUID();
  readonly #targets = new Map<string, Target>();
  readonly #byTab = new Map<string, Target>();
  readonly #closedReasons = new Map<string, string>();
  readonly #sessions = new Map<string, Session>();
  readonly #children = new Map<string, Target>();
  readonly #closeListeners = new Set<() => void>();
  readonly #unsubscribe: (() => void)[] = [];
  #client: WebSocket | undefined;
  #accepted = false;
  #autoAttach = false;
  #discover = false;
  #nextWindow = 1;
  #closed = false;

  private constructor(opts: DeviceCdpRelayOptions, server: WebSocketServer, path: string) {
    this.#opts = { size: { width: 1280, height: 800 }, ...opts };
    this.#server = server;
    this.#path = path;
  }

  /** Starts a relay on 127.0.0.1 at an ephemeral port. */
  static async start(opts: DeviceCdpRelayOptions): Promise<DeviceCdpRelay> {
    const path = `/devtools/browser/${randomBytes(24).toString("base64url")}`;
    let relay: DeviceCdpRelay | undefined;
    const server = new WebSocketServer({
      host: "127.0.0.1",
      port: 0,
      maxPayload: MAX_MESSAGE,
      verifyClient: (info: { req: IncomingMessage }, done: (ok: boolean, code?: number) => void) => {
        const refusal = relay ? relay.#refuse(info.req) : 503;
        if (refusal) done(false, refusal);
        else done(true);
      },
    });
    relay = new DeviceCdpRelay(opts, server, path);
    await new Promise<void>((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });
    relay.#listen();
    // A relay nobody connects to (a connection attempt that failed) does not linger.
    const unclaimed = setTimeout(() => {
      if (!relay.#accepted) void relay.close();
    }, UNCLAIMED_MS);
    unclaimed.unref?.();
    return relay;
  }

  /** The WebSocket URL to give `chromium.connectOverCDP`. */
  get endpoint(): string {
    const { port } = this.#server.address() as AddressInfo;
    return `ws://127.0.0.1:${port}${this.#path}`;
  }

  /** The client disconnected or the relay closed; the relay has closed the tabs it held. */
  onClose(listener: () => void): () => void {
    this.#closeListeners.add(listener);
    return () => this.#closeListeners.delete(listener);
  }

  /** The target a tab is, while the relay holds it. */
  targetIdOf(tabId: string): string | undefined {
    return this.#byTab.get(tabId)?.targetId;
  }

  /** Closes the endpoint and the tabs it held: a client that leaves has let go of its windows. */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    for (const off of this.#unsubscribe) off();
    const tabs = [...this.#byTab.keys()];
    this.#targets.clear();
    this.#byTab.clear();
    await Promise.all(tabs.map((tabId) => this.#opts.source.close(tabId).catch(() => undefined)));
    this.#client?.close(1001, "relay closed");
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
    for (const listener of this.#closeListeners) listener();
    this.#closeListeners.clear();
  }

  // ---- the client ----------------------------------------------------------------------------------------------

  /** An HTTP status for a connection that is not the one client this relay serves. */
  #refuse(req: IncomingMessage): number | undefined {
    const address = req.socket.remoteAddress ?? "";
    if (!(address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1")) return 403;
    if (req.headers.origin !== undefined) return 403;
    let pathname: string;
    try {
      pathname = new URL(req.url ?? "/", "http://relay").pathname;
    } catch {
      return 400;
    }
    if (pathname !== this.#path) return 404;
    if (this.#accepted || this.#closed) return 409;
    this.#accepted = true;
    return undefined;
  }

  #listen(): void {
    const { source } = this.#opts;
    this.#unsubscribe.push(
      source.onEvent((tabId, method, params, sessionId) => this.#tabEvent(tabId, method, params, sessionId)),
      source.onOpened((tab, openerTabId) => void this.#adopt(tab, openerTabId)),
      source.onClosed((tabId, reason) => {
        const target = this.#byTab.get(tabId);
        if (!target) return;
        this.#closedReasons.set(target.targetId, reason);
        this.#gone(target);
      }),
    );
    this.#server.on("connection", (socket: WebSocket) => {
      this.#client = socket;
      this.#opts.log.info("device.relay_connected", {});
      socket.on("message", (data: RawData) => this.#message(data));
      socket.on("close", () => void this.close());
      socket.on("error", () => undefined);
    });
  }

  #message(data: RawData): void {
    let command: Command;
    try {
      command = JSON.parse(data.toString()) as Command;
    } catch {
      return;
    }
    if (typeof command.id !== "number" || typeof command.method !== "string") return;
    void this.#handle(command).then(
      (result) => this.#send({ id: command.id, sessionId: command.sessionId, result: result ?? {} }),
      (error: unknown) =>
        this.#send({
          id: command.id,
          sessionId: command.sessionId,
          error: {
            code: error instanceof CdpError ? error.code : codeOf(error),
            message: error instanceof Error ? error.message : String(error),
          },
        }),
    );
  }

  #send(message: Record<string, unknown>): void {
    if (message.sessionId === undefined) delete message.sessionId;
    if (this.#client?.readyState === 1) this.#client.send(JSON.stringify(message));
  }

  #event(sessionId: string | undefined, method: string, params: unknown): void {
    this.#send({ sessionId, method, params });
  }

  // ---- commands ------------------------------------------------------------------------------------------------

  async #handle(command: Command): Promise<unknown> {
    const { sessionId } = command;
    if (sessionId === undefined) return this.#browser(command);
    const session = this.#sessions.get(sessionId);
    if (session && !session.target) return this.#browser(command);
    if (session?.target) return this.#page(session, session.target, command);
    const child = this.#children.get(sessionId);
    if (child) return this.#opts.source.send(child.tabId, command.method, command.params, sessionId);
    throw new CdpError(`Session with given id not found.`);
  }

  async #browser({ method, params = {}, sessionId }: Command): Promise<unknown> {
    switch (method) {
      case "Browser.getVersion":
        return {
          protocolVersion: "1.3",
          product: this.#opts.version?.product ?? "Chrome/140.0.0.0",
          revision: "",
          userAgent: this.#opts.version?.userAgent ?? "Mozilla/5.0 Chrome/140.0.0.0",
          jsVersion: "",
        };
      case "Browser.setDownloadBehavior":
        if (params.eventsEnabled === true) {
          const source = this.#opts.source;
          await Promise.all(
            [...this.#targets.values()].map((target) =>
              source.send(target.tabId, "Browser.setDownloadBehavior", params).catch(() => undefined),
            ),
          );
        }
        return {};
      case "Target.setAutoAttach":
        if (sessionId === undefined && params.autoAttach === true) {
          this.#autoAttach = true;
          for (const target of this.#targets.values()) if (!target.primary) this.#attachPrimary(target);
        }
        return {};
      case "Target.setDiscoverTargets":
        this.#discover = params.discover === true;
        if (this.#discover)
          for (const t of this.#targets.values())
            this.#event(undefined, "Target.targetCreated", { targetInfo: this.#info(t) });
        return {};
      case "Target.getTargetInfo": {
        const target = typeof params.targetId === "string" ? this.#target(params.targetId) : undefined;
        return { targetInfo: target ? this.#info(target) : this.#browserInfo() };
      }
      case "Target.getTargets":
        return { targetInfos: [...this.#targets.values()].map((t) => this.#info(t)) };
      case "Target.getBrowserContexts":
        return { browserContextIds: [] };
      case "Target.attachToBrowserTarget": {
        const id = this.#newSession(sessionId);
        this.#event(sessionId, "Target.attachedToTarget", {
          sessionId: id,
          targetInfo: this.#browserInfo(),
          waitingForDebugger: false,
        });
        return { sessionId: id };
      }
      case "Target.attachToTarget": {
        const target = this.#target(params.targetId);
        const id = this.#newSession(sessionId, target);
        this.#event(sessionId, "Target.attachedToTarget", {
          sessionId: id,
          targetInfo: this.#info(target, true),
          waitingForDebugger: false,
        });
        return { sessionId: id };
      }
      case "Target.detachFromTarget": {
        const session = typeof params.sessionId === "string" ? this.#sessions.get(params.sessionId) : undefined;
        if (!session) throw new CdpError("No session with given id");
        this.#detach(session);
        return {};
      }
      case "Target.createTarget":
        return {
          targetId: await this.#create(typeof params.url === "string" && params.url ? params.url : "about:blank"),
        };
      case "Target.closeTarget": {
        const target = this.#target(params.targetId);
        await this.#opts.source.close(target.tabId);
        this.#gone(target);
        return { success: true };
      }
      case "Browser.getWindowForTarget": {
        const target = this.#target(params.targetId);
        return { windowId: target.windowId, bounds: bounds(target) };
      }
      case "Browser.getWindowBounds":
        return { bounds: bounds(this.#window(params.windowId)) };
      case "Browser.setWindowBounds": {
        const target = this.#window(params.windowId);
        const next = (params.bounds ?? {}) as { width?: unknown; height?: unknown };
        const size = {
          width: typeof next.width === "number" ? Math.round(next.width) : target.size.width,
          height: typeof next.height === "number" ? Math.round(next.height) : target.size.height,
        };
        if (size.width !== target.size.width || size.height !== target.size.height) {
          await this.#opts.source.resize(target.tabId, size);
          target.size = size;
        }
        return {};
      }
    }
    this.#opts.log.warn("device.relay_unsupported", { method });
    throw new CdpError(`'${method}' wasn't found`, UNSUPPORTED);
  }

  async #page(session: Session, target: Target, { method, params }: Command): Promise<unknown> {
    if (method === "Target.getTargetInfo") {
      if (params?.targetId !== undefined && params.targetId !== target.targetId)
        throw new CdpError("No target with given id found");
      return { targetInfo: this.#info(target) };
    }
    if (method.startsWith("Browser.") || (method.startsWith("Target.") && !PAGE_TARGET_METHODS.has(method))) {
      this.#opts.log.warn("device.relay_unsupported", { method });
      throw new CdpError(`'${method}' wasn't found`, UNSUPPORTED);
    }
    const { source } = this.#opts;
    const dot = method.indexOf(".");
    const domain = method.slice(0, dot);
    const verb = method.slice(dot + 1);
    if (method === "Page.startScreencast" || method === "Page.stopScreencast") {
      const result = await source.send(target.tabId, method, params);
      if (method === "Page.startScreencast") session.domains.add(SCREENCAST);
      else session.domains.delete(SCREENCAST);
      return result;
    }
    if (verb === "enable" || (method === "Target.setAutoAttach" && params?.autoAttach === true)) {
      const key = verb === "enable" ? domain : "Target";
      const held = this.#holders(target, key).length > 0;
      session.domains.add(key);
      if (held && !PARAMETERISED_ENABLES.has(key)) return {};
      try {
        return await source.send(target.tabId, method, params);
      } catch (error) {
        session.domains.delete(key);
        throw error;
      }
    }
    if (verb === "disable" || (method === "Target.setAutoAttach" && params?.autoAttach !== true)) {
      const key = verb === "disable" ? domain : "Target";
      session.domains.delete(key);
      if (this.#holders(target, key).length > 0) return {};
      return source.send(target.tabId, method, params);
    }
    return source.send(target.tabId, method, params);
  }

  // ---- targets and sessions ------------------------------------------------------------------------------------

  async #create(url: string): Promise<string> {
    const size = { ...this.#opts.size };
    const { source } = this.#opts;
    if (url === LENT_URL && !source.adoptLent) throw new CdpError("This browser has no lent tabs");
    const tab = url === LENT_URL && source.adoptLent ? await source.adoptLent() : await source.open(url, size);
    return (await this.#register(tab, size)).targetId;
  }

  /** A tab one of the relay's tabs opened: announced like a new target with its opener, so Playwright sees a popup. */
  async #adopt(tab: OpenedTab, openerTabId: string): Promise<void> {
    if (this.#closed || this.#byTab.has(tab.tabId)) return;
    await this.#register(tab, { ...this.#opts.size }, this.#byTab.get(openerTabId)?.targetId);
  }

  async #register(tab: OpenedTab, size: TabSize, openerId?: string): Promise<Target> {
    // Playwright ties a page's main frame to its target id (Chrome gives the main frame the target's id), so the
    // target keeps the tab's own id, as the tab itself reports it.
    const own = (await this.#opts.source.send(tab.tabId, "Target.getTargetInfo").catch(() => undefined)) as
      | { targetInfo?: { targetId?: unknown } }
      | undefined;
    const ownId = own?.targetInfo?.targetId;
    const target: Target = {
      targetId:
        typeof ownId === "string" && !this.#targets.has(ownId) ? ownId : randomUUID().replaceAll("-", "").toUpperCase(),
      tabId: tab.tabId,
      url: tab.url,
      title: tab.title,
      windowId: this.#nextWindow++,
      size,
      children: new Set(),
      ...(openerId ? { openerId } : {}),
    };
    this.#targets.set(target.targetId, target);
    this.#byTab.set(target.tabId, target);
    if (this.#discover) this.#event(undefined, "Target.targetCreated", { targetInfo: this.#info(target) });
    if (this.#autoAttach) this.#attachPrimary(target);
    return target;
  }

  #attachPrimary(target: Target): void {
    target.primary = this.#newSession(undefined, target);
    this.#event(undefined, "Target.attachedToTarget", {
      sessionId: target.primary,
      targetInfo: this.#info(target, true),
      waitingForDebugger: false,
    });
  }

  #newSession(parent: string | undefined, target?: Target): string {
    const id = randomBytes(16).toString("hex").toUpperCase();
    this.#sessions.set(id, { id, parent, target, domains: new Set() });
    return id;
  }

  /** The client detached a session: what it alone held is let go on the tab. */
  #detach(session: Session): void {
    this.#sessions.delete(session.id);
    const target = session.target;
    if (target) {
      if (target.primary === session.id) target.primary = undefined;
      for (const key of session.domains) {
        if (key === SCREENCAST || this.#holders(target, key).length > 0) continue;
        const method = key === "Target" ? "Target.setAutoAttach" : `${key}.disable`;
        const params =
          key === "Target" ? { autoAttach: false, waitForDebuggerOnStart: false, flatten: true } : undefined;
        void this.#opts.source.send(target.tabId, method, params).catch(() => undefined);
      }
      if (session.domains.has(SCREENCAST))
        void this.#opts.source.send(target.tabId, "Page.stopScreencast").catch(() => undefined);
    }
    this.#event(session.parent, "Target.detachedFromTarget", {
      sessionId: session.id,
      targetId: target?.targetId ?? this.#browserTargetId,
    });
  }

  /** The tab is gone: every session of it detaches, as when Chrome closes a target. */
  /** Why the device closed a target's tab, asked once by the driver when the page closes. */
  closedReason(targetId: string): string | undefined {
    const reason = this.#closedReasons.get(targetId);
    this.#closedReasons.delete(targetId);
    return reason;
  }

  #gone(target: Target): void {
    if (!this.#targets.delete(target.targetId)) return;
    this.#byTab.delete(target.tabId);
    for (const child of target.children) this.#children.delete(child);
    const sessions = this.#sessionsOf(target).sort(
      (a, b) => Number(a.id === target.primary) - Number(b.id === target.primary),
    );
    for (const session of sessions) {
      this.#sessions.delete(session.id);
      this.#event(session.parent, "Target.detachedFromTarget", { sessionId: session.id, targetId: target.targetId });
    }
    if (this.#discover) this.#event(undefined, "Target.targetDestroyed", { targetId: target.targetId });
  }

  #tabEvent(tabId: string, method: string, params: unknown, sessionId: string | undefined): void {
    const target = this.#byTab.get(tabId);
    if (!target) return;
    const child = (params as { sessionId?: unknown } | null)?.sessionId;
    if (method === "Target.attachedToTarget" && typeof child === "string") {
      target.children.add(child);
      this.#children.set(child, target);
    } else if (method === "Target.detachedFromTarget" && typeof child === "string") {
      target.children.delete(child);
      this.#children.delete(child);
    }
    if (sessionId !== undefined) {
      if (this.#children.has(sessionId)) this.#event(sessionId, method, params);
      return;
    }
    if (method === "net.quiet") {
      // Not a real CDP domain: all page sessions (including Playwright's alias CDPSession) need this driver signal.
      for (const session of this.#sessionsOf(target)) this.#event(session.id, method, params);
      return;
    }
    if (method === "Page.frameNavigated") {
      const frame = (params as { frame?: { parentId?: string; url?: string } }).frame;
      if (frame && !frame.parentId && typeof frame.url === "string") target.url = frame.url;
    }
    const key =
      method === "Page.screencastFrame" || method === "Page.screencastVisibilityChanged"
        ? SCREENCAST
        : method.slice(0, method.indexOf("."));
    const listening = this.#holders(target, key);
    const to = listening.length > 0 ? listening.map((s) => s.id) : target.primary ? [target.primary] : [];
    for (const id of to) this.#event(id, method, params);
  }

  #sessionsOf(target: Target): Session[] {
    return [...this.#sessions.values()].filter((s) => s.target === target);
  }

  #holders(target: Target, key: string): Session[] {
    return this.#sessionsOf(target).filter((s) => s.domains.has(key));
  }

  #target(targetId: unknown): Target {
    const target = typeof targetId === "string" ? this.#targets.get(targetId) : undefined;
    if (!target) throw new CdpError("No target with given id found");
    return target;
  }

  #window(windowId: unknown): Target {
    const target = [...this.#targets.values()].find((t) => t.windowId === windowId);
    if (!target) throw new CdpError("Browser window not found");
    return target;
  }

  #info(target: Target, attached = this.#sessionsOf(target).length > 0): Record<string, unknown> {
    return {
      targetId: target.targetId,
      type: "page",
      title: target.title,
      url: target.url,
      attached,
      canAccessOpener: false,
      ...(target.openerId ? { openerId: target.openerId } : {}),
      browserContextId: this.#contextId,
    };
  }

  #browserInfo(): Record<string, unknown> {
    return {
      targetId: this.#browserTargetId,
      type: "browser",
      title: "",
      url: "",
      attached: true,
      canAccessOpener: false,
    };
  }
}

/** Target.* methods a page session may send: its own frames' and workers' auto-attach. */
const PAGE_TARGET_METHODS = new Set(["Target.setAutoAttach", "Target.detachFromTarget"]);

function bounds(target: Target): Record<string, unknown> {
  return { left: 0, top: 0, width: target.size.width, height: target.size.height, windowState: "normal" };
}

function codeOf(error: unknown): number {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "number" ? code : -32000;
}
