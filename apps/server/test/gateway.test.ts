import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Message, Run } from "@rei/protocol";
import { STEP_ID_HEADER, UPSTREAM_HEADER } from "@rei/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { FolderBlobStore } from "../src/node/blob-store.ts";
import { until } from "./helpers/client.ts";
import { type FakeGateway, startFakeGateway } from "./helpers/fake-gateway.ts";
import { STANDIN, startSignedIn, type TestServer } from "./helpers/server.ts";

let server: (TestServer & { totpSecret: string }) | undefined;
let gateway: FakeGateway | undefined;
afterEach(async () => {
  await server?.destroy();
  await gateway?.close();
  server = undefined;
  gateway = undefined;
});

type Detail = { session: { status: string }; messages: Message[]; runs: Run[] };
const ask = async (s: TestServer, text: string) => {
  const chat = (await s.client.post("/api/sessions", {})).body.session;
  const sent = await s.client.post(`/api/sessions/${chat.id}/messages`, { requestId: crypto.randomUUID(), text });
  const settled = () =>
    until(
      async () => {
        const d = (await s.client.get(`/api/sessions/${chat.id}`)).body as Detail;
        return d.runs.length > 0 && d.runs.every((r) => !["queued", "running"].includes(r.status)) ? d : undefined;
      },
      20_000,
      "run to settle",
    );
  return { chat, sent: sent.body as { runId: string; messageId: string }, settled };
};

const read = async (s: TestServer, id: string) => (await s.client.get(`/api/sessions/${id}`)).body as Detail;
const steps = (s: TestServer) =>
  s.host.plane.store.db.all<Record<string, any>>("SELECT * FROM steps ORDER BY started_at");
const filesUnder = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? filesUnder(p) : [p];
  });

