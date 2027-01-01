// MCP connectors in the app server: the gateway holds every remote connector, token and sign-in; linked devices lend
// local MCP servers, which this side reaches itself over the device link (ADR 0033). This side keeps the policy (does
// the connector hold the user's data, which class a tool gets) and gives the agent and the Settings screen one view of
// all of them. The agent's tools and the App API both go through here.
import { Client, ProtocolError } from "@modelcontextprotocol/client";
import { isTimeoutError } from "@rei/network";
import {
  type Connector,
  type ConnectorTool,
  type ConnectorToolClass,
  type ConnectorToolsResponse,
  flattenResult,
  type GatewayConnector,
  MCP_ERROR_CODES,
  type McpConnectorCallResult,
  type McpProfile,
  type McpToolInfo,
  mcpToolCallOptions,
  toToolInfo,
} from "@rei/protocol";
import type { DeviceLinks } from "../devices/links.ts";
import { canonicalJson } from "../policy/decision.ts";
import type { ApprovalStore } from "../store/approvals.ts";
import type { AppStore } from "../store/store.ts";
import type { Clock } from "../util/clock.ts";
import { sha256Hex } from "../util/encoding.ts";
import { badRequest, HttpError, notFound } from "../util/errors.ts";
import { classifyError, type Logger } from "../util/log.ts";
import { LinkTransport } from "./link-transport.ts";

/** What a grant of an MCP call is made of: connector "mcp", operation "call", destination `<connector id>.<tool>`. */
export const MCP_GRANT_CONNECTOR = "mcp";
export const MCP_GRANT_OPERATION = "call";
export const mcpDestination = (connectorId: string, tool: string): string => `${connectorId}.${tool}`;

/** How long the agent reuses a connector's tool list (the gateway keeps its own cache). */
export const TOOLS_TTL_MS = 60_000;
const GATEWAY_TIMEOUT_MS = 15_000;
export const DEFAULT_MCP_CALL_TIMEOUT_MS = 655_000;

export const TOOL_CLASSES: readonly ConnectorToolClass[] = ["read_external", "write_external", "send", "irreversible"];
const isToolClass = (value: unknown): value is ConnectorToolClass =>
  typeof value === "string" && (TOOL_CLASSES as readonly string[]).includes(value);
const isMcpProfile = (value: unknown): value is McpProfile =>
  value === "always_ask" || value === "read_only" || value === "read_write" || value === "yolo";

/** Claimed effect, separate from provider authorization. Destructive always takes precedence. */
export function defaultClass(annotations: McpToolInfo["annotations"] | null | undefined): ConnectorToolClass {
  if (annotations?.destructiveHint === true) return "irreversible";
  if (annotations?.readOnlyHint === true) return "read_external";
  return "write_external";
}

/** A tool as its server describes it, without the fields Rei adds for clients: the shape a call is checked against. */
export type ToolDefinition = McpToolInfo & { [K in Exclude<keyof ConnectorTool, keyof McpToolInfo>]?: never };

/** The server's own definition of a listed tool. The gateway refuses a call whose definition carries anything more. */
export function toolDefinition(listed: ConnectorTool): ToolDefinition {
  const {
    defaultClass: _default,
    override: _override,
    effectiveClass: _effective,
    definitionFingerprint: _print,
    ...rest
  } = listed;
  return rest;
}

export interface McpDeps {
  store: AppStore;
  approvals: ApprovalStore;
  clock: Clock;
  log: Logger;
  /** The gateway's base URL; unset (faux mode): there are no connectors. */
  gatewayUrl: string | undefined;
  token: () => Promise<string | undefined>;
  fetchImpl?: typeof fetch | undefined;
  /** Linked devices, whose offers name the local MCP servers they lend. */
  devices?: DeviceLinks | undefined;
  /** REI_MCP_CALL_TIMEOUT_MS: the HTTP timeout for one MCP tool call through the gateway. */
  callTimeoutMs?: number | undefined;
  /** Device MCP call limits; default to the gateway's 5-minute idle and 10-minute total ceilings. */
  deviceCallTimeoutMs?: number | undefined;
  deviceMaxTotalTimeoutMs?: number | undefined;
}

/** A local MCP server a device lends, as its offer names it. */
interface DeviceSource {
  deviceId: string;
  label: string;
  key: string;
  name: string;
  /** SHA-256 of the server's command, arguments, environment names and folder: a changed definition is a new one. */
  fingerprint: string;
  online: boolean;
}

interface GatewayCallOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  beforeDispatch?: () => void;
  toolCall?: boolean;
}

/** A device connector's record, shaped like the gateway's. */
type SourceConnector = GatewayConnector & { source?: "device"; device?: { id: string; label: string } };

const DEVICE_PREFIX = "dev_";
export const deviceConnectorId = (deviceId: string, key: string): string => `${DEVICE_PREFIX}${deviceId}_${key}`;
export const DEVICE_OFFLINE = "The device is offline";
const isDeviceId = (id: string): boolean => id.startsWith(DEVICE_PREFIX);
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : "No answer.");
const deviceOnly = () => new HttpError(409, "device_connector", "Change this connector on its device.");

/** Why a tool call could not be made, as a sentence for the model. */
export class McpCallError extends Error {
  readonly code: string | undefined;
  constructor(message: string, code?: string) {
    super(message);
    this.code = code;
  }
}

