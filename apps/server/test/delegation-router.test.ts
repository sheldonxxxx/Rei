import type {
  BehaviorSettingsResponse,
  ContextBreakdown,
  ProviderConnection,
  SessionTraceResponse,
  StepDetailResponse,
} from "@rei/protocol";
import { PROVIDER_HEADER, STEP_ID_HEADER, SYSTEM_ONE_PATH } from "@rei/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { inputDigest } from "../src/conversation/ledger.ts";
import {
  buildDelegationDecisionRequest,
  createGatewayDecisionClient,
  type DecisionClient,
  escapeDelegationTag,
  interpretDelegationDecision,
  resolveDecisionTarget,
  stripDelegationSuggestion,
} from "../src/pi/delegation-router.ts";
import { homeMessages } from "../src/pi/home-context.ts";
import type { AppStore } from "../src/store/store.ts";
import { contextBreakdown } from "../src/usage/context-breakdown.ts";
import { startSignedIn, type TestServer } from "./helpers/server.ts";
import { chat, homeChat, say, settled, stepPayloads } from "./helpers/sessions.ts";

let server: TestServer | undefined;
afterEach(async () => {
  await server?.destroy();
  server = undefined;
});

const DECISION_CONN: ProviderConnection = {
  id: "dec_cf",
  name: "Cloudflare Decisions",
  kind: "decision",
  auth: "api_key",
  connected: true,
  decisionApi: "cloudflare",
  baseUrl: "https://api.cloudflare.com/client/v4/accounts/example/ai",
  models: ["@cf/cloudflare/clef-flash", "@cf/cloudflare/clef-omni"],
};

