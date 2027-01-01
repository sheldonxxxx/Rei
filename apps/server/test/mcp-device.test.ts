// Connectors a linked device lends (ADR 0033, ticket 06): a local MCP server on the device, reached over the link's
// `mcp:<key>` byte stream. The fake device here is in memory and runs a real MCP server behind the stream.
import { type JSONRPCMessage, parseJSONRPCMessage, Server, type Transport } from "@modelcontextprotocol/server";
import { type DeviceOffers, decodeStreamFrame, encodeStreamFrame } from "@rei/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DeviceLinks, LinkConnection } from "../src/devices/links.ts";
import { DEVICE_OFFLINE, deviceConnectorId } from "../src/mcp/service.ts";
import { approve, tool as directive, pending, waitPending } from "./helpers/approvals.ts";
import { until } from "./helpers/client.ts";
import { startSignedIn, type TestServer } from "./helpers/server.ts";
import { chat, say } from "./helpers/sessions.ts";
import { callTool } from "./helpers/web.ts";

let server: TestServer | undefined;
afterEach(async () => {
  await server?.destroy();
  server = undefined;
});

const DEVICE = { id: "dev_mac1", label: "Mac" };
const ID = deviceConnectorId(DEVICE.id, "files");
const offers = (fingerprint = "a".repeat(64), name = "Files"): DeviceOffers => ({
  browser: null,
  workspace: null,
  mcp: [{ key: "files", name, fingerprint }],
});

/** The device's end of an `mcp:<key>` stream, as the server's transport. */
class StreamTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  readonly #write: (bytes: Uint8Array) => void;
  #buffer = "";
  constructor(write: (bytes: Uint8Array) => void) {
    this.#write = write;
  }
  async start(): Promise<void> {}
  async send(message: JSONRPCMessage): Promise<void> {
    this.#write(new TextEncoder().encode(`${JSON.stringify(message)}\n`));
  }
  async close(): Promise<void> {
    this.onclose?.();
  }
  data(bytes: Uint8Array): void {
    this.#buffer += new TextDecoder().decode(bytes);
    for (let end = this.#buffer.indexOf("\n"); end >= 0; end = this.#buffer.indexOf("\n")) {
      const line = this.#buffer.slice(0, end);
      this.#buffer = this.#buffer.slice(end + 1);
      this.onmessage?.(parseJSONRPCMessage(JSON.parse(line)));
    }
  }
}

/** A Mac on an in-memory link that lends one MCP server, "files", with `read_file` and `delete_file`. */
class FakeDevice {
  readonly opened: string[] = [];
  readonly calls: string[] = [];
  /** The tool definitions the server lists (changing them is a changed definition). */
  description = "Read a file in the shared folder.";
  /** Called once when a tools/call arrives; `callGate` then holds the result until released. */
  callStarted: (() => void) | undefined;
  callGate: Promise<void> | undefined;
  /** Stream progress notifications before answering a tools/call. */
  progress: { everyMs: number; untilMs: number } | undefined;
  readonly #links: DeviceLinks;
  #conn: LinkConnection | undefined;
  readonly #streams = new Map<string, StreamTransport>();

  constructor(links: DeviceLinks) {
    this.#links = links;
  }