const readTrustPrefix = (id: string): string => `mcp:read-trust:${encodeURIComponent(id)}:`;
const readTrustKey = (id: string, tool: string): string => `${readTrustPrefix(id)}${encodeURIComponent(tool)}`;
const profileKey = (id: string): string => `mcp:profile:${encodeURIComponent(id)}`;
/** A device connector's offer fingerprint joins its identity; a gateway connector's identity is as it always was. */
const withFingerprint = (fingerprint: string | undefined) => (fingerprint ? { fingerprint } : {});
const providerIdentityOf = (c: GatewayConnector, fingerprint: string | undefined): Promise<string> =>
  sha256Hex(
    canonicalJson({
      id: c.id,
      url: c.url,
      auth: c.auth,
      tokenHeader: c.tokenHeader,
      createdAt: c.createdAt,
      ...withFingerprint(fingerprint),
    }),
  );
const definitionFingerprintOf = (
  connector: GatewayConnector,
  tool: McpToolInfo,
  fingerprint: string | undefined,
): Promise<string> =>
  sha256Hex(
    canonicalJson({
      connector: {
        id: connector.id,
        name: connector.name,
        url: connector.url,
        auth: connector.auth,
        tokenHeader: connector.tokenHeader,
        createdAt: connector.createdAt,
        ...withFingerprint(fingerprint),
      },
      tool,
    }),
  );

export class McpService {
  readonly #d: McpDeps;
  readonly #cache = new Map<string, { at: number; tools: McpToolInfo[]; fetchedAt: number }>();
  readonly #listeners = new Set<(connectorId: string | undefined) => void>();
  /** What the last connector list said (ids, names, addresses and states), to notice changes made elsewhere. */
  #listed: string | undefined;
  /** The MCP servers devices lend, by connector id; kept while a device is offline, so its connectors show as such. */
  readonly #sources = new Map<string, DeviceSource>();
  /** One MCP client per device connector while its device is online and its definition unchanged. */
  readonly #clients = new Map<string, { fingerprint: string; ready: Promise<Client> }>();

  constructor(deps: McpDeps) {
    this.#d = deps;
    deps.devices?.onChange((deviceId) => this.#deviceChanged(deviceId));
  }

  get #callTimeoutMs(): number {
    return this.#d.callTimeoutMs ?? DEFAULT_MCP_CALL_TIMEOUT_MS;
  }

  get #deviceCallOptions() {
    return mcpToolCallOptions(this.#d.deviceCallTimeoutMs, this.#d.deviceMaxTotalTimeoutMs);
  }

