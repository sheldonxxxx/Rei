import type { Message, TextContent, UserMessage } from "@earendil-works/pi-ai";
import type { Extension } from "@earendil-works/pi-durable";
import { defineExtension, GenerationTask, hook } from "@earendil-works/pi-durable";
import type {
  DecisionAnswer,
  DecisionQuestion,
  DecisionRequest,
  DecisionResponse,
  DelegationRoute,
  DelegationRoutingDetails,
  ProviderConnection,
} from "@rei/protocol";
import { PROVIDER_HEADER, STEP_ID_HEADER, SYSTEM_ONE_PATH } from "@rei/protocol";
import { inputDigest } from "../conversation/ledger.ts";
import type { AppStore } from "../store/store.ts";
import type { Clock } from "../util/clock.ts";
import { newId } from "../util/ids.ts";
import { classifyError, type Logger } from "../util/log.ts";
import { type BehaviorDefaults, behaviorSettings } from "./behavior-settings.ts";
import type { StepRecorder } from "./steps.ts";

export const DELEGATION_ROUTER_EXTENSION = "delegation_router";
export const DELEGATION_SUGGESTION_OPEN = "<delegation-suggestion";
export const DELEGATION_SUGGESTION_CLOSE = "</delegation-suggestion>";

const DECISION_TIMEOUT_MS = 4_000;
/** The probability the model put on its chosen route, not its self-reported confidence (see `answerConfidence`). */
const MIN_ROUTE_CONFIDENCE = 0.6;
const MIN_TARGET_CONFIDENCE = 0.55;
const RUN_CACHE_MAX = 256;

const SUMMARY_PREFIX =
  "The conversation history before this point was compacted into the following summary:\n\n<summary>\n";
const LEADING_SUGGESTION_RE = /^<delegation-suggestion\b[^>]*>[\s\S]*?<\/delegation-suggestion>(?:\r?\n\r?\n)?/;
const SELECTED_SKILL_RE = /<selected-skill\s+name="([^"]*)"[^>]*>[\s\S]*?<\/selected-skill>\s*/g;
const VALID_ROUTES = new Set<DelegationRoute>([
  "direct",
  "delegate_worker",
  "delegate_agent",
  "steer_worker",
  "uncertain",
]);

/** Escapes `<delegation-suggestion` tags in untrusted text so pasted text cannot spoof routing hints. */
export function escapeDelegationTag(text: string): string {
  return text.replace(/<(\/?)delegation-suggestion/gi, "<$1\u200Bdelegation-suggestion");
}

/** Strips a leading `<delegation-suggestion>` block injected before the user prompt. */
export function stripDelegationSuggestion(text: string): string {
  return text.replace(LEADING_SUGGESTION_RE, "");
}