  link(o: DeviceOffers = offers()): void {
    this.#conn = this.#links.attach(DEVICE, {
      sendText: (text) => void this.#frame(JSON.parse(text)),
      sendBinary: (bytes) => this.#binary(bytes),
      close: () => undefined,
    });
    this.#conn.text(JSON.stringify({ type: "hello", protocol: 1, client: { kind: "macos", version: "1" }, offers: o }));
  }

  offer(o: DeviceOffers): void {
    this.#conn!.text(JSON.stringify({ type: "offers", offers: o }));
  }

  drop(): void {
    this.#conn?.closed();
    this.#conn = undefined;
    this.#streams.clear();
  }

  async #frame(frame: { type: string; id?: string; channel?: string; method?: string; params?: { stream?: string } }) {
    if (frame.type !== "call") return;
    if (frame.channel !== "mcp:files" || frame.method !== "open") {
      this.#reply({ type: "error", id: frame.id, code: "unavailable", message: "Not lent." });
      return;
    }
    const stream = frame.params!.stream!;
    this.opened.push(stream);
    const transport = new StreamTransport((bytes) => this.#conn?.binary(encodeStreamFrame(stream, bytes)));
    this.#streams.set(stream, transport);
    await this.#server().connect(transport);
    this.#reply({ type: "result", id: frame.id, result: {} });
  }

  #binary(bytes: Uint8Array): void {
    const frame = decodeStreamFrame(bytes);
    const transport = frame && this.#streams.get(frame.stream);
    if (!frame || !transport) return;
    if (frame.data.length === 0) {
      this.#streams.delete(frame.stream);
      void transport.close();
    } else transport.data(frame.data);
  }

  #reply(frame: unknown): void {
    this.#conn?.text(JSON.stringify(frame));
  }

  #server(): Server {
    const server = new Server({ name: "files", version: "1" }, { capabilities: { tools: {} } });
    server.setRequestHandler("tools/list", async () => ({
      tools: [
        {
          name: "read_file",
          description: this.description,
          inputSchema: { type: "object", properties: { path: { type: "string" } } },
          annotations: { readOnlyHint: true },
        },
        {
          name: "delete_file",
          description: "Delete a file.",
          inputSchema: { type: "object", properties: { path: { type: "string" } } },
          annotations: { destructiveHint: true },
        },
      ],
    }));
    server.setRequestHandler("tools/call", async (request, ctx) => {
      const path = String((request.params.arguments as { path?: unknown } | undefined)?.path ?? "");
      this.calls.push(`${request.params.name} ${path}`);
      this.callStarted?.();
      this.callStarted = undefined;
      if (this.callGate) await this.callGate;
      if (this.progress) {
        const { everyMs, untilMs } = this.progress;
        const progressToken = ctx.mcpReq._meta?.progressToken;
        for (let elapsed = 0; elapsed < untilMs; elapsed += everyMs) {
          await new Promise((resolve) => setTimeout(resolve, everyMs));
          if (progressToken !== undefined)
            await ctx.mcpReq.notify({
              method: "notifications/progress",
              params: { progressToken, progress: elapsed / everyMs + 1, total: 100 },
            });
        }
      }
      if (request.params.name === "read_file") return { content: [{ type: "text", text: `contents of ${path}` }] };
      return { content: [{ type: "text", text: "deleted" }] };
    });
    return server;
  }
}

async function setup(options: { deviceCallTimeoutMs?: number; deviceMaxTotalTimeoutMs?: number } = {}) {
  const s = await startSignedIn(
    options.deviceCallTimeoutMs !== undefined || options.deviceMaxTotalTimeoutMs !== undefined ? { mcp: options } : {},
  );
  server = s;
  const device = new FakeDevice(s.host.plane.deviceLinks);
  device.link();
  await until(async () => (await s.host.plane.mcp.list()).some((c) => c.id === ID), 5_000, "the device connector");
  return { s, device };
}

const READ = "files_on_mac__read_file";

/** The device connector and its listed tool, resolved before controlled-timer sections. */
async function deviceTarget(s: TestServer) {
  const mcp = s.host.plane.mcp;
  const connector = (await mcp.list()).find((c) => c.id === ID)!;
  const listed = (await mcp.tools(ID, false)).tools.find((candidate) => candidate.name === "read_file")!;
  const { name, title, description, inputSchema, outputSchema, annotations } = listed;
  const tool = {
    name,
    title,
    description,
    inputSchema,
    ...(outputSchema !== undefined ? { outputSchema } : {}),
    annotations,
  };
  return { mcp, connector, tool };
}

/** Calls a device tool through the MCP service without going through a model run. */
function callDevice(
  target: Awaited<ReturnType<typeof deviceTarget>>,
  args: Record<string, unknown>,
  signal?: AbortSignal,
) {
  return target.mcp.call(target.connector, "read_file", args, undefined, {
    definition: target.tool,
    beforeDispatch: () => undefined,
    ...(signal ? { signal } : {}),
  });
}