  /** Whether an error from the gateway HTTP call was a timeout rather than an unreachable gateway. */
  #isTimeout(cause: unknown, signal: AbortSignal | undefined): boolean {
    return signal?.aborted !== true && isTimeoutError(cause);
  }

  /** A wrapped failure for the model, preserving the HttpError code for the Trace. */
  #callFailure(connectorName: string, error: unknown): McpCallError {
    return new McpCallError(this.#failure(connectorName, error), error instanceof HttpError ? error.code : undefined);
  }

  /** A connector-unreachable failure for the model, preserving its stable code. */
  #unreachableFailure(connectorName: string, cause: unknown): McpCallError {
    return new McpCallError(
      this.#failure(connectorName, new HttpError(502, MCP_ERROR_CODES.connectorUnreachable, messageOf(cause))),
      MCP_ERROR_CODES.connectorUnreachable,
    );
  }

  // ---- devices -----------------------------------------------------------------------------------------------------

  /** A device linked, changed what it lends, or went offline: its connectors follow, and stale clients are dropped. */
  #deviceChanged(deviceId: string): void {
    const links = this.#d.devices;
    if (!links) return;
    const linked = links.list().find((l) => l.deviceId === deviceId);
    let changed = false;
    const offered = new Set<string>();
    for (const server of linked?.offers.mcp ?? []) {
      const id = deviceConnectorId(deviceId, server.key);
      offered.add(id);
      const next: DeviceSource = {
        deviceId,
        label: linked!.label,
        key: server.key,
        name: server.name,
        fingerprint: server.fingerprint,
        online: true,
      };
      const prior = this.#sources.get(id);
      if (canonicalJson(prior ?? null) === canonicalJson(next)) continue;
      changed = true;
      this.#sources.set(id, next);
      if (prior?.fingerprint !== next.fingerprint) {
        this.#dropClient(id);
        this.#cache.delete(id);
      }
    }
    for (const [id, source] of this.#sources) {
      if (source.deviceId !== deviceId || offered.has(id)) continue;
      changed = true;
      this.#dropClient(id);
      // Offline: kept, and shown as unavailable. Linked without it: the owner removed it on the device.
      if (linked) {
        this.#sources.delete(id);
        this.#cache.delete(id);
      } else this.#sources.set(id, { ...source, online: false });
    }
    if (changed) this.#changed();
  }

  /** A device signed out or was revoked: it cannot come back to lend these, so its connectors go with what was kept of them. */
  removeDevice(deviceId: string): void {
    let changed = false;
    for (const [id, source] of this.#sources) {
      if (source.deviceId !== deviceId) continue;
      changed = true;
      this.#sources.delete(id);
      this.#dropClient(id);
      this.#cache.delete(id);
      this.#forget(id);
      this.#d.log.info("connector.removed", { connectorId: id });
    }
    if (changed) this.#changed();
  }

  /** Deletes the settings, trust and grants kept for a connector that is gone. */
  #forget(id: string): void {
    this.#d.store.tx(() => {
      this.#db.run("DELETE FROM connector_settings WHERE connector_id = ?", id);
      this.#db.run("DELETE FROM tool_overrides WHERE connector_id = ?", id);
      this.#d.store.metaSet(profileKey(id), null);
      const prefix = readTrustPrefix(id);
      this.#db.run("DELETE FROM meta WHERE substr(key, 1, ?) = ?", prefix.length, prefix);
      this.#d.approvals.revokeDestinationsOf(MCP_GRANT_CONNECTOR, `${id}.`);
    });
  }

  #deviceConnector(id: string, s: DeviceSource): SourceConnector {
    return {
      id,
      name: `${s.name} on ${s.label}`,
      url: `rei-device://${s.deviceId}/${s.key}`,
      auth: "none",
      status: s.online ? "connected" : "error",
      error: s.online ? null : DEVICE_OFFLINE,
      toolCount: this.#cache.get(id)?.tools.length ?? null,
      // Stable across links: the offer's fingerprint, not a time, tells definitions apart.
      createdAt: 0,
      source: "device",
      device: { id: s.deviceId, label: s.label },
    };
  }

  #deviceList(): SourceConnector[] {
    return [...this.#sources].map(([id, s]) => this.#deviceConnector(id, s));
  }

  #fingerprint(connectorId: string): string | undefined {
    return this.#sources.get(connectorId)?.fingerprint;
  }

  #providerIdentity(c: GatewayConnector): Promise<string> {
    return providerIdentityOf(c, this.#fingerprint(c.id));
  }

  #definitionFingerprint(c: GatewayConnector, tool: McpToolInfo): Promise<string> {
    return definitionFingerprintOf(c, tool, this.#fingerprint(c.id));
  }

  /** The MCP client of a device connector, connected over the link (started on the device on first use). */
  async #client(id: string): Promise<Client> {
    const links = this.#d.devices;
    const source = this.#sources.get(id);
    if (!links || !source?.online || !links.online(source.deviceId))
      throw new HttpError(503, MCP_ERROR_CODES.deviceOffline, DEVICE_OFFLINE);
    const have = this.#clients.get(id);
    if (have && have.fingerprint === source.fingerprint) return have.ready;
    if (have) this.#dropClient(id);
    const client = new Client({ name: "rei", version: "1" }, { capabilities: {} });
    const entry = {
      fingerprint: source.fingerprint,
      ready: client.connect(new LinkTransport(links, source.deviceId, source.key)).then(() => client),
    };
    this.#clients.set(id, entry);
    const forget = () => {
      if (this.#clients.get(id) === entry) this.#clients.delete(id);
    };
    client.onclose = forget;
    try {
      return await entry.ready;
    } catch (error) {
      forget();
      void client.close().catch(() => undefined);
      throw new HttpError(
        502,
        MCP_ERROR_CODES.connectorUnreachable,
        `The MCP server on ${source.label} did not start (${error instanceof Error ? error.message : "no answer"}).`,
      );
    }
  }

  #dropClient(id: string): void {
    const have = this.#clients.get(id);
    if (!have) return;
    this.#clients.delete(id);
    void have.ready.then((client) => client.close()).catch(() => undefined);
  }

  async #deviceTools(id: string): Promise<McpToolInfo[]> {
    const client = await this.#client(id);
    try {
      const result = await client.listTools(undefined, { timeout: GATEWAY_TIMEOUT_MS });
      return result.tools.map(toToolInfo);
    } catch (error) {
      this.#dropClient(id);
      throw new HttpError(
        502,
        MCP_ERROR_CODES.connectorUnreachable,
        error instanceof Error ? error.message : "No answer.",
      );
    }
  }

  get #db() {
    return this.#d.store.db;
  }

  // ---- the gateway -------------------------------------------------------------------------------------------------

  /** A gateway HTTP timeout: an MCP tool call may still be running remotely; other requests are plain gateway timeouts. */
  #gatewayTimeout(options: GatewayCallOptions, phase: "answer" | "finish its answer"): HttpError {
    return options.toolCall
      ? new HttpError(
          504,
          MCP_ERROR_CODES.timeout,
          `The gateway did not ${phase} before the MCP call timeout; the remote tool may still be running.`,
        )
      : new HttpError(504, MCP_ERROR_CODES.gatewayTimeout, "The gateway did not answer before the request timed out.");
  }

  async #gateway<T = Record<string, unknown>>(
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    body?: unknown,
    options: GatewayCallOptions = {},
  ): Promise<T> {
    const base = this.#d.gatewayUrl;
    if (!base)
      throw new HttpError(
        503,
        MCP_ERROR_CODES.gatewayUnavailable,
        "Connectors need the gateway, which isn't running here.",
      );
    const doFetch = this.#d.fetchImpl ?? globalThis.fetch.bind(globalThis);
    const token = await this.#d.token();
    const timeoutMs = options.timeoutMs ?? GATEWAY_TIMEOUT_MS;
    const signal = options.signal;
    const requestSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs);
    options.beforeDispatch?.();
    let res: Response;
    try {
      res = await doFetch(`${base.replace(/\/+$/, "")}${path}`, {
        method,
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: requestSignal,
      });
    } catch (cause) {
      if (this.#isTimeout(cause, signal)) throw this.#gatewayTimeout(options, "answer");
      throw new HttpError(502, MCP_ERROR_CODES.gatewayUnavailable, "The gateway could not be reached.");
    }
    if (res.status === 204) return undefined as T;
    let parsed: unknown;
    try {
      parsed = await res.json();
    } catch (cause) {
      if (this.#isTimeout(cause, signal)) throw this.#gatewayTimeout(options, "finish its answer");
      parsed = undefined;
    }
    if (!res.ok) {
      const info = (parsed as { error?: { code?: unknown; message?: unknown } } | undefined)?.error;
      throw new HttpError(
        res.status >= 400 && res.status < 600 ? res.status : 502,
        typeof info?.code === "string" ? info.code : MCP_ERROR_CODES.connectorUnreachable,
        typeof info?.message === "string" ? info.message : "The gateway could not answer that.",
      );
    }
    return parsed as T;
  }

  // ---- policy rows -------------------------------------------------------------------------------------------------

  holdsPrivate(connectorId: string): boolean {
    const row = this.#db.get<{ holds_private: number }>(
      "SELECT holds_private FROM connector_settings WHERE connector_id = ?",
      connectorId,
    );
    return row ? row.holds_private !== 0 : true;
  }
  #overrides(connectorId: string): Map<string, ConnectorToolClass> {
    const rows = this.#db.all<{ tool: string; action_class: string }>(
      "SELECT tool, action_class FROM tool_overrides WHERE connector_id = ?",
      connectorId,
    );
    return new Map(
      rows.filter((r) => isToolClass(r.action_class)).map((r) => [r.tool, r.action_class as ConnectorToolClass]),
    );
  }
  async effectiveClass(
    connectorId: string,
    tool: McpToolInfo,
    connector?: GatewayConnector,
  ): Promise<ConnectorToolClass> {
    // Owner overrides change classification, but never lower the destructive floor. Consent is separate.
    if (defaultClass(tool.annotations) === "irreversible") return "irreversible";
    const override = this.#overrides(connectorId).get(tool.name);
    if (
      override === "read_external" &&
      (!connector ||
        this.#d.store.metaGet(readTrustKey(connectorId, tool.name)) !==
          (await this.#definitionFingerprint(connector, tool)))
    )
      return "write_external";
    return override ?? defaultClass(tool.annotations);
  }

  /** Drift removes manual Read overrides permanently; provider-scoped consent is separate. */
  async #invalidateReads(connector: GatewayConnector, tools: McpToolInfo[]): Promise<void> {
    const invalid: { name: string; pin: string | undefined }[] = [];
    for (const [name, actionClass] of this.#overrides(connector.id)) {
      if (actionClass !== "read_external") continue;
      const pin = this.#d.store.metaGet(readTrustKey(connector.id, name));
      const matches = tools.filter((t) => t.name === name);
      if (matches.length === 1 && pin === (await this.#definitionFingerprint(connector, matches[0]!))) continue;
      invalid.push({ name, pin });
    }
    this.#d.store.tx(() => {
      for (const { name, pin } of invalid) {
        // Do not erase a newer owner selection while the digest was being computed.
        if (
          this.#overrides(connector.id).get(name) !== "read_external" ||
          this.#d.store.metaGet(readTrustKey(connector.id, name)) !== pin
        )
          continue;
        this.#db.run("DELETE FROM tool_overrides WHERE connector_id = ? AND tool = ?", connector.id, name);
        this.#d.store.metaSet(readTrustKey(connector.id, name), null);
        this.#d.log.info("connector.read_trust_invalidated", {
          connectorId: connector.id,
          tool: name,
          reason: "missing_or_changed_definition_binding",
        });
      }
    });
  }

  /** Local owner configuration included in both the approval and the final dispatch check. */
  configuration(connectorId: string, tool: string): string {
    return canonicalJson({
      override: this.#overrides(connectorId).get(tool) ?? null,
      readTrust: this.#d.store.metaGet(readTrustKey(connectorId, tool)) ?? null,
      holdsPrivate: this.holdsPrivate(connectorId),
    });
  }

  /** Persisted revision catches profile changes, including change-and-restore, before dispatch. */
  profileAuthority(id: string): string {
    return this.#d.store.metaGet(profileKey(id)) ?? "missing";
  }

  async #profile(c: GatewayConnector): Promise<{ profile: McpProfile; revision: string }> {
    const identity = await this.#providerIdentity(c);
    const stored = this.#d.store.metaGet(profileKey(c.id));
    if (stored) {
      try {
        const row = JSON.parse(stored);
        if (row.identity === identity && isMcpProfile(row.profile) && typeof row.revision === "string" && row.revision)
          return row;
      } catch {
        /* invalid or stale profile resets safely, never to YOLO */
      }
    }
    const profile: McpProfile = "always_ask";
    const row = { identity, profile, revision: crypto.randomUUID() };
    this.#d.store.tx(() => {
      this.#d.store.metaSet(profileKey(c.id), JSON.stringify(row));
    });
    this.#d.log.info(stored ? "connector.mcp_profile_invalidated" : "connector.mcp_profile_initialized", {
      connectorId: c.id,
      profile,
      identity,
      revision: row.revision,
    });
    return row;
  }

  async setProfile(
    id: string,
    profile: McpProfile,
    expectedIdentity: string,
    expectedRevision: string,
    confirmYolo = false,
  ): Promise<Connector> {
    if (!isMcpProfile(profile)) throw badRequest("bad_request", "Unknown MCP permission profile.");
    const c = await this.#find(id);
    if (!c) throw notFound("That connector does not exist.");
    const identity = await this.#providerIdentity(c);
    const current = await this.#profile(c);
    let liveRevision: unknown;
    try {
      liveRevision = JSON.parse(this.profileAuthority(id)).revision;
    } catch {
      /* missing authority fails closed */
    }
    if (expectedIdentity !== identity || expectedRevision !== current.revision || expectedRevision !== liveRevision)
      throw new HttpError(
        409,
        "connector_changed",
        "The connector or its permissions changed. Refresh Settings and review them again.",
      );
    if (profile === "yolo" && !confirmYolo)
      throw badRequest(
        "confirmation_required",
        "YOLO can write, send and permanently delete data without asking. Explicit confirmation is required.",
      );
    const revision = crypto.randomUUID();
    this.#d.store.metaSet(profileKey(id), JSON.stringify({ identity, profile, revision }));
    this.#d.log.info("connector.mcp_profile_changed", { connectorId: id, profile, identity, revision });
    return this.#merge(c);
  }

  // ---- the App API -------------------------------------------------------------------------------------------------

  async #merge(c: GatewayConnector): Promise<Connector> {
    const profile = await this.#profile(c);
    return {
      ...c,
      holdsPrivate: this.holdsPrivate(c.id),
      mcpProfile: profile.profile,
      mcpProfileRevision: profile.revision,
      providerIdentity: await this.#providerIdentity(c),
    };
  }

  /**
   * Calls `listener` when what the connectors offer may have changed: a connector added, renamed, removed or signed in,
   * a state change, or a tool list that differs from the one cached. Returns the unsubscribe function.
   */
  onChange(listener: (connectorId: string | undefined) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
  #changed(connectorId?: string): void {
    for (const listener of this.#listeners) {
      try {
        listener(connectorId);
      } catch (error) {
        this.#d.log.warn("connector.change_listener_failed", { error: error instanceof Error ? error.name : "error" });
      }
    }
  }

  /** Every connector: the gateway's (when there is a gateway; its failure throws), then the devices'. */
  async list(): Promise<Connector[]> {
    const gateway = this.#d.gatewayUrl
      ? (await this.#gateway<{ connectors: GatewayConnector[] }>("GET", "/mcp/connectors")).connectors
      : [];
    return this.#mergeListed([...gateway, ...this.#deviceList()]);
  }

  async #mergeListed(connectors: GatewayConnector[]): Promise<Connector[]> {
    const listed = canonicalJson(connectors.map((c) => [c.id, c.name, c.url, c.status, c.createdAt, c.tokenHeader]));
    const changed = this.#listed !== undefined && this.#listed !== listed;
    this.#listed = listed;
    if (changed) this.#changed();
    return Promise.all(connectors.map((c) => this.#merge(c)));
  }

  async create(input: {
    name: string;
    url: string;
    token?: string;
    tokenHeader?: string;
    ownerKey?: string;
    auth?: "none" | "token" | "oauth";
  }): Promise<Connector> {
    const body = await this.#gateway<{ connector: GatewayConnector }>("POST", "/mcp/connectors", {
      name: input.name,
      url: input.url,
      ...(input.ownerKey ? { ownerKey: input.ownerKey, auth: input.auth } : {}),
      ...(input.token !== undefined ? { token: input.token } : {}),
      ...(input.tokenHeader !== undefined ? { tokenHeader: input.tokenHeader } : {}),
    });
    const connector = body.connector;
    this.#d.log.info("connector.created", {
      connectorId: connector.id,
      auth: connector.auth,
      status: connector.status,
    });
    this.#changed(connector.id);
    return this.#merge(connector);
  }

  async update(
    id: string,
    input: { name?: string; token?: string | null; tokenHeader?: string | null; holdsPrivate?: boolean },
  ): Promise<Connector> {
    let connector: GatewayConnector | undefined;
    const authenticationChanged = input.token !== undefined || input.tokenHeader !== undefined;
    if (isDeviceId(id) && (input.name !== undefined || authenticationChanged)) throw deviceOnly();
    if (input.name !== undefined || authenticationChanged) {
      const body = await this.#gateway<{ connector: GatewayConnector }>(
        "PATCH",
        `/mcp/connectors/${encodeURIComponent(id)}`,
        {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.token !== undefined ? { token: input.token } : {}),
          ...(input.tokenHeader !== undefined ? { tokenHeader: input.tokenHeader } : {}),
        },
      );
      connector = body.connector;
      this.#cache.delete(id);
      if (authenticationChanged) {
        this.#d.store.metaSet(
          profileKey(id),
          JSON.stringify({
            identity: await this.#providerIdentity(connector),
            profile: "always_ask",
            revision: crypto.randomUUID(),
          }),
        );
        this.#d.log.info("connector.mcp_profile_invalidated", { connectorId: id, reason: "authentication_changed" });
      }
    }
    if (input.holdsPrivate !== undefined) {
      if (!connector) connector = (await this.#find(id)) ?? undefined;
      if (!connector) throw notFound("That connector does not exist.");
      this.#db.run(
        "INSERT INTO connector_settings (connector_id, holds_private) VALUES (?, ?) ON CONFLICT (connector_id) DO UPDATE SET holds_private = excluded.holds_private",
        id,
        input.holdsPrivate ? 1 : 0,
      );
      this.#d.log.info("connector.holds_private_changed", { connectorId: id, holdsPrivate: input.holdsPrivate });
    }
    if (!connector) throw badRequest("bad_request", "Nothing to change.");
    this.#changed(id);
    return this.#merge(connector);
  }

  async remove(id: string): Promise<void> {
    if (isDeviceId(id)) throw deviceOnly();
    await this.#gateway<void>("DELETE", `/mcp/connectors/${encodeURIComponent(id)}`);
    this.#cache.delete(id);
    this.#forget(id);
    this.#d.log.info("connector.removed", { connectorId: id });
    this.#changed(id);
  }

  async oauthStart(
    id: string,
    input: { redirectUri: string; clientId?: string; clientSecret?: string },
  ): Promise<string> {
    if (isDeviceId(id)) throw deviceOnly();
    const body = await this.#gateway<{ authorizationUrl?: unknown }>(
      "POST",
      `/mcp/connectors/${encodeURIComponent(id)}/oauth/start`,
      {
        redirectUri: input.redirectUri,
        ...(input.clientId !== undefined ? { clientId: input.clientId } : {}),
        ...(input.clientSecret !== undefined ? { clientSecret: input.clientSecret } : {}),
      },
    );
    if (typeof body?.authorizationUrl !== "string")
      throw new HttpError(502, "oauth_failed", "The gateway gave no sign-in address.");
    return body.authorizationUrl;
  }

  async oauthFinish(input: { state: string; code: string; iss?: string }): Promise<Connector> {
    const body = await this.#gateway<{ connector: GatewayConnector }>("POST", "/mcp/oauth/callback", {
      state: input.state,
      code: input.code,
      ...(input.iss !== undefined ? { iss: input.iss } : {}),
    });
    const connector = body.connector;
    this.#cache.delete(connector.id);
    this.#d.log.info("connector.signed_in", { connectorId: connector.id, status: connector.status });
    this.#changed(connector.id);
    return this.#merge(connector);
  }

  async #find(id: string): Promise<GatewayConnector | undefined> {
    if (isDeviceId(id)) return this.#deviceList().find((c) => c.id === id);
    if (!this.#d.gatewayUrl) return undefined;
    const body = await this.#gateway<{ connectors: GatewayConnector[] }>("GET", "/mcp/connectors");
    return body.connectors.find((c) => c.id === id);
  }

  /** The tools of a connector, from the cache unless `refresh`. Throws the gateway's error (needs_auth, connector_not_found…). */
  async #toolList(
    id: string,
    refresh: boolean,
    connector: GatewayConnector,
  ): Promise<{ tools: McpToolInfo[]; fetchedAt: number }> {
    const now = this.#d.clock.now();
    const hit = this.#cache.get(id);
    if (!refresh && hit && now - hit.at < TOOLS_TTL_MS) {
      await this.#invalidateReads(connector, hit.tools);
      return hit;
    }
    let entry: { at: number; tools: McpToolInfo[]; fetchedAt: number };
    if (isDeviceId(id)) entry = { at: now, tools: await this.#deviceTools(id), fetchedAt: now };
    else {
      const body = await this.#gateway<{ tools?: McpToolInfo[]; fetchedAt?: number }>(
        "GET",
        `/mcp/connectors/${encodeURIComponent(id)}/tools${refresh ? "?refresh=1" : ""}`,
      );
      entry = { at: now, tools: body.tools ?? [], fetchedAt: Number(body.fetchedAt) || now };
    }
    this.#cache.set(id, entry);
    await this.#invalidateReads(connector, entry.tools);
    if (hit && canonicalJson(hit.tools) !== canonicalJson(entry.tools)) this.#changed(id);
    return entry;
  }

  async tools(id: string, refresh: boolean): Promise<ConnectorToolsResponse> {
    const connector = await this.#find(id);
    if (!connector) throw notFound("That connector does not exist.");
    const { tools, fetchedAt } = await this.#toolList(id, refresh, connector);
    const overrides = this.#overrides(id);
    return {
      tools: await Promise.all(
        tools.map(
          async (t): Promise<ConnectorTool> => ({
            ...t,
            defaultClass: defaultClass(t.annotations),
            override: overrides.get(t.name) ?? null,
            effectiveClass: await this.effectiveClass(id, t, connector),
            definitionFingerprint: await this.#definitionFingerprint(connector, t),
          }),
        ),
      ),
      fetchedAt,
    };
  }

  async setOverride(
    id: string,
    tool: string,
    actionClass: ConnectorToolClass | null,
    expectedFingerprint?: string,
  ): Promise<void> {
    let fingerprint: string | undefined;
    if (actionClass !== null) {
      let resolved;
      try {
        resolved = await this.resolve(id, tool, true);
      } catch (error) {
        if (error instanceof McpCallError) throw new HttpError(409, MCP_ERROR_CODES.toolChanged, error.message);
        throw error;
      }
      if (resolved.connector.id !== id) throw notFound("That connector does not exist.");
      fingerprint = await this.#definitionFingerprint(resolved.connector, resolved.tool);
      if (expectedFingerprint !== undefined && expectedFingerprint !== fingerprint)
        throw new HttpError(
          409,
          MCP_ERROR_CODES.toolChanged,
          "The tool definition changed. Refresh the tools and review it before trusting it again.",
        );
    }
    this.#d.store.tx(() => {
      if (actionClass === null)
        this.#db.run("DELETE FROM tool_overrides WHERE connector_id = ? AND tool = ?", id, tool);
      else
        this.#db.run(
          "INSERT INTO tool_overrides (connector_id, tool, action_class) VALUES (?, ?, ?) ON CONFLICT (connector_id, tool) DO UPDATE SET action_class = excluded.action_class",
          id,
          tool,
          actionClass,
        );
      this.#d.store.metaSet(readTrustKey(id, tool), actionClass === "read_external" ? fingerprint! : null);
    });
    this.#d.log.info("connector.tool_class_changed", {
      connectorId: id,
      tool,
      actionClass: actionClass ?? "default",
      ...(fingerprint ? { definitionFingerprint: fingerprint } : {}),
    });
  }

  // ---- the agent ---------------------------------------------------------------------------------------------------

  /**
   * Every connector, and the tools of the connected ones. A connector whose list fails has none this time and is named
   * in `failed`, so the caller can retry it: a discovery that raced a restart must not cost the session its tools.
   */
  async connectorTools(): Promise<{
    connectors: Connector[];
    tools: Map<string, McpToolInfo[]>;
    reachable: boolean;
    failed: { id: string; name: string }[];
  }> {
    const tools = new Map<string, McpToolInfo[]>();
    const failed: { id: string; name: string }[] = [];
    let all: Connector[];
    let reachable = true;
    try {
      all = await this.list();
    } catch (error) {
      this.#d.log.warn("connector.list_unavailable", { ...classifyError(error) });
      // The devices' connectors do not need the gateway.
      all = await this.#mergeListed(this.#deviceList());
      reachable = false;
      if (all.length === 0) return { connectors: [], tools, reachable, failed };
    }
    await Promise.all(
      all
        .filter((c) => c.status === "connected")
        .map(async (c) => {
          try {
            tools.set(c.id, (await this.#toolList(c.id, false, c)).tools);
          } catch (error) {
            failed.push({ id: c.id, name: c.name });
            this.#d.log.warn("connector.tools_unavailable", {
              connectorId: c.id,
              connectorName: c.name,
              ...classifyError(error),
            });
          }
        }),
    );
    failed.sort((a, b) => a.id.localeCompare(b.id));
    return { connectors: all, tools, reachable, failed };
  }

  /** The connector a model named (its id, or its name in any case) and the tool, with the class the call is decided as. */
  async resolve(
    connectorRef: string,
    toolName: string,
    refresh = false,
  ): Promise<{
    connector: Connector;
    tool: McpToolInfo;
    actionClass: ConnectorToolClass;
    binding: string;
    configuration: string;
    profileAuthority: string;
  }> {
    const ref = connectorRef.trim().toLowerCase();
    const named = (c: Connector) => c.id.toLowerCase() === ref || c.name.toLowerCase() === ref;
    let all: Connector[];
    try {
      all = await this.list();
    } catch {
      // A device's connector does not need the gateway.
      all = (await this.#mergeListed(this.#deviceList())).filter(named);
      if (all.length === 0)
        throw new McpCallError(
          "The connectors could not be reached right now (the gateway did not answer). Try again in a moment.",
        );
    }
    let connector = all.find((c) => c.id.toLowerCase() === ref) ?? all.find((c) => c.name.toLowerCase() === ref);
    if (!connector) {
      const names = all.map((c) => c.name);
      throw new McpCallError(
        names.length === 0
          ? "There is no connector. Tell the user to add one in Settings → Capabilities → Connectors."
          : `There is no connector "${connectorRef}". The connectors are: ${names.join(", ")}.`,
      );
    }
    const { id, name, status } = connector;
    let tools: McpToolInfo[];
    try {
      if (status === "needs_auth") throw new HttpError(409, MCP_ERROR_CODES.needsAuth, "Sign in again.");
      tools = (await this.#toolList(id, refresh || status === "error", connector)).tools;
      if (status === "error") {
        // The tool list can heal the connector. Bind the call to its current state before authorizing it.
        const recovered = (await this.list()).find((c) => c.id === id);
        if (!recovered) throw new HttpError(404, MCP_ERROR_CODES.connectorNotFound, "The connector was removed.");
        if (recovered.status === "needs_auth") throw new HttpError(409, MCP_ERROR_CODES.needsAuth, "Sign in again.");
        if (recovered.status !== "connected")
          throw new HttpError(
            502,
            MCP_ERROR_CODES.connectorUnreachable,
            recovered.error ?? "The connector is still unavailable.",
          );
        if (recovered.providerIdentity !== connector.providerIdentity || recovered.name !== name)
          throw new HttpError(
            409,
            MCP_ERROR_CODES.toolChanged,
            "The connector changed during recovery. Inspect it again.",
          );
        connector = recovered;
      }
    } catch (error) {
      throw this.#callFailure(name, error);
    }
    const matches = tools.filter((t) => t.name === toolName);
    if (matches.length > 1)
      throw new McpCallError("The connector returned ambiguous tool definitions; the call was not executed.");
    const tool = matches[0];
    if (!tool) throw new McpCallError(`${connector.name} no longer has the tool "${toolName}". Tell the user.`);
    const actionClass = await this.effectiveClass(connector.id, tool, connector);
    const configuration = this.configuration(connector.id, toolName);
    const profileAuthority = this.profileAuthority(connector.id);
    const binding = await sha256Hex(
      canonicalJson({
        connector: {
          id: connector.id,
          name: connector.name,
          url: connector.url,
          auth: connector.auth,
          tokenHeader: connector.tokenHeader,
          createdAt: connector.createdAt,
          status: connector.status,
          ...withFingerprint(this.#fingerprint(connector.id)),
        },
        tool,
        actionClass,
        configuration,
        profileAuthority,
      }),
    );
    return { connector, tool, actionClass, binding, configuration, profileAuthority };
  }

  /** One sentence for the model about a failed gateway answer. */
  #failure(connectorName: string, error: unknown): string {
    if (error instanceof HttpError) {
      if (error.code === MCP_ERROR_CODES.needsAuth)
        return `${connectorName} needs the user to sign in again. Tell the user to open Settings → Capabilities → Connectors and sign in to ${connectorName}, then end your turn.`;
      if (error.code === MCP_ERROR_CODES.connectorNotFound) return `${connectorName} was removed. Tell the user.`;
      if (error.code === MCP_ERROR_CODES.deviceOffline)
        return `${connectorName} is not available: ${DEVICE_OFFLINE.toLowerCase()}. Tell the user; it works again once the device is back.`;
      if (error.code === MCP_ERROR_CODES.timeout)
        return `${connectorName} timed out after waiting (${error.message}) The action may still be running on the remote service; do not blindly re-execute side-effecting calls.`;
      if (error.code === MCP_ERROR_CODES.toolError)
        return `${connectorName} rejected the request or arguments (${error.message}) Fix the request before retrying.`;
      if (error.code === MCP_ERROR_CODES.connectorUnreachable || error.code === MCP_ERROR_CODES.gatewayUnavailable)
        return `${connectorName} could not be reached right now (${error.message}) Do not retry more than once.`;
      return `${connectorName} failed: ${error.message}`;
    }
    return `${connectorName} failed.`;
  }

  async dismissConfirmation(connectorId: string, id: string): Promise<void> {
    if (isDeviceId(connectorId)) return;
    await this.#gateway<void>(
      "DELETE",
      `/mcp/connectors/${encodeURIComponent(connectorId)}/confirmations/${encodeURIComponent(id)}`,
    ).catch(() => {}); // The gateway also expires abandoned confirmations.
  }

  async call(
    connector: Connector,
    tool: string,
    args: Record<string, unknown>,
    stepId: string | undefined,
    guard: {
      definition: ToolDefinition;
      beforeDispatch: () => void;
      confirmationId?: string | undefined;
      signal?: AbortSignal | undefined;
    },
  ): Promise<McpConnectorCallResult> {
    if (isDeviceId(connector.id)) return this.#deviceCall(connector, tool, args, guard);
    try {
      const body = await this.#gateway<{
        confirmation?: { id?: unknown; question?: unknown; message?: unknown; expiresAt?: unknown };
        isError?: unknown;
        text?: unknown;
        structured?: unknown;
        truncated?: unknown;
        media?: unknown;
      }>(
        "POST",
        `/mcp/connectors/${encodeURIComponent(connector.id)}/call`,
        {
          tool,
          arguments: args,
          formConfirmations: true,
          ...(guard.confirmationId ? { confirmationId: guard.confirmationId } : {}),
          expected: {
            connector: {
              id: connector.id,
              name: connector.name,
              url: connector.url,
              auth: connector.auth,
              tokenHeader: connector.tokenHeader,
              status: connector.status,
              createdAt: connector.createdAt,
            },
            tool: guard.definition,
          },
          ...(stepId ? { stepId } : {}),
        },
        {
          timeoutMs: this.#callTimeoutMs,
          ...(guard.signal ? { signal: guard.signal } : {}),
          beforeDispatch: guard.beforeDispatch,
          toolCall: true,
        },
      );
      if (body.confirmation !== undefined) {
        const { id, question, message, expiresAt } = body.confirmation ?? {};
        if (
          typeof id !== "string" ||
          typeof question !== "string" ||
          typeof message !== "string" ||
          typeof expiresAt !== "number" ||
          !Number.isFinite(expiresAt)
        )
          throw new McpCallError("The gateway returned an invalid MCP confirmation.");
        return { confirmation: { id, question, message, expiresAt } };
      }
      return {
        isError: body.isError === true,
        text: typeof body.text === "string" ? body.text : "",
        structured: body.structured ?? null,
        truncated: body.truncated === true,
        ...(Array.isArray(body.media) ? { media: body.media as import("@rei/protocol").McpResultMedia[] } : {}),
      };
    } catch (error) {
      if (error instanceof McpCallError) throw error;
      if (error instanceof HttpError && error.code === MCP_ERROR_CODES.needsAuth) this.#cache.delete(connector.id);
      throw this.#callFailure(connector.name, error);
    }
  }

  /** A call to a device's MCP server: the definition is checked again on the same client, then the tool runs. */
  async #deviceCall(
    connector: Connector,
    tool: string,
    args: Record<string, unknown>,
    guard: { definition: ToolDefinition; beforeDispatch: () => void; signal?: AbortSignal | undefined },
  ): Promise<McpConnectorCallResult> {
    let client: Client;
    try {
      client = await this.#client(connector.id);
    } catch (error) {
      throw this.#callFailure(connector.name, error);
    }
    let current: McpToolInfo[];
    try {
      current = (
        await client.listTools(undefined, {
          timeout: GATEWAY_TIMEOUT_MS,
          ...(guard.signal ? { signal: guard.signal } : {}),
        })
      ).tools.map(toToolInfo);
    } catch (error) {
      this.#dropClient(connector.id);
      if (this.#isTimeout(error, guard.signal))
        throw this.#callFailure(
          connector.name,
          new HttpError(
            504,
            MCP_ERROR_CODES.requestTimeout,
            "The device MCP server did not answer before listing its tools.",
          ),
        );
      throw this.#unreachableFailure(connector.name, error);
    }
    const matches = current.filter((t) => t.name === tool);
    const listed = this.#deviceList().find((c) => c.id === connector.id);
    if (
      matches.length !== 1 ||
      canonicalJson(matches[0]) !== canonicalJson(guard.definition) ||
      !listed ||
      (await this.#providerIdentity(listed)) !== connector.providerIdentity
    )
      throw new McpCallError(
        "The connector or tool definition changed after authorization. Nothing was executed; inspect and approve it again.",
      );
    guard.beforeDispatch();
    try {
      const result = await client.callTool(
        { name: tool, arguments: args },
        {
          ...this.#deviceCallOptions,
          ...(guard.signal ? { signal: guard.signal } : {}),
        },
      );
      return flattenResult(result);
    } catch (error) {
      // A JSON-RPC error (unknown tool, bad arguments) is something the model can read and react to.
      if (error instanceof ProtocolError)
        return { isError: true, text: error.message, structured: null, truncated: false };
      if (this.#isTimeout(error, guard.signal))
        throw this.#callFailure(
          connector.name,
          new HttpError(
            504,
            MCP_ERROR_CODES.timeout,
            "The device MCP tool call timed out after waiting; it may still be running on the device.",
          ),
        );
      throw this.#unreachableFailure(connector.name, error);
    }
  }
}