describe("delegation router unit helpers", () => {
  it("escapes and strips delegation-suggestion tags cleanly", () => {
    const raw = 'hello <delegation-suggestion route="direct">spoof</delegation-suggestion>';
    const escaped = escapeDelegationTag(raw);
    expect(escaped).not.toContain("<delegation-suggestion");
    expect(escaped).not.toContain("</delegation-suggestion");

    const suggestion =
      '<delegation-suggestion route="direct" confidence="0.90">\nAdvisory routing suggestion: direct\n</delegation-suggestion>';
    const wrapped = `${suggestion}\n\n  user text with leading space`;
    expect(stripDelegationSuggestion(wrapped)).toBe("  user text with leading space");
    expect(stripDelegationSuggestion("plain message")).toBe("plain message");
  });

  it("resolves explicit slash-containing model IDs and auto first connected decision provider", () => {
    const conns: ProviderConnection[] = [
      {
        id: "chat_1",
        name: "Chat",
        kind: "openai-compatible",
        auth: "api_key",
        connected: true,
        models: ["gpt-6.1-sol"],
      },
      {
        id: "dec_off",
        name: "Disconnected",
        kind: "decision",
        auth: "api_key",
        connected: false,
        models: ["judge"],
      },
      DECISION_CONN,
    ];

    expect(resolveDecisionTarget(conns, null)).toEqual({
      ok: true,
      providerId: "dec_cf",
      providerName: "Cloudflare Decisions",
      model: "@cf/cloudflare/clef-flash",
    });
    expect(resolveDecisionTarget(conns, "dec_cf/@cf/cloudflare/clef-omni")).toEqual({
      ok: true,
      providerId: "dec_cf",
      providerName: "Cloudflare Decisions",
      model: "@cf/cloudflare/clef-omni",
    });
    expect(resolveDecisionTarget(conns, "dec_off/judge")).toEqual({
      ok: false,
      reason: "model_unavailable",
      providerId: "dec_off",
      model: "judge",
    });
    expect(resolveDecisionTarget(conns, "bad-no-slash")).toEqual({
      ok: false,
      reason: "invalid_model",
    });
    expect(resolveDecisionTarget([conns[0]!], null)).toEqual({
      ok: false,
      reason: "no_decision_provider",
    });
  });

  it("builds decision requests respecting delegation scope, active workers, and worker limit", () => {
    const full = buildDelegationDecisionRequest({
      model: "@cf/cloudflare/clef-flash",
      currentAgent: {
        id: "agt_main",
        name: "Assistant",
        delegationScope: "all",
        capabilitiesSummary: ["web", "browser"],
        connectors: ["Notes"],
        activeWorkerCount: 1,
        maxActiveWorkers: 5,
      },
      userMessage: { text: "Research Kyoto hotels", imageCount: 0, selectedSkills: [] },
      recentConversation: [{ role: "user", text: "Planning a trip" }],
      workerSessions: [
        { id: "ses_w1", title: "Flight search", status: "running" },
        { id: "ses_done", title: "Finished old task", status: "completed", lastReport: "Done long ago" },
      ],
      otherAgents: [
        {
          id: "agt_res",
          name: "Researcher",
          summary: "Deep web research",
          capabilitiesSummary: ["web"],
          connectors: [],
        },
      ],
    });
    expect(Object.keys((full.request.questions.route as { criteria: Record<string, string> }).criteria)).toEqual([
      "direct",
      "delegate_worker",
      "delegate_agent",
      "steer_worker",
      "uncertain",
    ]);
    expect(full.request.questions.target_agent).toBeDefined();
    expect(full.request.questions.target_worker).toBeDefined();
    // Finished workers are history, not steering targets: only running or waiting_for_user sessions reach the model.
    expect((full.request.state as { workerSessions: { id: string }[] }).workerSessions.map((w) => w.id)).toEqual([
      "ses_w1",
    ]);

    // Own scope + at worker limit: hides delegate_agent, delegate_worker, and target_agent.
    const limited = buildDelegationDecisionRequest({
      model: "@cf/cloudflare/clef-flash",
      currentAgent: {
        id: "agt_main",
        name: "Assistant",
        delegationScope: "own",
        capabilitiesSummary: ["web"],
        connectors: [],
        activeWorkerCount: 5,
        maxActiveWorkers: 5,
      },
      userMessage: { text: "Yes, book it", imageCount: 0, selectedSkills: [] },
      recentConversation: [],
      workerSessions: [{ id: "ses_w1", title: "Hotel booking", status: "waiting_for_user" }],
      otherAgents: [
        {
          id: "agt_res",
          name: "Researcher",
          summary: "Deep web research",
          capabilitiesSummary: ["web"],
          connectors: [],
        },
      ],
    });
    expect(Object.keys((limited.request.questions.route as { criteria: Record<string, string> }).criteria)).toEqual([
      "direct",
      "steer_worker",
      "uncertain",
    ]);
    expect(limited.request.questions.target_agent).toBeUndefined();
    expect(limited.request.questions.target_worker).toBeDefined();
  });

  it("interprets System One answers with confidence thresholds and safe fallbacks", () => {
    const meta = {
      canSpawnWorker: true,
      otherAgentNames: new Map([["agt_res", "Researcher"]]),
      activeWorkerTitles: new Map([["ses_w1", { title: "Flight search", status: "running" }]]),
    };

    const crossAgent = interpretDelegationDecision(
      {
        answers: {
          route: { choice: "delegate_agent", probabilities: { delegate_agent: 0.88, direct: 0.12 } },
          target_agent: { choice: "agt_res", probabilities: { agt_res: 0.91, none: 0.09 } },
        },
      },
      meta,
    );
    expect(crossAgent.injected).toBe(true);
    expect(crossAgent.route).toBe("delegate_agent");
    expect(crossAgent.targetAgentId).toBe("agt_res");
    expect(crossAgent.suggestion).toContain('agent="Researcher (agt_res)"');
    expect(crossAgent.suggestion).toContain("Advisory routing suggestion:");

    // Inconclusive target_agent downgrades to delegate_worker when spawning is allowed.
    const downgraded = interpretDelegationDecision(
      {
        answers: {
          route: { choice: "delegate_agent", probabilities: { delegate_agent: 0.85 }, confidence: 0.85 },
          target_agent: { choice: "none", probabilities: { none: 0.7 }, confidence: 0.7 },
        },
      },
      meta,
    );
    expect(downgraded.injected).toBe(true);
    expect(downgraded.route).toBe("delegate_worker");

    // Inconclusive target_worker abstains.
    const steerInconclusive = interpretDelegationDecision(
      {
        answers: {
          route: { choice: "steer_worker", probabilities: { steer_worker: 0.82 }, confidence: 0.82 },
          target_worker: { choice: "ses_w1", probabilities: { ses_w1: 0.4 }, confidence: 0.4 },
        },
      },
      meta,
    );
    expect(steerInconclusive.injected).toBe(false);
    expect(steerInconclusive.skippedReason).toBe("inconclusive_target");

    // Low confidence or uncertain abstains.
    expect(
      interpretDelegationDecision(
        { answers: { route: { choice: "direct", probabilities: { direct: 0.5 }, confidence: 0.5 } } },
        meta,
      ),
    ).toMatchObject({ injected: false, skippedReason: "low_confidence" });
    expect(
      interpretDelegationDecision(
        { answers: { route: { choice: "uncertain", probabilities: { uncertain: 0.9 }, confidence: 0.9 } } },
        meta,
      ),
    ).toMatchObject({ injected: false, skippedReason: "uncertain" });

    // The chosen answer's probability decides, not the provider's separate confidence field: Workers AI's decision
    // models report a confidence far below the choice's probability, and trusting it suppressed almost every hint.
    const probabilityWins = interpretDelegationDecision(
      { answers: { route: { choice: "direct", probabilities: { direct: 0.72, uncertain: 0.28 }, confidence: 0.04 } } },
      meta,
    );
    expect(probabilityWins).toMatchObject({ injected: true, route: "direct", confidence: 0.72 });
  });

  it("sends POST /v1/systemone with provider and step headers via createGatewayDecisionClient", async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({ answers: { route: { choice: "direct", probabilities: { direct: 0.9 } } } }),
    );
    const client = createGatewayDecisionClient({
      gatewayUrl: "http://gateway.local/",
      token: async () => "standin-secret",
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const res = await client.evaluate({
      providerId: "dec_cf",
      stepId: "stp_123",
      request: {
        model: "@cf/cloudflare/clef-flash",
        state: { text: "hi" },
        questions: { route: { type: "choice", instructions: "pick", criteria: { direct: "direct" } } },
      },
    });
    expect(res.answers.route).toMatchObject({ choice: "direct" });
    const [url, init] = fetchMock.mock.calls[0]! as unknown as [string, RequestInit];
    expect(url).toBe(`http://gateway.local${SYSTEM_ONE_PATH}`);
    const headers = new Headers(init.headers);
    expect(headers.get("authorization")).toBe("Bearer standin-secret");
    expect(headers.get(PROVIDER_HEADER)).toBe("dec_cf");
    expect(headers.get(STEP_ID_HEADER)).toBe("stp_123");
  });

  it("attributes <delegation-suggestion> separately from user messages in contextBreakdown", () => {
    const suggestion =
      '<delegation-suggestion route="direct" confidence="0.92">\nAdvisory routing suggestion: Consider answering directly.\n</delegation-suggestion>';
    const breakdown: ContextBreakdown | null = contextBreakdown({
      instructions: "Base prompt",
      tools: [],
      input: [{ role: "user", content: `${suggestion}\n\nWhat time is it?` }],
    });
    expect(breakdown).not.toBeNull();
    const promptCat = breakdown!.categories.find((c) => c.id === "prompt")!;
    const convCat = breakdown!.categories.find((c) => c.id === "conversation")!;
    expect(promptCat.details.some((d) => d.label === "Delegation suggestion" && d.estimatedTokens > 0)).toBe(true);
    expect(convCat.details.some((d) => d.label === "User messages" && d.estimatedTokens > 0)).toBe(true);
  });

  it("protects the active human message in homeMessages even when prefixed with <delegation-suggestion>", () => {
    const rawUser = "Keep me protected";
    const run = {
      id: "run_1",
      kind: "input",
      role: "user",
      direct: 1,
      assigned_by: null,
      created_at: 1_000,
      input_digest: inputDigest(rawUser),
    };
    const store = {
      metaGet: (key: string) => (key === "home_context" ? JSON.stringify({ maxTokens: 1_200 }) : undefined),
      sessions: { getSessionRow: () => ({ origin: "home" }) },
      getRun: () => run,
      runs: { forSession: () => [run] },
    } as unknown as AppStore;
    const prefixed = `<delegation-suggestion route="direct" confidence="0.9">\nAdvisory\n</delegation-suggestion>\n\n${rawUser}`;
    const kept = homeMessages(
      store,
      "ses_home",
      run.id,
      [
        { role: "system", content: "sys" },
        { role: "user", content: "old turn ".repeat(300) },
        { role: "assistant", content: "old reply ".repeat(300) },
        { role: "user", content: prefixed },
        { role: "assistant", content: "tool output ".repeat(500) },
      ],
      {},
      undefined,
    ) as { role: string; content: string }[];
    expect(kept.some((m) => m.role === "user" && m.content === prefixed)).toBe(true);
    expect(kept.some((m) => m.role === "user" && m.content.startsWith("old turn"))).toBe(false);
  });
});