describe("model calls through the gateway", () => {
  it("sends the stand-in, the step id and the upstream URL, and records the payload byte for byte", async () => {
    gateway = await startFakeGateway({
      bearer: STANDIN,
      behavior: () => ({ kind: "text", text: "Pong from the fake gateway." }),
    });
    server = await startSignedIn({ gatewayUrl: gateway.url });
    const { settled, sent } = await ask(server, "ping through the gateway");
    const d = await settled();
    expect(d.runs[0]!.status).toBe("completed");
    expect(d.messages.find((m) => m.role === "assistant")?.text).toBe("Pong from the fake gateway.");

    expect(gateway.seen).toHaveLength(1);
    const seen = gateway.seen[0]!;
    expect(seen.method).toBe("POST");
    expect(seen.path).toBe("/v1/responses");
    expect(seen.headers.authorization).toBe(`Bearer ${STANDIN}`);
    expect(seen.headers[UPSTREAM_HEADER]).toBe("https://api.openai.com/v1/responses");
    const stepId = seen.headers[STEP_ID_HEADER] as string;
    expect(stepId).toMatch(/^stp_/);

    const rows = steps(server).filter((r) => r.type === "llm.call");
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.id).toBe(stepId);
    expect(row.run_id).toBe(sent.runId);
    expect(row.side_effect).toBe(0);
    expect(row.status).toBe("ok");
    expect(row.input_tokens).toBe(11);
    expect(row.output_tokens).toBe(7);
    expect(row.latency_ms).toBeGreaterThanOrEqual(0);
    expect(row.pi_entry_id).toBeTruthy();

    // The captured payload is exactly the bytes the gateway received.
    const blobs = new FolderBlobStore(join(server.dir, "blobs"));
    const bytes = await blobs.get(row.payload_blob);
    expect(bytes).toBeDefined();
    expect(Buffer.from(bytes!).toString("utf8")).toBe(seen.raw);
  });

  it("re-reads the stand-in file for every call", async () => {
    gateway = await startFakeGateway({ bearer: STANDIN });
    server = await startSignedIn({ gatewayUrl: gateway.url });
    const first = await ask(server, "one");
    await first.settled();
    expect(gateway.seen.at(-1)!.bearerOk).toBe(true);
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(server.dir, "standin.txt"), "a-different-standin-value-0123456789\n");
    const second = await ask(server, "two");
    const d = await second.settled();
    expect(gateway.seen.at(-1)!.headers.authorization).toBe("Bearer a-different-standin-value-0123456789");
    expect(d.runs[0]!.status).toBe("failed");
    expect(d.runs[0]!.error?.code).toBe("gateway_auth");
  });

  it("maps a gateway 429 and 5xx to readable errors", async () => {
    gateway = await startFakeGateway({
      bearer: STANDIN,
      behavior: () => ({
        kind: "status",
        status: 429,
        body: JSON.stringify({ error: { code: "usage_limit_reached", message: "Your plan is used up." } }),
      }),
    });
    server = await startSignedIn({ gatewayUrl: gateway.url });
    const r = await (await ask(server, "limit?")).settled();
    expect(r.runs[0]!.status).toBe("failed");
    expect(r.runs[0]!.error?.code).toBe("usage_limit");
    expect(JSON.stringify(r)).not.toContain(STANDIN);
  });

  it("finishes the reply after the gateway was away, and keeps what was written while it waits", async () => {
    // The first call breaks off mid-reply; then nothing answers at the gateway's address for a while.
    let calls = 0;
    const waiting: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const target = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!target.startsWith(`${gateway!.url}/v1/`)) return fetch(input, init);
      calls++;
      if (calls > 1 && calls <= 9) {
        const [chat] = (await server!.client.get("/api/sessions")).body.sessions as { id: string }[];
        const reply = (await read(server!, chat!.id)).messages.find((m) => m.role === "assistant");
        waiting.push(reply?.text ?? "");
        return fetch("http://127.0.0.1:1/", init);
      }
      const response = await fetch(input, init);
      if (calls > 1) return response;
      const reader = response.body!.getReader();
      let sent = 0;
      return new Response(
        new ReadableStream({
          async pull(controller) {
            if (sent++ === 12) return controller.error(new TypeError("terminated"));
            const { value } = await reader.read();
            controller.enqueue(value!);
          },
        }),
        { status: response.status, headers: response.headers },
      );
    };
    gateway = await startFakeGateway({
      bearer: STANDIN,
      behavior: () => ({
        kind: "text",
        text: "The whole answer, from its first word to its last one.",
        chunkDelayMs: 20,
      }),
    });
    server = await startSignedIn({
      gatewayUrl: gateway.url,
      fetchImpl,
      config: { retry: { enabled: true, maxRetries: 2, baseDelayMs: 150, maxAgentDelayMs: 200 } },
    });
    const asked = await ask(server, "tell me everything");
    const done = await asked.settled();
    expect(done.runs[0]!.status).toBe("completed");
    // More attempts than the user's two retries: they are for a provider that fails, not for a gateway that restarts.
    expect(calls).toBe(10);
    const replies = done.messages.filter((m) => m.role === "assistant");
    expect(replies.map((m) => m.text)).toEqual(["The whole answer, from its first word to its last one."]);
    expect(waiting).toHaveLength(8);
    for (const text of waiting) expect(text).toMatch(/^The whole/);
  });

  it("keeps the text of a reply that failed for good", async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const target = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!target.startsWith(`${gateway!.url}/v1/`)) return fetch(input, init);
      return ++calls === 1 ? fetch(input, init) : fetch("http://127.0.0.1:1/", init);
    };
    gateway = await startFakeGateway({
      bearer: STANDIN,
      behavior: () => ({ kind: "stall_mid", text: "Half an answer" }),
    });
    server = await startSignedIn({
      gatewayUrl: gateway.url,
      fetchImpl,
      config: { retry: { enabled: true, maxRetries: 2, baseDelayMs: 5, maxAgentDelayMs: 5 } },
      modelsJson: {
        fast: { model: "gpt-6-luna", idleMs: 300 },
        standard: { model: "gpt-6.1-sol", idleMs: 300 },
        deep: { model: "gpt-6.1-sol", idleMs: 300 },
      },
    });
    const asked = await ask(server, "tell me");
    await until(() => calls > 2, 5_000, "the gateway to be missed");
    await server.client.post(`/api/sessions/${asked.chat.id}/cancel`, {});
    const d = await asked.settled();
    expect(d.messages.find((m) => m.role === "assistant")).toMatchObject({ status: "aborted", text: "Half an answer" });
  });

  it("fails with gateway_unavailable when nothing listens, and recovers when it comes back", async () => {
    gateway = await startFakeGateway({ bearer: STANDIN });
    // Keep the fake gateway bound on its ephemeral port so no other parallel worker can claim it,
    // and route requests to unreachable port 127.0.0.1:1 while simulating a down gateway.
    let reachable = false;
    const fetchImpl: typeof fetch = (input, init) => {
      if (!reachable) {
        const target = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (target.startsWith(gateway!.url)) {
          return fetch(`http://127.0.0.1:1${target.slice(gateway!.url.length)}`, init);
        }
      }
      return fetch(input, init);
    };
    // Without retries, so that it fails at once: with them Rei waits for the gateway for some minutes.
    server = await startSignedIn({
      gatewayUrl: gateway.url,
      fetchImpl,
      config: { retry: { enabled: false, maxRetries: 0, baseDelayMs: 1, maxAgentDelayMs: 1 } },
    });
    const down = await (await ask(server, "anyone there?")).settled();
    expect(down.runs[0]!.status).toBe("failed");
    expect(down.runs[0]!.error?.code).toBe("gateway_unavailable");
    expect(down.messages.find((m) => m.role === "assistant")?.error?.code).toBe("gateway_unavailable");
    const failedStep = steps(server).find((r) => r.type === "llm.call");
    expect(failedStep?.error_code).toBe("gateway_unavailable");

    // Gateway comes back at the same URL.
    reachable = true;
    const up = await (await ask(server, "and now?")).settled();
    expect(up.runs[0]!.status).toBe("completed");
  });
});

