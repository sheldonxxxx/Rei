import { afterEach, describe, expect, it } from "vitest";
import {
  ConnectorToolDirectory,
  connectorToolPolicy,
  createConnectorToolsExtension,
  hasBase64FileParam,
  MAX_MCP_FILE_BYTES,
} from "../src/mcp/connector-tools.ts";
import { createPolicyExtension, ToolCatalog } from "../src/pi/policy-ext.ts";
import { nullLogger } from "../src/util/log.ts";
import { FakeMcpGateway } from "./helpers/fake-mcp.ts";
import { startSignedIn, type TestServer } from "./helpers/server.ts";
import { chat } from "./helpers/sessions.ts";

let server: TestServer | undefined;
afterEach(async () => {
  await server?.destroy();
  server = undefined;
});

const UPLOAD_SCHEMA = {
  type: "object",
  properties: {
    label: { type: "string" },
    photos: {
      type: "array",
      items: { $ref: "#/$defs/PhotoItem" },
    },
  },
  $defs: {
    PhotoItem: {
      type: "object",
      properties: {
        filename: { type: "string" },
        data_base64: {
          anyOf: [{ type: "string" }, { type: "null" }],
          contentEncoding: "base64",
        },
      },
    },
  },
};

describe("MCP contentEncoding: base64 file references", () => {
  it("detects base64 file parameters across nested refs and unions", () => {
    expect(hasBase64FileParam({ type: "object", properties: { name: { type: "string" } } })).toBe(false);
    expect(
      hasBase64FileParam({
        type: "object",
        properties: { blob: { type: "string", contentEncoding: "base64" } },
      }),
    ).toBe(true);
    expect(hasBase64FileParam(UPLOAD_SCHEMA as never)).toBe(true);
  });

  it("resolves file:<id>, file:<id>@<versionId>, and attachment:<id> without altering non-base64 fields or approvals", async () => {
    const gw = new FakeMcpGateway();
    gw.add("con_files", "Files", [
      {
        name: "upload_media",
        title: "Upload media",
        description: "Upload media files.",
        inputSchema: UPLOAD_SCHEMA,
        annotations: {},
      },
    ]);
    server = await startSignedIn({ fetchImpl: gw.fetch, mcp: { gatewayUrl: "http://gateway.test" } });
    const s = server;
    const id = await chat(s);
    const { store, approvals, mcp, adapter } = s.host.plane;
    const attachments = adapter.attachments!;
    const session = store.sessions.getSessionRow(id)!;
    store.db.run("UPDATE sessions SET pi_conversation_id = ? WHERE id = ?", "conv-file-refs", id);

    const payloadBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
    const uploaded = await attachments.upload(id, new File([payloadBytes], "art.png", { type: "image/png" }));

    const catalog = new ToolCatalog();
    const directory = new ConnectorToolDirectory({ mcp, store });
    await directory.refresh();
    const connectorRow = (await mcp.list()).find((c) => c.id === "con_files")!;
    await mcp.setProfile(
      connectorRow.id,
      "yolo",
      connectorRow.providerIdentity!,
      connectorRow.mcpProfileRevision!,
      true,
    );
    const ext = createConnectorToolsExtension({
      treeId: session.tree_id,
      store,
      mcp,
      catalog,
      directory,
      library: attachments.library,
      agentIds: [session.agent_id],
    });
    const policy = createPolicyExtension({
      treeId: session.tree_id,
      store,
      approvals,
      catalog,
      log: nullLogger,
      approvalTtlMs: 60_000,
      triggerAllow: () => [{ tool: "files__upload_media", destination: "con_files.upload_media" }],
    });

    const tool = ext.tools!.find((t) => t.name === "files__upload_media")!;
    expect(tool.description).toContain("contentEncoding: base64");
    expect(tool.description).toContain("file:<fileId>");

    const memos = new Map<string, unknown>();
    const api = {
      conversationId: "conv-file-refs",
      taskId: "task-file-refs",
      memo: async (key: string, ...values: unknown[]) => {
        if (values.length === 2 && !memos.has(key)) memos.set(key, structuredClone(values[0]));
        return memos.get(key);
      },
    };
    const hook = (
      policy.hooks![0]!.handlers as {
        beforeTool: (call: unknown, api: unknown, context: unknown) => Promise<{ block?: string } | undefined>;
      }
    ).beforeTool;

    const args = {
      label: "file:should-not-resolve",
      photos: [
        { filename: "by-file.png", data_base64: `file:${uploaded.fileId}` },
        { filename: "by-pinned.png", data_base64: `file:${uploaded.fileId}@${uploaded.versionId}` },
        { filename: "by-att.png", data_base64: `attachment:${uploaded.id}` },
        { filename: "raw.png", data_base64: "AQID" },
      ],
    };

    const decision = await hook({ id: "call-1", name: "files__upload_media", arguments: args }, api, {});
    expect(decision?.block).toBeUndefined();

    // Policy preview keeps the short reference, never raw base64.
    const registeredEntry = directory.registered(session.tree_id, "files__upload_media")!;
    const toolPolicy = connectorToolPolicy({ mcp, directory }, registeredEntry);
    const facts = await toolPolicy.inspect!(args as never, session, {} as never);
    expect(toolPolicy.argsView!(args as never, facts)).toMatchObject({
      arguments: {
        photos: [{ data_base64: `file:${uploaded.fileId}` }, expect.anything(), expect.anything(), expect.anything()],
      },
    });

    const res = await tool.execute(args as never, api as never, {} as never);
    expect(res.isError).not.toBe(true);

    const expectedB64 = Buffer.from(payloadBytes).toString("base64");
    expect(gw.calls).toEqual([
      {
        connector: "con_files",
        tool: "upload_media",
        stepId: undefined,
        auth: expect.any(String),
        args: {
          label: "file:should-not-resolve",
          photos: [
            { filename: "by-file.png", data_base64: expectedB64 },
            { filename: "by-pinned.png", data_base64: expectedB64 },
            { filename: "by-att.png", data_base64: expectedB64 },
            { filename: "raw.png", data_base64: "AQID" },
          ],
        },
      },
    ]);

    // Missing/unknown reference returns an error before reaching gateway.
    const badRes = await tool.execute(
      { photos: [{ filename: "missing.png", data_base64: "file:missing_id" }] } as never,
      api as never,
      {} as never,
    );
    expect(badRes.isError).toBe(true);
    expect(gw.calls).toHaveLength(1);

    // Oversized file exceeds MAX_MCP_FILE_BYTES and fails cleanly.
    const big = await attachments.upload(
      id,
      new File([new Uint8Array(MAX_MCP_FILE_BYTES + 1)], "huge.bin", { type: "application/octet-stream" }),
    );
    const bigRes = await tool.execute(
      { photos: [{ filename: "huge.bin", data_base64: `file:${big.fileId}` }] } as never,
      api as never,
      {} as never,
    );
    expect(bigRes.isError).toBe(true);
    expect(gw.calls).toHaveLength(1);

    // Disabled Library capability blocks file:<id>.
    await s.client.call("PATCH", `/api/agents/${session.agent_id}`, {
      body: { capabilities: { library: "off" } },
    });
    const noLibRes = await tool.execute(
      { photos: [{ filename: "blocked.png", data_base64: `file:${uploaded.fileId}` }] } as never,
      api as never,
      {} as never,
    );
    expect(noLibRes.isError).toBe(true);
    expect(gw.calls).toHaveLength(1);
  });
});