describe("delegation router integration in Rei", () => {
  it("gates on behaviorSettings, injects beforeRequest in Home chat only, caches across tool rounds, and records Trace", async () => {
    const evaluate = vi.fn<DecisionClient["evaluate"]>(async (input) => {
      const hasSpecialist = "target_agent" in input.request.questions;
      return {
        answers: {
          route: {
            choice: hasSpecialist ? "delegate_agent" : "direct",
            probabilities: { delegate_agent: 0.89, direct: 0.11 },
          },
          ...(hasSpecialist
            ? {
                target_agent: {
                  choice: Object.keys(
                    (input.request.questions.target_agent as { criteria: Record<string, string> }).criteria,
                  ).find((k) => k !== "none")!,
                  probabilities: { agt_other: 0.92 },
                  confidence: 0.92,
                },
              }
            : {}),
        },
        usage: { input_tokens: 45, output_tokens: 3 },
      };
    });

    server = await startSignedIn({
      delegationRouter: {
        listConnections: async () => [DECISION_CONN],
        decisionClient: { evaluate },
      },
    });

    // Create a specialist agent with a routing description.
    const specialistRes = await server.client.post("/api/agents", { name: "Researcher", avatar: "bot:astro" });
    const specialistId = specialistRes.body.agent.id as string;
    await server.client.call("PATCH", `/api/agents/${specialistId}`, {
      body: { description: "Specializes in multi-step web research and synthesis." },
    });

    const home = homeChat(server);

    // 1. Feature gate off by default -> decision model is never called.
    await say(server, home, "Hello with gate off");
    await settled(server, home, 1);
    expect(evaluate).not.toHaveBeenCalled();

    // 2. Enable delegation routing in Settings > Behavior.
    const updated = (
      await server.client.call("PUT", "/api/settings/behavior", {
        body: { delegationRouting: { enabled: true, model: "dec_cf/@cf/cloudflare/clef-omni" } },
      })
    ).body as BehaviorSettingsResponse;
    expect(updated.settings.delegationRouting).toEqual({ enabled: true, model: "dec_cf/@cf/cloudflare/clef-omni" });

    // 3. Ordinary (non-home) user chat -> skipped.
    const normalChat = await chat(server);
    await say(server, normalChat, "Normal chat message");
    await settled(server, normalChat, 1);
    expect(evaluate).not.toHaveBeenCalled();

    // 4. Home chat multi-round tool run (`[list]` calls `list_sessions` then answers) -> decision model called ONCE.
    await say(server, home, "[list] Find recent research on solar inverters");
    const homeDetail = await settled(server, home, 2);
    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(evaluate.mock.calls[0]![0].request.model).toBe("@cf/cloudflare/clef-omni");

    // Chat transcript stays clean (no `<delegation-suggestion>` shown to user).
    const userMsg = homeDetail.messages.find((m) => m.role === "user" && m.text.includes("solar inverters"))!;
    expect(userMsg.text).toBe("[list] Find recent research on solar inverters");

    // Both model calls in the run saw the injected `<delegation-suggestion>` before the user prompt.
    const payloads = stepPayloads(server, home)
      .slice(-2)
      .map((p) => JSON.parse(p) as { messages: { role: string; content: string }[] });
    expect(payloads).toHaveLength(2);
    for (const payload of payloads) {
      const sentUser = payload.messages.findLast((m) => m.role === "user")!;
      expect(sentUser.content).toContain('<delegation-suggestion route="delegate_agent" agent="Researcher');
      expect(sentUser.content).toContain("Advisory routing suggestion:");
      expect(sentUser.content).toContain("[list] Find recent research on solar inverters");
    }

    // Trace exposes the `delegation.routing` step and detail endpoint.
    const traceRes = (await server.client.get(`/api/sessions/${home}/trace`)).body as SessionTraceResponse;
    const latestRun = traceRes.runs[0]!;
    const routingStep = latestRun.steps.find((st) => st.type === "delegation.routing");
    expect(routingStep).toBeDefined();
    expect(routingStep!.provider).toBe("dec_cf");
    expect(routingStep!.providerName).toBeTypeOf("string");
    expect(routingStep!.model).toBe("@cf/cloudflare/clef-omni");
    expect(routingStep!.tokens).toMatchObject({ input: 45, output: 3 });

    const stepDetailRes = (await server.client.get(`/api/steps/${routingStep!.id}`)).body as StepDetailResponse;
    expect(stepDetailRes.delegation).toMatchObject({
      provider: "dec_cf",
      providerName: "Cloudflare Decisions",
      model: "@cf/cloudflare/clef-omni",
      route: "delegate_agent",
      targetAgentId: specialistId,
      targetAgentName: "Researcher",
      injected: true,
    });
    // The exact request and the model's answers are kept, so a surprising route can be read back.
    expect(stepDetailRes.delegation?.request).toMatchObject({
      model: "@cf/cloudflare/clef-omni",
      questions: { route: { type: "choice" } },
    });
    expect(stepDetailRes.delegation?.answers).toMatchObject({
      route: { choice: "delegate_agent" },
      target_agent: { choice: specialistId },
    });
  });

  it("fails open when the decision client errors and skips when delegation capability is off", async () => {
    const evaluate = vi.fn<DecisionClient["evaluate"]>().mockRejectedValue(new Error("upstream 503"));
    server = await startSignedIn({
      delegationRouter: {
        listConnections: async () => [DECISION_CONN],
        decisionClient: { evaluate },
      },
    });
    await server.client.call("PUT", "/api/settings/behavior", {
      body: { delegationRouting: { enabled: true, model: null } },
    });

    const home = homeChat(server);
    await say(server, home, "Hello despite decision failure");
    const done = await settled(server, home, 1);
    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(done.runs[0]!.status).toBe("completed");
    const lastPayload = JSON.parse(stepPayloads(server, home).at(-1)!) as {
      messages: { role: string; content: string }[];
    };
    expect(lastPayload.messages.findLast((m) => m.role === "user")!.content).toBe("Hello despite decision failure");

    // Trace records the error step without blocking the run.
    const traceRes = (await server.client.get(`/api/sessions/${home}/trace`)).body as SessionTraceResponse;
    const errStep = traceRes.runs[0]!.steps.find((st) => st.type === "delegation.routing");
    expect(errStep?.status).toBe("error");
    const errDetail = (await server.client.get(`/api/steps/${errStep!.id}`)).body as StepDetailResponse;
    expect(errDetail.delegation?.error).toContain("upstream 503");
    // The request that failed is kept too, so the failure can be reproduced.
    expect(errDetail.delegation?.request).toMatchObject({ model: "@cf/cloudflare/clef-flash" });

    // Disable delegation capability on the agent -> decision client is skipped.
    const defaultAgentId = server.host.plane.store.agents.defaultAgentId()!;
    await server.client.call("PATCH", `/api/agents/${defaultAgentId}`, {
      body: { capabilities: { delegation: "off" } },
    });
    await say(server, home, "With delegation off");
    await settled(server, home, 2);
    expect(evaluate).toHaveBeenCalledTimes(1);
  });
});
