import { afterEach, describe, expect, it, vi } from "vitest";
import { type McpRig, startMcpRig } from "./mcp-rig.ts";
import { MCP_URL } from "./mcp-world.ts";

let rig: McpRig | undefined;
afterEach(() => {
  vi.useRealTimers();
  rig?.stop();
  rig = undefined;
});

const create = async (r: McpRig) => {
  const res = await r.request("POST", "/mcp/connectors", { name: "Fake", url: MCP_URL });
  return (await r.json<{ connector: { id: string } }>(res)).connector.id;
};

const call = async (
  r: McpRig,
  id: string,
  body: Record<string, unknown>,
): Promise<{
  response: Response;
  error?: { code: string; message: string };
  body?: Record<string, unknown>;
}> => {
  const { connectors } = await r.json<{
    connectors: {
      id: string;
      name: string;
      url: string;
      auth: string;
      status: string;
      createdAt: number;
      tokenHeader?: string;
    }[];
  }>(await r.request("GET", "/mcp/connectors"));
  const connector = connectors.find((c) => c.id === id)!;
  const { tools } = await r.json<{ tools: { name: string }[] }>(await r.request("GET", `/mcp/connectors/${id}/tools`));
  const { name, url, auth, tokenHeader, status, createdAt } = connector;
  const response = await r.request("POST", `/mcp/connectors/${id}/call`, {
    ...body,
    expected: {
      connector: { id, name, url, auth, tokenHeader, status, createdAt },
      tool: tools.find((t) => t.name === body.tool),
    },
  });
  const parsed = (await response.json()) as Record<string, unknown> & {
    error?: { code: string; message: string };
  };
  return { response, ...(parsed.error ? { error: parsed.error } : { body: parsed }) };
};

