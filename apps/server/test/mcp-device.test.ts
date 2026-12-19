// Connectors a linked device lends (ADR 0033, ticket 06): a local MCP server on the device, reached over the link's
// `mcp:<key>` byte stream. The fake device here is in memory and runs a real MCP server behind the stream.
import { type JSONRPCMessage, parseJSONRPCMessage, Server, type Transport } from "@modelcontextprotocol/server";
import type { SessionTraceResponse } from "@rei/protocol";
import { type DeviceOffers, decodeStreamFrame, encodeStreamFrame } from "@rei/protocol";
import { afterEach, describe, expect, it } from "vitest";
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
  /** Delay before answering a tools/call, to exercise call timeouts. */
  callDelayMs = 0;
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
    server.setRequestHandler("tools/call", async (request) => {
      const path = String((request.params.arguments as { path?: unknown } | undefined)?.path ?? "");
      this.calls.push(`${request.params.name} ${path}`);
      if (this.callDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.callDelayMs));
      if (request.params.name === "read_file") return { content: [{ type: "text", text: `contents of ${path}` }] };
      return { content: [{ type: "text", text: "deleted" }] };
    });
    return server;
  }
}

async function setup(options: { callTimeoutMs?: number } = {}) {
  const s = await startSignedIn(
    options.callTimeoutMs !== undefined ? { mcp: { callTimeoutMs: options.callTimeoutMs } } : {},
  );
  server = s;
  const device = new FakeDevice(s.host.plane.deviceLinks);
  device.link();
  await until(async () => (await s.host.plane.mcp.list()).some((c) => c.id === ID), 5_000, "the device connector");
  return { s, device };
}

const READ = "files_on_mac__read_file";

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

  it("classifies a device MCP tool timeout as mcp_timeout without claiming the device is unreachable", async () => {
    const { s, device } = await setup({ callTimeoutMs: 80 });
    device.callDelayMs = 250;
    const res = await s.client.get("/api/connectors");
    const id = await chat(s);
    await s.host.plane.mcp.setProfile(
      ID,
      "read_only",
      res.body.connectors[0].providerIdentity,
      res.body.connectors[0].mcpProfileRevision,
    );
    const slow = await callTool(s, id, READ, { path: "slow.txt" });
    expect(slow.last!.isError).toBe(true);
    expect(slow.last!.text).toMatch(/timed out after waiting/i);
    expect(slow.last!.text).toMatch(/may still be running/i);
    expect(slow.last!.text).not.toMatch(/could not be reached/i);
    const traced = (await s.client.get(`/api/sessions/${id}/trace`)).body as SessionTraceResponse;
    const step = traced.runs
      .flatMap((run) => run.steps)
      .filter((candidate) => candidate.type === "tool.call" && candidate.toolName === READ)
      .at(-1);
    expect(step).toMatchObject({ status: "error", errorCode: "mcp_timeout" });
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
});