describe("deadlines", () => {
  const models = (extra: Record<string, number>) => ({
    fast: { model: "gpt-6-luna", ...extra },
    standard: { model: "gpt-6.1-sol", ...extra },
    deep: { model: "gpt-6.1-sol", ...extra },
  });

  it("fails with deadline_exceeded when the first event never comes", async () => {
    gateway = await startFakeGateway({ bearer: STANDIN, behavior: () => ({ kind: "stall_first" }) });
    server = await startSignedIn({
      gatewayUrl: gateway.url,
      modelsJson: models({ firstEventMs: 700, idleMs: 5_000, totalMs: 20_000 }),
    });
    const started = Date.now();
    const d = await (await ask(server, "hello?")).settled();
    expect(Date.now() - started).toBeLessThan(8_000);
    expect(d.runs[0]!.status).toBe("failed");
    expect(d.runs[0]!.error?.code).toBe("deadline_exceeded");
    expect(d.messages.find((m) => m.role === "assistant")?.error?.code).toBe("deadline_exceeded");
    expect(steps(server).find((r) => r.type === "llm.call")?.error_code).toBe("deadline_exceeded");
  });

  it("fails with deadline_exceeded when the response headers never come", async () => {
    gateway = await startFakeGateway({ bearer: STANDIN, behavior: () => ({ kind: "hang_headers" }) });
    server = await startSignedIn({
      gatewayUrl: gateway.url,
      modelsJson: models({ firstEventMs: 700, idleMs: 5_000, totalMs: 20_000 }),
    });
    const d = await (await ask(server, "hello?")).settled();
    expect(d.runs[0]!.error?.code).toBe("deadline_exceeded");
  });

  it("fails with deadline_exceeded when the stream stalls mid-reply, keeping the partial text", async () => {
    gateway = await startFakeGateway({
      bearer: STANDIN,
      behavior: () => ({ kind: "stall_mid", text: "Half an answer" }),
    });
    server = await startSignedIn({
      gatewayUrl: gateway.url,
      modelsJson: models({ firstEventMs: 5_000, idleMs: 700, totalMs: 20_000 }),
    });
    const d = await (await ask(server, "tell me")).settled();
    expect(d.runs[0]!.status).toBe("failed");
    expect(d.runs[0]!.error?.code).toBe("deadline_exceeded");
    const reply = d.messages.find((m) => m.role === "assistant")!;
    expect(reply.status).toBe("error");
    expect(reply.text).toBe("Half an answer");
  });

  it("applies the per-call cap", async () => {
    gateway = await startFakeGateway({
      bearer: STANDIN,
      behavior: () => ({ kind: "text", text: "x".repeat(400), chunkDelayMs: 150 }),
    });
    server = await startSignedIn({
      gatewayUrl: gateway.url,
      modelsJson: models({ firstEventMs: 5_000, idleMs: 5_000, totalMs: 800 }),
    });
    const d = await (await ask(server, "slow")).settled();
    expect(d.runs[0]!.error?.code).toBe("deadline_exceeded");
  });

  it("retries a slow first event, then reports the deadline", async () => {
    gateway = await startFakeGateway({ bearer: STANDIN, behavior: () => ({ kind: "stall_first" }) });
    server = await startSignedIn({
      gatewayUrl: gateway.url,
      modelsJson: models({ firstEventMs: 400, idleMs: 5_000, totalMs: 20_000 }),
      config: { retry: { enabled: true, maxRetries: 2, baseDelayMs: 50, maxAgentDelayMs: 100 } },
    });
    const d = await (await ask(server, "hello?")).settled();
    expect(d.runs[0]!.status).toBe("failed");
    expect(d.runs[0]!.error?.code).toBe("deadline_exceeded");
    // The slow-start budget is three retries, beyond the two in settings.
    expect(gateway.seen).toHaveLength(4);
  });

  it("does not retry the whole-call cap", async () => {
    gateway = await startFakeGateway({ bearer: STANDIN, behavior: () => ({ kind: "stall_first" }) });
    server = await startSignedIn({
      gatewayUrl: gateway.url,
      modelsJson: models({ firstEventMs: 5_000, idleMs: 5_000, totalMs: 300 }),
      config: { retry: { enabled: true, maxRetries: 2, baseDelayMs: 50, maxAgentDelayMs: 100 } },
    });
    const d = await (await ask(server, "hello?")).settled();
    expect(d.runs[0]!.error?.code).toBe("deadline_exceeded");
    expect(gateway.seen).toHaveLength(1);
  });
});