describe("a connector a device lends", () => {
  it("lists it with its device, lists its tools, and calls one over the link", async () => {
    const { s, device } = await setup();
    const res = await s.client.get("/api/connectors");
    expect(res.status).toBe(200);
    expect(res.body.connectors).toEqual([
      expect.objectContaining({
        id: ID,
        name: "Files on Mac",
        url: `rei-device://${DEVICE.id}/files`,
        auth: "none",
        status: "connected",
        error: null,
        source: "device",
        device: DEVICE,
        mcpProfile: "always_ask",
        holdsPrivate: true,
      }),
    ]);
    const tools = await s.client.get(`/api/connectors/${ID}/tools`);
    expect(tools.body.tools.map((t: { name: string; effectiveClass: string }) => [t.name, t.effectiveClass])).toEqual([
      ["read_file", "read_external"],
      ["delete_file", "irreversible"],
    ]);

    const id = await chat(s);
    await s.host.plane.mcp.setProfile(
      ID,
      "read_only",
      res.body.connectors[0].providerIdentity,
      res.body.connectors[0].mcpProfileRevision,
    );
    const read = await callTool(s, id, READ, { path: "notes.txt" });
    expect(read.last).toEqual({ text: expect.stringContaining("contents of notes.txt"), isError: false });
    expect(device.calls).toEqual(["read_file notes.txt"]);
    // One client while the device stays linked: a second call opens no new stream.
    await callTool(s, id, READ, { path: "b.txt" });
    expect(device.opened).toHaveLength(1);
  });

  it("uses gateway-parity timeouts: a silent device call times out at 5 minutes with mcp_timeout", async () => {
    const { s, device } = await setup();
    await s.client.get("/api/connectors");
    const target = await deviceTarget(s);
    let started!: () => void;
    const callStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    device.callStarted = started;
    device.callGate = gate;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const pending = callDevice(target, { path: "slow.txt" });
      await callStarted;
      await vi.advanceTimersByTimeAsync(299_000);
      // Still waiting just before the gateway's five-minute idle limit.
      let settled = false;
      void pending.then(
        () => (settled = true),
        () => (settled = true),
      );
      await Promise.resolve();
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);
      const failure = await pending.catch((error: unknown) => error);
      expect(failure).toMatchObject({ code: "mcp_timeout" });
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toMatch(/timed out after waiting/i);
      expect((failure as Error).message).toMatch(/may still be running/i);
      expect((failure as Error).message).not.toMatch(/could not be reached/i);
    } finally {
      release();
      vi.useRealTimers();
    }
  });

  it("resets the device idle timeout on progress notifications up to the total ceiling", async () => {
    for (const forever of [false, true]) {
      const { s, device } = await setup({ deviceCallTimeoutMs: 80, deviceMaxTotalTimeoutMs: 250 });
      await s.client.get("/api/connectors");
      const target = await deviceTarget(s);
      let started!: () => void;
      const callStarted = new Promise<void>((resolve) => {
        started = resolve;
      });
      device.callStarted = started;
      device.progress = forever ? { everyMs: 30, untilMs: Number.POSITIVE_INFINITY } : { everyMs: 30, untilMs: 150 };
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      try {
        const pending = callDevice(target, { path: "progress.txt" });
        if (forever) {
          const outcome = pending.catch((error: unknown) => error);
          await callStarted;
          await vi.advanceTimersByTimeAsync(300);
          expect(await outcome).toMatchObject({ code: "mcp_timeout" });
        } else {
          await callStarted;
          for (let elapsed = 0; elapsed < 180; elapsed += 30) await vi.advanceTimersByTimeAsync(30);
          const result = await pending;
          if ("confirmation" in result) throw new Error("Unexpected confirmation result.");
          expect(result).toMatchObject({ isError: false, text: expect.stringContaining("contents of progress.txt") });
        }
      } finally {
        vi.useRealTimers();
        await s.stop();
        if (server === s) server = undefined;
      }
    }
  });

  it("asks under Always Ask, and Allow for this chat covers later calls", async () => {
    const { s, device } = await setup();
    const id = await chat(s);
    await say(s, id, directive(READ, { path: "a.txt" }));
    const [card] = await waitPending(s, id);
    expect(card).toMatchObject({
      tool: READ,
      lengths: ["once", "session"],
      preview: {
        kind: "mcp-provider",
        connectorId: ID,
        connectorName: "Files on Mac",
        url: `rei-device://${DEVICE.id}/files`,
      },
    });
    expect(device.calls).toEqual([]);
    await approve(s, id, { length: "session" });
    expect(device.calls).toEqual(["read_file a.txt"]);
    await callTool(s, id, READ, { path: "b.txt" });
    expect(device.calls).toEqual(["read_file a.txt", "read_file b.txt"]);
    expect(await pending(s)).toEqual([]);
  });

  it("asks again when the device's definition changes", async () => {
    const { s, device } = await setup();
    const id = await chat(s);
    await say(s, id, directive(READ, { path: "a.txt" }));
    await waitPending(s, id);
    await approve(s, id, { length: "session" });
    const before = (await s.host.plane.mcp.list())[0]!;
    // The owner changes the server's command on the Mac: a new fingerprint is a new provider.
    device.offer(offers("b".repeat(64)));
    await until(
      async () => (await s.host.plane.mcp.list())[0]!.providerIdentity !== before.providerIdentity,
      5_000,
      "the new identity",
    );
    expect((await s.host.plane.mcp.list())[0]!.mcpProfile).toBe("always_ask");
    await say(s, id, directive(READ, { path: "c.txt" }));
    await waitPending(s, id);
    expect(device.calls).toEqual(["read_file a.txt"]);
    // A new stream for the new definition.
    await approve(s, id, { length: "once" });
    expect(device.calls).toEqual(["read_file a.txt", "read_file c.txt"]);
    expect(device.opened).toHaveLength(2);
  });

  it("is unavailable while the device is offline, and works again when it links", async () => {
    const { s, device } = await setup();
    const id = await chat(s);
    const c = (await s.host.plane.mcp.list())[0]!;
    await s.host.plane.mcp.setProfile(ID, "read_only", c.providerIdentity!, c.mcpProfileRevision!);
    await callTool(s, id, READ, { path: "a.txt" });
    const directory = s.host.plane.connectorTools;
    await until(async () => directory.info(READ), 5_000, "the tool registered");

    device.drop();
    await until(async () => (await s.host.plane.mcp.list())[0]!.status === "error", 5_000, "the connector unavailable");
    expect((await s.host.plane.mcp.list())[0]).toMatchObject({ status: "error", error: DEVICE_OFFLINE });
    // Nothing here syncs: the link's change reaches the open tree. The tool stays registered and says why it fails.
    await until(async () => directory.needsRetry() === false || undefined, 5_000, "the directory settled");
    expect(directory.info(READ)).toBeDefined();
    const offline = await callTool(s, id, READ, { path: "b.txt" });
    expect(offline.last!.isError).toBe(true);
    expect(offline.last!.text).toContain("the device is offline");

    device.link();
    await until(async () => (await s.host.plane.mcp.list())[0]!.status === "connected", 5_000, "the connector back");
    // Same identity, same profile: no new approval, and the tool works again without a new search.
    const back = await callTool(s, id, READ, { path: "c.txt" });
    expect(back.last).toEqual({ text: expect.stringContaining("contents of c.txt"), isError: false });
    expect(device.calls).toEqual(["read_file a.txt", "read_file c.txt"]);
  });

  it("refuses edits to the definition: it is changed on the device", async () => {
    const { s } = await setup();
    const rename = await s.client.call("PATCH", `/api/connectors/${ID}`, { body: { name: "Other" } });
    expect(rename.status).toBe(409);
    expect(rename.body.error.message).toBe("Change this connector on its device.");
    expect((await s.client.call("DELETE", `/api/connectors/${ID}`)).status).toBe(409);
    // Policy is Rei's: whether it holds private data can change here.
    const policy = await s.client.call("PATCH", `/api/connectors/${ID}`, { body: { holdsPrivate: false } });
    expect(policy.status).toBe(200);
    expect(policy.body.connector).toMatchObject({ id: ID, holdsPrivate: false, source: "device" });
  });

  it("forgets a server the device no longer lends", async () => {
    const { s, device } = await setup();
    device.offer({ browser: null, workspace: null, mcp: [] });
    await until(async () => (await s.host.plane.mcp.list()).length === 0, 5_000, "the connector gone");
    // The open trees drop its tools without a sync from here.
    await until(async () => s.host.plane.connectorTools.info(READ) === undefined || undefined, 5_000, "the tool gone");
  });

  it("drops a revoked device's connectors with what was kept of them", async () => {
    const { s } = await setup();
    expect(
      (await s.client.call("PATCH", `/api/connectors/${ID}`, { body: { holdsPrivate: false } })).body.connector,
    ).toMatchObject({ holdsPrivate: false });
    // The sign-in of the Mac that lends it.
    const own = s.host.plane.store.db.get<Record<string, string | number | null>>("SELECT * FROM auth_sessions")!;
    const mac = { ...own, id: DEVICE.id, token_hash: "mac", label: DEVICE.label, client_kind: "macos" };
    s.host.plane.store.db.run(
      `INSERT INTO auth_sessions (${Object.keys(mac).join(", ")}) VALUES (${Object.keys(mac)
        .map(() => "?")
        .join(", ")})`,
      ...Object.values(mac),
    );
    expect((await s.client.call("DELETE", `/api/devices/${DEVICE.id}`)).status).toBe(200);
    expect((await s.client.get("/api/connectors")).body.connectors).toEqual([]);
    expect(
      s.host.plane.store.db.get("SELECT 1 AS n FROM connector_settings WHERE connector_id = ?", ID),
    ).toBeUndefined();
    await until(async () => s.host.plane.connectorTools.info(READ) === undefined || undefined, 5_000, "the tool gone");
  });
});