const attr = (text: string): string => text.replace(/[&<>"\n\r]/g, (c) => `&#${c.charCodeAt(0)};`);
const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const flat = (text: string): string => text.replace(/\s+/g, " ").trim();

function isSummaryMessage(message: Message): boolean {
  if (message.role !== "user") return false;
  const text = extractMessageText(message);
  return text.startsWith(SUMMARY_PREFIX) && text.endsWith("\n</summary>");
}

function extractMessageText(message: Message): string {
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

function extractUserMessageSummary(message: UserMessage): {
  text: string;
  selectedSkills: string[];
  imageCount: number;
} {
  const raw = extractMessageText(message);
  const selectedSkills: string[] = [];
  const stripped = raw.replace(SELECTED_SKILL_RE, (_full, name: string) => {
    const cleanName = name.replace(/&#(\d+);/g, (_m, code) => String.fromCharCode(Number(code)));
    if (cleanName) selectedSkills.push(cleanName);
    return "";
  });
  const imageCount = Array.isArray(message.content)
    ? message.content.filter((part) => part.type === "image").length
    : 0;
  return {
    text: clip(stripped.trim(), 4_000),
    selectedSkills,
    imageCount,
  };
}

function prependSuggestionToMessage(message: UserMessage, suggestion: string): UserMessage {
  const prefix = `${suggestion}\n\n`;
  if (typeof message.content === "string") {
    return {
      ...message,
      content: `${prefix}${escapeDelegationTag(message.content)}`,
    };
  }
  const parts = [...message.content];
  const firstTextIdx = parts.findIndex((p) => p.type === "text");
  if (firstTextIdx >= 0) {
    const first = parts[firstTextIdx] as TextContent;
    parts[firstTextIdx] = {
      ...first,
      text: `${prefix}${escapeDelegationTag(first.text)}`,
    };
  } else {
    parts.unshift({ type: "text", text: prefix });
  }
  return { ...message, content: parts };
}

export interface DecisionClient {
  evaluate(input: {
    providerId: string;
    stepId: string;
    request: DecisionRequest;
    signal?: AbortSignal;
  }): Promise<DecisionResponse>;
}

export function createGatewayDecisionClient(deps: {
  gatewayUrl: string;
  token: () => Promise<string | undefined>;
  fetchImpl?: typeof fetch;
}): DecisionClient {
  const baseUrl = deps.gatewayUrl.replace(/\/+$/, "");
  const fetchFn = deps.fetchImpl ?? globalThis.fetch.bind(globalThis);
  return {
    async evaluate(input) {
      const token = await deps.token();
      const timeout = AbortSignal.timeout(DECISION_TIMEOUT_MS);
      const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
      const response = await fetchFn(`${baseUrl}${SYSTEM_ONE_PATH}`, {
        method: "POST",
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          "content-type": "application/json",
          [PROVIDER_HEADER]: input.providerId,
          [STEP_ID_HEADER]: input.stepId,
        },
        body: JSON.stringify(input.request),
        signal,
      });
      if (!response.ok) {
        const body = await response.text().catch(() => "");
        throw new Error(`Decision request failed (${response.status}): ${clip(flat(body), 200)}`);
      }
      return (await response.json()) as DecisionResponse;
    },
  };
}

export type ResolvedDecisionTarget =
  | { ok: true; providerId: string; providerName: string; model: string }
  | {
      ok: false;
      reason: "no_decision_provider" | "invalid_model" | "model_unavailable";
      providerId?: string;
      model?: string;
    };

export function resolveDecisionTarget(
  connections: readonly ProviderConnection[],
  configuredModel: string | null,
): ResolvedDecisionTarget {
  const decisionProviders = connections.filter((c) => c.kind === "decision" && c.connected && c.models.length > 0);
  if (configuredModel !== null) {
    const slash = configuredModel.indexOf("/");
    if (slash <= 0 || slash === configuredModel.length - 1) return { ok: false, reason: "invalid_model" };
    const providerId = configuredModel.slice(0, slash);
    const model = configuredModel.slice(slash + 1);
    const conn = decisionProviders.find((c) => c.id === providerId);
    if (!conn?.models.includes(model)) {
      return { ok: false, reason: "model_unavailable", providerId, model };
    }
    return { ok: true, providerId, providerName: conn.name, model };
  }
  const first = decisionProviders[0];
  if (!first) return { ok: false, reason: "no_decision_provider" };
  return { ok: true, providerId: first.id, providerName: first.name, model: first.models[0]! };
}

export interface DelegationRoutingContext {
  model: string;
  currentAgent: {
    id: string;
    name: string;
    description?: string;
    instructionsSummary?: string;
    delegationScope: "own" | "all";
    capabilitiesSummary: string[];
    connectors: string[];
    activeWorkerCount: number;
    maxActiveWorkers: number;
  };
  userMessage: {
    text: string;
    imageCount: number;
    selectedSkills: string[];
  };
  recentConversation: { role: "user" | "assistant"; text: string }[];
  /** Worker sessions the Home agent may steer: only running or waiting_for_user ones reach the decision model. */
  workerSessions: {
    id: string;
    title: string;
    status: string;
    lastReport?: string;
  }[];
  otherAgents: {
    id: string;
    name: string;
    summary: string;
    capabilitiesSummary: string[];
    connectors: string[];
  }[];
}

export function buildDelegationDecisionRequest(ctx: DelegationRoutingContext): {
  request: DecisionRequest;
  canSpawnWorker: boolean;
  otherAgentNames: Map<string, string>;
  activeWorkerTitles: Map<string, { title: string; status: string }>;
} {
  const canSpawnWorker = ctx.currentAgent.activeWorkerCount < ctx.currentAgent.maxActiveWorkers;
  const otherAgentNames = new Map(ctx.otherAgents.map((a) => [a.id, a.name]));
  const activeWorkers = ctx.workerSessions.filter((w) => w.status === "running" || w.status === "waiting_for_user");
  const activeWorkerTitles = new Map(activeWorkers.map((w) => [w.id, { title: w.title, status: w.status }]));

  const routeCriteria: Record<string, string> = {
    direct:
      "The Home chat agent should answer or handle this directly (casual conversation, Q&A, quick single lookup, simple memory/knowledge check, or summarizing context already in view).",
  };
  if (canSpawnWorker) {
    routeCriteria.delegate_worker =
      "Hand off to a background worker running the current agent via start_session because the request requires multi-step research, lengthy tool execution, coding/file work, or long-running background work.";
    if (ctx.currentAgent.delegationScope === "all" && ctx.otherAgents.length > 0) {
      routeCriteria.delegate_agent =
        "Pass the task to a different specialist agent via start_session because one of the other available agents is a clearly better fit by role, connectors, or capabilities.";
    }
  }
  if (activeWorkers.length > 0) {
    routeCriteria.steer_worker =
      "The user's message is a follow-up, constraint change, cancellation, or answer directed at an existing running or waiting_for_user worker session (message_session or cancel_session).";
  }
  routeCriteria.uncertain =
    "The user's intent is ambiguous, underspecified, or could equally fit multiple routes without clear confidence.";

  const questions: Record<string, DecisionQuestion> = {
    route: {
      type: "choice",
      instructions:
        "Choose how the Home chat assistant should handle the latest user message given the conversation, current agent, active workers, and available other agents.",
      criteria: routeCriteria,
    },
  };

  if (routeCriteria.delegate_agent) {
    const agentCriteria: Record<string, string> = {};
    for (const agent of ctx.otherAgents) {
      const caps = agent.capabilitiesSummary.length > 0 ? ` [${agent.capabilitiesSummary.join(", ")}]` : "";
      const conns = agent.connectors.length > 0 ? ` (connectors: ${agent.connectors.join(", ")})` : "";
      agentCriteria[agent.id] = `${agent.name}: ${agent.summary}${caps}${conns}`;
    }
    agentCriteria.none = "No other agent is clearly a better fit than the current agent.";
    questions.target_agent = {
      type: "choice",
      instructions: "If delegating to another agent, choose which agent best matches the task.",
      criteria: agentCriteria,
    };
  }

  if (routeCriteria.steer_worker) {
    const workerCriteria: Record<string, string> = {};
    for (const worker of activeWorkers) {
      workerCriteria[worker.id] =
        `"${worker.title}" (${worker.status})${worker.lastReport ? `: ${worker.lastReport}` : ""}`;
    }
    workerCriteria.none = "None of the existing active or waiting worker sessions.";
    questions.target_worker = {
      type: "choice",
      instructions:
        "If steering or answering an active worker session, choose which worker session the message targets.",
      criteria: workerCriteria,
    };
  }

  const state: Record<string, unknown> = {
    currentAgent: {
      id: ctx.currentAgent.id,
      name: ctx.currentAgent.name,
      ...(ctx.currentAgent.description ? { description: ctx.currentAgent.description } : {}),
      ...(ctx.currentAgent.instructionsSummary ? { instructionsSummary: ctx.currentAgent.instructionsSummary } : {}),
      delegationScope: ctx.currentAgent.delegationScope,
      capabilities: ctx.currentAgent.capabilitiesSummary,
      connectors: ctx.currentAgent.connectors,
      activeWorkerCount: ctx.currentAgent.activeWorkerCount,
      maxActiveWorkers: ctx.currentAgent.maxActiveWorkers,
    },
    userMessage: ctx.userMessage,
    recentConversation: ctx.recentConversation,
    // Only sessions a follow-up can steer belong here. Finished workers' reports are history the conversation already
    // carries, and sending them buried the live request under unrelated topics (and cost most of the input tokens).
    workerSessions: activeWorkers,
    ...(ctx.currentAgent.delegationScope === "all" && ctx.otherAgents.length > 0
      ? { otherAgents: ctx.otherAgents }
      : {}),
  };

  return {
    request: {
      model: ctx.model,
      state,
      questions,
    },
    canSpawnWorker,
    otherAgentNames,
    activeWorkerTitles,
  };
}

/**
 * The probability a decision answer put on what it chose. The answer distribution is the trustworthy signal: providers
 * also return a `confidence` field, but Workers AI's decision models report values on a different scale (far below the
 * chosen choice's probability), so trusting it suppressed almost every suggestion. It is only a fallback for answers
 * that carry no probabilities for their choice.
 */
function answerConfidence(answer: DecisionAnswer | undefined): number | null {
  if (!answer || "noul" in answer) return null;
  if ("choice" in answer && typeof answer.probabilities?.[answer.choice] === "number") {
    return answer.probabilities[answer.choice]!;
  }
  if (typeof answer.confidence === "number" && Number.isFinite(answer.confidence)) return answer.confidence;
  return null;
}

export interface InterpretedDelegationDecision {
  route: DelegationRoute | null;
  confidence: number | null;
  probabilities?: Record<string, number>;
  targetAgentId?: string | null;
  targetAgentName?: string | null;
  targetSessionId?: string | null;
  injected: boolean;
  suggestion?: string;
  skippedReason?: string;
  summary: string;
}

function formatSuggestion(input: {
  route: Exclude<DelegationRoute, "uncertain">;
  confidence: number;
  targetAgentId?: string;
  targetAgentName?: string;
  targetSessionId?: string;
  targetSessionTitle?: string;
}): string {
  const conf = input.confidence.toFixed(2);
  if (input.route === "delegate_agent" && input.targetAgentId && input.targetAgentName) {
    const safeName = attr(input.targetAgentName);
    const safeId = attr(input.targetAgentId);
    return [
      `<delegation-suggestion route="delegate_agent" agent="${safeName} (${safeId})" confidence="${conf}">`,
      `Advisory routing suggestion: Consider delegating this task to agent "${escapeDelegationTag(input.targetAgentName)}" (${input.targetAgentId}) via start_session with a self-contained brief. Prefer this unless the full conversation context clearly calls for a different choice.`,
      `</delegation-suggestion>`,
    ].join("\n");
  }
  if (input.route === "steer_worker" && input.targetSessionId) {
    const safeSession = attr(input.targetSessionId);
    const titlePart = input.targetSessionTitle ? ` "${escapeDelegationTag(input.targetSessionTitle)}"` : "";
    return [
      `<delegation-suggestion route="steer_worker" session="${safeSession}" confidence="${conf}">`,
      `Advisory routing suggestion: This message appears to follow up on worker session${titlePart} (${input.targetSessionId}). Consider updating it with message_session (or cancelling with cancel_session if requested). Prefer this unless the full conversation context clearly calls for a different choice.`,
      `</delegation-suggestion>`,
    ].join("\n");
  }
  if (input.route === "delegate_worker") {
    return [
      `<delegation-suggestion route="delegate_worker" confidence="${conf}">`,
      `Advisory routing suggestion: Consider delegating this multi-step or tool-heavy work to a background worker session using your own agent via start_session with a self-contained brief, so Home stays responsive. Prefer this unless the full conversation context clearly calls for a different choice.`,
      `</delegation-suggestion>`,
    ].join("\n");
  }
  return [
    `<delegation-suggestion route="direct" confidence="${conf}">`,
    `Advisory routing suggestion: Consider answering or handling this request directly here in Home chat without spawning a worker session. Prefer this unless the full conversation context clearly calls for a different choice.`,
    `</delegation-suggestion>`,
  ].join("\n");
}

export function interpretDelegationDecision(
  response: DecisionResponse,
  meta: {
    canSpawnWorker: boolean;
    otherAgentNames: ReadonlyMap<string, string>;
    activeWorkerTitles: ReadonlyMap<string, { title: string; status: string }>;
  },
): InterpretedDelegationDecision {
  const routeAns = response.answers.route;
  if (
    !routeAns ||
    !("choice" in routeAns) ||
    typeof routeAns.choice !== "string" ||
    !VALID_ROUTES.has(routeAns.choice as DelegationRoute)
  ) {
    return {
      route: null,
      confidence: null,
      injected: false,
      skippedReason: "invalid_answer",
      summary: "No suggestion (invalid router answer)",
    };
  }
  const route = routeAns.choice as DelegationRoute;
  const confidence = answerConfidence(routeAns);
  const probabilities = routeAns.probabilities;
  const base = {
    route,
    confidence,
    ...(probabilities ? { probabilities } : {}),
  };

  if (route === "uncertain") {
    return {
      ...base,
      injected: false,
      skippedReason: "uncertain",
      summary: "No suggestion (uncertain)",
    };
  }
  if (confidence === null || confidence < MIN_ROUTE_CONFIDENCE) {
    return {
      ...base,
      injected: false,
      skippedReason: "low_confidence",
      summary: `No suggestion (low confidence${confidence !== null ? `: ${Math.round(confidence * 100)}%` : ""})`,
    };
  }

  if (route === "delegate_agent") {
    const targetAns = response.answers.target_agent;
    const targetChoice = targetAns && "choice" in targetAns ? targetAns.choice : undefined;
    const targetConf = answerConfidence(targetAns) ?? 0;
    const targetName = targetChoice ? meta.otherAgentNames.get(targetChoice) : undefined;
    if (targetChoice && targetChoice !== "none" && targetName && targetConf >= MIN_TARGET_CONFIDENCE) {
      const suggestion = formatSuggestion({
        route: "delegate_agent",
        confidence,
        targetAgentId: targetChoice,
        targetAgentName: targetName,
      });
      return {
        ...base,
        targetAgentId: targetChoice,
        targetAgentName: targetName,
        injected: true,
        suggestion,
        summary: `Suggested delegate_agent → ${targetName} (${Math.round(confidence * 100)}%)`,
      };
    }
    if (meta.canSpawnWorker) {
      const suggestion = formatSuggestion({ route: "delegate_worker", confidence });
      return {
        ...base,
        route: "delegate_worker",
        injected: true,
        suggestion,
        summary: `Suggested delegate_worker (agent target inconclusive, ${Math.round(confidence * 100)}%)`,
      };
    }
    return {
      ...base,
      injected: false,
      skippedReason: "inconclusive_target",
      summary: "No suggestion (target agent inconclusive)",
    };
  }

  if (route === "steer_worker") {
    const workerAns = response.answers.target_worker;
    const workerChoice = workerAns && "choice" in workerAns ? workerAns.choice : undefined;
    const workerConf = answerConfidence(workerAns) ?? 0;
    const worker = workerChoice ? meta.activeWorkerTitles.get(workerChoice) : undefined;
    if (workerChoice && workerChoice !== "none" && worker && workerConf >= MIN_TARGET_CONFIDENCE) {
      const suggestion = formatSuggestion({
        route: "steer_worker",
        confidence,
        targetSessionId: workerChoice,
        targetSessionTitle: worker.title,
      });
      return {
        ...base,
        targetSessionId: workerChoice,
        injected: true,
        suggestion,
        summary: `Suggested steer_worker → "${worker.title}" (${Math.round(confidence * 100)}%)`,
      };
    }
    return {
      ...base,
      injected: false,
      skippedReason: "inconclusive_target",
      summary: "No suggestion (target worker inconclusive)",
    };
  }

  if (route === "delegate_worker" && !meta.canSpawnWorker) {
    return {
      ...base,
      injected: false,
      skippedReason: "worker_limit_reached",
      summary: "No suggestion (worker limit reached)",
    };
  }

  const suggestion = formatSuggestion({ route, confidence });
  return {
    ...base,
    injected: true,
    suggestion,
    summary: `Suggested ${route} (${Math.round(confidence * 100)}%)`,
  };
}

function summarizeCapabilities(caps: ReturnType<AppStore["agents"]["agentCapabilities"]>): string[] {
  const out: string[] = [];
  if (caps.sandbox) out.push("sandbox");
  if (caps.web) out.push("web");
  if (caps.browser) out.push("browser");
  if (caps.library !== "off") out.push(`library:${caps.library}`);
  if (caps.images) out.push("images");
  if (caps.knowledge !== "off") out.push(`knowledge:${caps.knowledge}`);
  if (caps.spaces !== "off") out.push(`spaces:${caps.spaces}`);
  if (caps.memory !== "off") out.push(`memory:${caps.memory}`);
  if (caps.chatHistory !== "off") out.push(`chatHistory:${caps.chatHistory}`);
  if (caps.triggers !== "off") out.push(`triggers:${caps.triggers}`);
  return out;
}

export interface DelegationRouterDeps {
  treeId: string;
  store: AppStore;
  recorder: StepRecorder;
  clock: Clock;
  log: Logger;
  defaults: () => BehaviorDefaults;
  maxActiveChildren: number;
  mode: "faux" | "gateway";
  listConnections: () => Promise<ProviderConnection[]>;
  decisionClient?: DecisionClient | undefined;
  connectorNamesForAgent?: ((agentId: string) => string[]) | undefined;
}

export function createDelegationRouterExtension(deps: DelegationRouterDeps): Extension {
  const runCache = new Map<string, string | null>();
  const setCached = (runId: string, suggestion: string | null) => {
    runCache.delete(runId);
    runCache.set(runId, suggestion);
    if (runCache.size > RUN_CACHE_MAX) runCache.delete(runCache.keys().next().value!);
  };

  return defineExtension({
    name: DELEGATION_ROUTER_EXTENSION,
    hooks: [
      hook(GenerationTask, {
        async beforeRequest({ messages }, api, context) {
          const settings = behaviorSettings(deps.store, deps.defaults()).delegationRouting;
          if (!settings.enabled) return undefined;
          if (deps.mode === "faux" && !deps.decisionClient) return undefined;

          const session = deps.store.sessions.sessionByConversation(deps.treeId, String(api.conversationId));
          if (session?.origin !== "home") return undefined;

          const caps = deps.store.agents.agentCapabilities(session.agent_id);
          if (caps.delegation === "off") return undefined;

          const run = deps.store.runningRun(session.id);
          if (
            run?.kind !== "input" ||
            run.role !== "user" ||
            run.direct !== 1 ||
            run.assigned_by ||
            run.trigger_run_id
          ) {
            return undefined;
          }

          // Locate the active human input message at the tail of the context window.
          let targetIndex = -1;
          if (run.input_digest) {
            for (let i = messages.length - 1; i >= 0; i--) {
              const m = messages[i]!;
              if (
                m.role === "user" &&
                !isSummaryMessage(m) &&
                inputDigest(extractMessageText(m)) === run.input_digest
              ) {
                targetIndex = i;
                break;
              }
            }
          }
          if (targetIndex < 0) {
            for (let i = messages.length - 1; i >= 0; i--) {
              const m = messages[i]!;
              if (m.role === "user" && !isSummaryMessage(m)) {
                targetIndex = i;
                break;
              }
            }
          }
          if (targetIndex < 0) return undefined;

          const inject = (suggestion: string | null) => {
            if (!suggestion) return undefined;
            const next = [...messages];
            next[targetIndex] = prependSuggestionToMessage(messages[targetIndex] as UserMessage, suggestion);
            return { messages: next };
          };

          if (runCache.has(run.id)) {
            return inject(runCache.get(run.id) ?? null);
          }

          if (!deps.decisionClient) {
            setCached(run.id, null);
            return undefined;
          }

          let target: ResolvedDecisionTarget | undefined;
          let decisionRequest: DecisionRequest | undefined;
          const startedAt = deps.clock.now();
          const stepId = newId("stp", startedAt);
          try {
            const connections = await deps.listConnections();
            target = resolveDecisionTarget(connections, settings.model);
            if (!target.ok) {
              deps.log.warn("delegation.routing_unavailable", {
                sessionId: session.id,
                runId: run.id,
                reason: target.reason,
              });
              setCached(run.id, null);
              return undefined;
            }

            const agentRow = deps.store.agents.getAgentRow(session.agent_id);
            const agent = deps.store.agents.getAgent(session.agent_id);
            const children = deps.store.sessions.childrenOf(session.id);
            const activeWorkerCount = children.filter((c) => deps.store.hasUnfinishedRun(c.id)).length;
            // Only sessions a follow-up can steer: finished workers' reports are history the conversation already
            // carries, and sending them buried the live request under unrelated topics and most of the input tokens.
            const workerSessions = children
              .filter((c) => c.status === "running" || c.status === "waiting_for_user")
              .map((c) => {
                const report = deps.store.lastReportFrom(session.id, c.id);
                return {
                  id: c.id,
                  title: c.title,
                  status: c.status,
                  ...(report?.summary ? { lastReport: clip(flat(report.summary), 300) } : {}),
                };
              });

            const otherAgents =
              caps.delegation === "all"
                ? deps.store.agents
                    .listAgents()
                    .filter((a) => a.id !== session.agent_id)
                    .map((a) => {
                      const row = deps.store.agents.getAgentRow(a.id);
                      const aCaps = deps.store.agents.agentCapabilities(a.id);
                      const summary = a.description?.trim() || clip(flat(row?.instructions ?? ""), 200) || a.name;
                      return {
                        id: a.id,
                        name: a.name,
                        summary,
                        capabilitiesSummary: summarizeCapabilities(aCaps),
                        connectors: deps.connectorNamesForAgent?.(a.id) ?? [],
                      };
                    })
                : [];

            const recentConversation: { role: "user" | "assistant"; text: string }[] = [];
            for (let i = targetIndex - 1; i >= 0 && recentConversation.length < 6; i--) {
              const m = messages[i]!;
              if (m.role !== "user" && m.role !== "assistant") continue;
              if (isSummaryMessage(m)) continue;
              const text = clip(flat(extractMessageText(m)), 500);
              if (!text) continue;
              recentConversation.unshift({ role: m.role, text });
            }

            const userSummary = extractUserMessageSummary(messages[targetIndex] as UserMessage);
            const { request, canSpawnWorker, otherAgentNames, activeWorkerTitles } = buildDelegationDecisionRequest({
              model: target.model,
              currentAgent: {
                id: session.agent_id,
                name: agent?.name ?? session.agent_id,
                ...(agent?.description ? { description: agent.description } : {}),
                ...(!agent?.description && agentRow?.instructions
                  ? { instructionsSummary: clip(flat(agentRow.instructions), 240) }
                  : {}),
                delegationScope: caps.delegation === "own" ? "own" : "all",
                capabilitiesSummary: summarizeCapabilities(caps),
                connectors: deps.connectorNamesForAgent?.(session.agent_id) ?? [],
                activeWorkerCount,
                maxActiveWorkers: deps.maxActiveChildren,
              },
              userMessage: {
                text: userSummary.text,
                imageCount: userSummary.imageCount,
                selectedSkills: userSummary.selectedSkills,
              },
              recentConversation,
              workerSessions,
              otherAgents,
            });

            decisionRequest = request;
            const response = await deps.decisionClient.evaluate({
              providerId: target.providerId,
              stepId,
              request,
              ...(context.abortSignal ? { signal: context.abortSignal } : {}),
            });
            const interpreted = interpretDelegationDecision(response, {
              canSpawnWorker,
              otherAgentNames,
              activeWorkerTitles,
            });
            const suggestion = interpreted.injected ? (interpreted.suggestion ?? null) : null;
            setCached(run.id, suggestion);

            const details: DelegationRoutingDetails = {
              provider: target.providerId,
              providerName: target.providerName,
              model: target.model,
              request,
              route: interpreted.route,
              confidence: interpreted.confidence,
              ...(interpreted.probabilities ? { probabilities: interpreted.probabilities } : {}),
              answers: response.answers,
              ...(interpreted.targetAgentId !== undefined ? { targetAgentId: interpreted.targetAgentId } : {}),
              ...(interpreted.targetAgentName !== undefined ? { targetAgentName: interpreted.targetAgentName } : {}),
              ...(interpreted.targetSessionId !== undefined ? { targetSessionId: interpreted.targetSessionId } : {}),
              injected: interpreted.injected,
              ...(interpreted.suggestion ? { suggestion: interpreted.suggestion } : {}),
              ...(interpreted.skippedReason ? { skippedReason: interpreted.skippedReason } : {}),
            };
            await deps.recorder
              .recordDelegationRouting({
                stepId,
                sessionId: session.id,
                runId: run.id,
                agentId: session.agent_id,
                provider: target.providerId,
                model: target.model,
                status: "ok",
                startedAt,
                latencyMs: Math.max(0, deps.clock.now() - startedAt),
                summary: interpreted.summary,
                details,
                inputTokens: response.usage?.input_tokens,
                outputTokens: response.usage?.output_tokens,
              })
              .catch(() => undefined);

            return inject(suggestion);
          } catch (error) {
            deps.log.warn("delegation.routing_failed", {
              sessionId: session.id,
              runId: run.id,
              ...classifyError(error),
            });
            setCached(run.id, null);
            if (target?.ok) {
              const message = error instanceof Error ? error.message : "Delegation routing failed.";
              await deps.recorder
                .recordDelegationRouting({
                  stepId,
                  sessionId: session.id,
                  runId: run.id,
                  agentId: session.agent_id,
                  provider: target.providerId,
                  model: target.model,
                  status: "error",
                  startedAt,
                  latencyMs: Math.max(0, deps.clock.now() - startedAt),
                  summary: "Delegation routing failed",
                  errorCode: "routing_failed",
                  details: {
                    provider: target.providerId,
                    providerName: target.providerName,
                    model: target.model,
                    ...(decisionRequest ? { request: decisionRequest } : {}),
                    route: null,
                    confidence: null,
                    injected: false,
                    error: clip(message, 400),
                  },
                })
                .catch(() => undefined);
            }
            return undefined;
          }
        },
      }),
    ],
  });
}