describe("retries", () => {
  it("gives a provider 504 its own retry budget, past the user's smaller one", async () => {
    gateway = await startFakeGateway({
      bearer: STANDIN,
      behavior: (seen) =>
        seen.n <= 3
          ? {
              kind: "status",
              status: 504,
              body: JSON.stringify({
                error: { code: "upstream_timeout", message: "The upstream did not answer in time." },
              }),
            }
          : { kind: "text", text: "finally" },
    });
    server = await startSignedIn({
      gatewayUrl: gateway.url,
      config: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 10, maxAgentDelayMs: 20 } },
    });
    const d = await (await ask(server, "hello?")).settled();
    expect(d.runs[0]!.status).toBe("completed");
    expect(d.messages.find((m) => m.role === "assistant")?.text).toBe("finally");
    expect(gateway.seen).toHaveLength(4);
  });

  it("waits the provider's retry-after before the next attempt", async () => {
    gateway = await startFakeGateway({
      bearer: STANDIN,
      behavior: (seen) =>
        seen.n === 1
          ? {
              kind: "status",
              status: 503,
              headers: { "retry-after": "1" },
              body: JSON.stringify({ error: { message: "overloaded", type: "server_error" } }),
            }
          : { kind: "text", text: "after the wait" },
    });
    server = await startSignedIn({
      gatewayUrl: gateway.url,
      config: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 10, maxAgentDelayMs: 20 } },
    });
    const started = Date.now();
    const d = await (await ask(server, "hello?")).settled();
    expect(d.runs[0]!.status).toBe("completed");
    expect(gateway.seen).toHaveLength(2);
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
  });
});

describe("secrets", () => {
  it("never writes the stand-in anywhere but its own file, even when an upstream error echoes it", async () => {
    let echo = false;
    gateway = await startFakeGateway({
      bearer: STANDIN,
      behavior: (seen) =>
        echo
          ? {
              kind: "status",
              status: 500,
              body: JSON.stringify({ error: { message: `upstream saw ${seen.headers.authorization} and ${STANDIN}` } }),
            }
          : { kind: "text", text: "fine" },
    });
    server = await startSignedIn({ gatewayUrl: gateway.url });
    const ok = await (await ask(server, "hello")).settled();
    expect(ok.runs[0]!.status).toBe("completed");
    echo = true;
    const bad = await (await ask(server, "and again")).settled();
    expect(bad.runs[0]!.status).toBe("failed");
    expect(JSON.stringify(bad)).not.toContain(STANDIN);
    await server.stop();
    const hits: string[] = [];
    for (const file of filesUnder(server.dir)) {
      if (file.endsWith("standin.txt")) continue;
      if (readFileSync(file).toString("latin1").includes(STANDIN)) hits.push(file);
    }
    for (const line of server.logs) if (line.includes(STANDIN)) hits.push(`log: ${line.slice(0, 80)}`);
    expect(hits).toEqual([]);
  });
});