/** Yields real I/O turns while fake timers control only the MCP/SDK clocks. */
const flushIo = async () => {
  for (let i = 0; i < 4; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};

/**
 * Waits until the MCP client has armed its (fake) timeout timer. The request first makes a real loopback round trip to
 * the fake upstream, which can take far more I/O turns on a busy machine, so the bound is real time (`performance` is
 * not faked), a deadlock guard well inside the 30-second test limit, not a turn count.
 */
const waitForCallTimer = async () => {
  const deadline = performance.now() + 5_000;
  while (vi.getTimerCount() === 0 && performance.now() < deadline) await flushIo();
  expect(vi.getTimerCount()).toBeGreaterThan(0);
};

/** Calls the fake world for everything except tools/call, which this test shapes. */
const wrapped =
  (
    mode: "silent" | "progress" | "progress-forever" | "reject-400" | "limit-429" | "fail-500",
    progress: { everyMs?: number; untilMs?: number } = {},
  ) =>
  (real: typeof fetch): typeof fetch =>
  async (input, init) => {
    const req = new Request(input, init);
    const text = req.method === "POST" ? await req.clone().text() : "";
    type Rpc = {
      id?: unknown;
      method?: string;
      params?: { _meta?: { progressToken?: unknown } };
    };
    let body: Rpc | undefined;
    try {
      body = text ? (JSON.parse(text) as Rpc) : undefined;
    } catch {
      body = undefined;
    }
    if (body?.method === "tools/call") {
      const id = body.id;
      if (mode === "silent") {
        return await new Promise<Response>((_resolve, reject) => {
          req.signal.addEventListener("abort", () => reject(req.signal.reason ?? new Error("aborted")), {
            once: true,
          });
        });
      }
      if (mode === "reject-400")
        return new Response('Invalid JSON payload received. Unknown name "activity": Cannot find field.', {
          status: 400,
          headers: { "content-type": "text/plain" },
        });
      if (mode === "limit-429") return new Response("slow down", { status: 429 });
      if (mode === "fail-500") return new Response("upstream exploded", { status: 500 });
      const progressToken = body.params?._meta?.progressToken;
      const everyMs = progress.everyMs ?? 25;
      const untilMs = progress.untilMs ?? (mode === "progress" ? 150 : 1_000);
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          let n = 0;
          const send = (value: unknown) =>
            controller.enqueue(encoder.encode(`event: message\ndata: ${JSON.stringify(value)}\n\n`));
          const interval = setInterval(() => {
            if (progressToken === undefined) return;
            send({
              jsonrpc: "2.0",
              method: "notifications/progress",
              params: { progressToken, progress: ++n, total: 100 },
            });
          }, everyMs);
          const timer = setTimeout(() => {
            clearInterval(interval);
            send({
              jsonrpc: "2.0",
              id,
              result: { content: [{ type: "text", text: "done" }], isError: false },
            });
            controller.close();
          }, untilMs);
          req.signal.addEventListener(
            "abort",
            () => {
              clearInterval(interval);
              clearTimeout(timer);
              controller.error(req.signal.reason ?? new Error("aborted"));
            },
            { once: true },
          );
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    return real(req);
  };

describe("MCP call timeouts and error classification", () => {
  it("times out a silent tool call at the idle timeout with 504 mcp_timeout", async () => {
    rig = startMcpRig({
      world: { require: null },
      callTimeoutMs: 60,
      maxTotalTimeoutMs: 300,
      wrapFetch: wrapped("silent"),
    });
    const id = await create(rig);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const pending = call(rig, id, { tool: "echo", arguments: { text: "silent" } });
    await waitForCallTimer();
    await vi.advanceTimersByTimeAsync(60);
    await flushIo();
    const result = await pending;
    expect(result.response.status).toBe(504);
    expect(result.error?.code).toBe("mcp_timeout");
    expect(result.error?.message).toMatch(/may still be running/i);
  });

  it("keeps a progress-sending tool call alive past the idle timeout, directly and with confirmations", async () => {
    for (const formConfirmations of [false, true]) {
      rig = startMcpRig({
        world: { require: null },
        callTimeoutMs: 80,
        maxTotalTimeoutMs: 600,
        wrapFetch: wrapped("progress", { everyMs: 25, untilMs: 190 }),
      });
      const id = await create(rig);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
      const pending = call(rig, id, {
        tool: "echo",
        arguments: { text: "keepalive" },
        ...(formConfirmations ? { formConfirmations: true } : {}),
      });
      await waitForCallTimer();
      for (let elapsed = 0; elapsed < 190; elapsed += 25) {
        await vi.advanceTimersByTimeAsync(25);
        await flushIo();
      }
      const result = await pending;
      expect(result.response.status, JSON.stringify(result.error)).toBe(200);
      expect(result.body).toMatchObject({ isError: false, text: "done" });
      vi.useRealTimers();
      rig.stop();
      rig = undefined;
    }
  });

  it("stops a progress-sending tool call at maxTotalTimeout with 504 mcp_timeout", async () => {
    for (const formConfirmations of [false, true]) {
      rig = startMcpRig({
        world: { require: null },
        callTimeoutMs: 80,
        maxTotalTimeoutMs: 210,
        wrapFetch: wrapped("progress-forever", { everyMs: 20, untilMs: 1_000 }),
      });
      const id = await create(rig);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
      const pending = call(rig, id, {
        tool: "echo",
        arguments: { text: "forever" },
        ...(formConfirmations ? { formConfirmations: true } : {}),
      });
      await waitForCallTimer();
      for (let elapsed = 0; elapsed < 240; elapsed += 20) {
        await vi.advanceTimersByTimeAsync(20);
        await flushIo();
      }
      const result = await pending;
      expect(result.response.status).toBe(504);
      expect(result.error?.code).toBe("mcp_timeout");
      vi.useRealTimers();
      rig.stop();
      rig = undefined;
    }
  });

  it("does not claim a remote tool may still be running when listing tools times out", async () => {
    let hangLists = false;
    rig = startMcpRig({
      world: { require: null },
      wrapFetch: (real) => async (input, init) => {
        const req = new Request(input, init);
        const text = req.method === "POST" ? await req.clone().text() : "";
        let method: string | undefined;
        try {
          method = (JSON.parse(text) as { method?: string }).method;
        } catch {
          method = undefined;
        }
        if (hangLists && method === "tools/list")
          return await new Promise<Response>((_resolve, reject) => {
            req.signal.addEventListener("abort", () => reject(req.signal.reason ?? new Error("aborted")), {
              once: true,
            });
          });
        return real(req);
      },
    });
    const id = await create(rig);
    hangLists = true;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const pending = rig.request("GET", `/mcp/connectors/${id}/tools?refresh=1`);
    await waitForCallTimer();
    await vi.advanceTimersByTimeAsync(20_000);
    await flushIo();
    const response = await pending;
    const body = (await response.json()) as { error: { code: string; message: string } };
    expect(response.status).toBe(504);
    expect(body.error.code).toBe("mcp_request_timeout");
    expect(body.error.message).not.toMatch(/may still be running/i);
  });

  it("classifies an Undici headers timeout as mcp_timeout, not an unreachable server", async () => {
    rig = startMcpRig({
      world: { require: null },
      callTimeoutMs: 100,
      maxTotalTimeoutMs: 300,
      wrapFetch: (real) => async (input, init) => {
        const req = new Request(input, init);
        const text = req.method === "POST" ? await req.clone().text() : "";
        let method: string | undefined;
        try {
          method = (JSON.parse(text) as { method?: string }).method;
        } catch {
          method = undefined;
        }
        if (method === "tools/call")
          throw Object.assign(new Error("Headers Timeout Error"), {
            name: "HeadersTimeoutError",
            code: "UND_ERR_HEADERS_TIMEOUT",
          });
        return real(req);
      },
    });
    const id = await create(rig);
    const result = await call(rig, id, { tool: "echo", arguments: {} });
    expect(result.response.status).toBe(504);
    expect(result.error?.code).toBe("mcp_timeout");
    expect(result.error?.message).toMatch(/may still be running/i);
  });

  it("classifies an upstream 4xx rejection as mcp_tool_error, and keeps 429 and 500 as mcp_error", async () => {
    rig = startMcpRig({
      world: { require: null },
      callTimeoutMs: 100,
      maxTotalTimeoutMs: 300,
      wrapFetch: wrapped("reject-400"),
    });
    const id = await create(rig);
    const rejected = await call(rig, id, { tool: "echo", arguments: {} });
    expect(rejected.response.status).toBe(502);
    expect(rejected.error?.code).toBe("mcp_tool_error");
    expect(rejected.error?.message).toContain("Invalid JSON payload");
    rig.stop();

    for (const mode of ["limit-429", "fail-500"] as const) {
      rig = startMcpRig({
        world: { require: null },
        callTimeoutMs: 100,
        maxTotalTimeoutMs: 300,
        wrapFetch: wrapped(mode),
      });
      const failedId = await create(rig);
      const failed = await call(rig, failedId, { tool: "echo", arguments: {} });
      expect(failed.response.status, mode).toBe(502);
      expect(failed.error?.code, mode).toBe("mcp_error");
      rig.stop();
      rig = undefined;
    }
  });

  it("aborts an in-flight tools/call when the client closes the request and records 499", async () => {
    let sawCall = false;
    let upstreamAborted = false;
    let notifySawCall: (() => void) | undefined;
    const callStarted = new Promise<void>((resolve) => {
      notifySawCall = resolve;
    });
    rig = startMcpRig({
      world: { require: null },
      callTimeoutMs: 5_000,
      maxTotalTimeoutMs: 10_000,
      wrapFetch: (real) => async (input, init) => {
        const req = new Request(input, init);
        const text = req.method === "POST" ? await req.clone().text() : "";
        let method: string | undefined;
        try {
          method = (JSON.parse(text) as { method?: string }).method;
        } catch {
          method = undefined;
        }
        if (method === "tools/call") {
          sawCall = true;
          notifySawCall?.();
          return await new Promise<Response>((_resolve, reject) => {
            req.signal.addEventListener(
              "abort",
              () => {
                upstreamAborted = true;
                reject(req.signal.reason ?? new Error("aborted"));
              },
              { once: true },
            );
          });
        }
        return real(req);
      },
    });
    const id = await create(rig);
    const { connectors } = await rig.json<{
      connectors: {
        id: string;
        name: string;
        url: string;
        auth: string;
        status: string;
        createdAt: number;
        tokenHeader?: string;
      }[];
    }>(await rig.request("GET", "/mcp/connectors"));
    const connector = connectors.find((c) => c.id === id)!;
    const { tools } = await rig.json<{ tools: { name: string }[] }>(
      await rig.request("GET", `/mcp/connectors/${id}/tools`),
    );
    const ac = new AbortController();
    const pending = rig.request(
      "POST",
      `/mcp/connectors/${id}/call`,
      {
        tool: "echo",
        arguments: {},
        expected: {
          connector: {
            id,
            name: connector.name,
            url: connector.url,
            auth: connector.auth,
            tokenHeader: connector.tokenHeader,
            status: connector.status,
            createdAt: connector.createdAt,
          },
          tool: tools.find((t) => t.name === "echo"),
        },
      },
      { signal: ac.signal },
    );
    await callStarted;
    ac.abort(new DOMException("Client aborted", "AbortError"));
    const response = await pending;
    const body = (await response.json()) as { error: { code: string } };
    expect(sawCall).toBe(true);
    expect(upstreamAborted).toBe(true);
    expect(response.status).toBe(499);
    expect(body.error.code).toBe("client_aborted");
  });

  it("aborts during tools/list without dispatching tools/call", async () => {
    let dispatchedCall = false;
    let listCalls = 0;
    let upstreamListAborted = false;
    let notifyList: (() => void) | undefined;
    const listStarted = new Promise<void>((resolve) => {
      notifyList = resolve;
    });
    rig = startMcpRig({
      world: { require: null },
      callTimeoutMs: 5_000,
      maxTotalTimeoutMs: 10_000,
      wrapFetch: (real) => async (input, init) => {
        const req = new Request(input, init);
        const text = req.method === "POST" ? await req.clone().text() : "";
        let method: string | undefined;
        try {
          method = (JSON.parse(text) as { method?: string }).method;
        } catch {
          method = undefined;
        }
        if (method === "tools/call") dispatchedCall = true;
        if (method === "tools/list") {
          listCalls++;
          if (listCalls >= 2) {
            notifyList?.();
            return await new Promise<Response>((_resolve, reject) => {
              req.signal.addEventListener(
                "abort",
                () => {
                  upstreamListAborted = true;
                  reject(req.signal.reason ?? new Error("aborted"));
                },
                { once: true },
              );
            });
          }
        }
        return real(req);
      },
    });
    const id = await create(rig);
    const { connectors } = await rig.json<{
      connectors: {
        id: string;
        name: string;
        url: string;
        auth: string;
        status: string;
        createdAt: number;
        tokenHeader?: string;
      }[];
    }>(await rig.request("GET", "/mcp/connectors"));
    const connector = connectors.find((c) => c.id === id)!;
    const { tools } = await rig.json<{ tools: { name: string }[] }>(
      await rig.request("GET", `/mcp/connectors/${id}/tools`),
    );
    const ac = new AbortController();
    const pending = rig.request(
      "POST",
      `/mcp/connectors/${id}/call`,
      {
        tool: "echo",
        arguments: {},
        formConfirmations: true,
        expected: {
          connector: {
            id,
            name: connector.name,
            url: connector.url,
            auth: connector.auth,
            tokenHeader: connector.tokenHeader,
            status: connector.status,
            createdAt: connector.createdAt,
          },
          tool: tools.find((t) => t.name === "echo"),
        },
      },
      { signal: ac.signal },
    );
    await listStarted;
    ac.abort(new DOMException("Client aborted", "AbortError"));
    const response = await pending;
    const body = (await response.json()) as { error: { code: string } };
    expect(upstreamListAborted).toBe(true);
    expect(dispatchedCall).toBe(false);
    expect(response.status).toBe(499);
    expect(body.error.code).toBe("client_aborted");
  });
});
