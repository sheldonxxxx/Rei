import type { Extension } from "@earendil-works/pi-durable";
import { defineExtension, section } from "@earendil-works/pi-durable";
import { obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { AppStore, SessionRow } from "../store/store.ts";
import { MODEL_AND_SCRIPTS, MODEL_ONLY } from "./callers.ts";
import { policyTool, type ToolCatalog, type ToolPolicy } from "./policy-ext.ts";
import { type ChildSession, shownChildren } from "./session-list.ts";
import { steadyText } from "./steady-section.ts";

type ToolText = { output: { type: "text"; text: string }[]; isError?: true };
const ok = (text: string): ToolText => ({ output: [{ type: "text", text }] });
const fail = (text: string): ToolText => ({ isError: true, output: [{ type: "text", text }] });

/** What the session tools ask of the control plane (the Pi adapter implements it). Results are text for the model. */
export interface SessionHost {
  startSession(input: {
    caller: SessionRow;
    callId: string;
    brief: string;
    title?: string;
    agent?: string;
    /** "recent": the last messages of the calling chat go to the worker verbatim after the brief. */
    context?: "recent";
  }): Promise<ToolText>;
  messageSession(input: { caller: SessionRow; callId: string; sessionId: string; text: string }): Promise<ToolText>;
  cancelSession(input: { caller: SessionRow; sessionId: string }): Promise<ToolText>;
  listSessions(caller: SessionRow): ToolText;
}

/** The host is wired after the tree manager exists. */
export interface SessionHostRef {
  current: SessionHost | undefined;
}

const FRONT_DESK =
  "- You have no tools for doing work: no web, files, commands, browser, connectors, code, images or skills. Answer directly only what the conversation, memory, Knowledge, the Library and past chats already hold, and handle reminders and schedules with the trigger tools.\n" +
  "- Anything else (looking something up, reading a page or file, coding, using a connector or the browser, making an image or a document, following a skill) goes to a worker. Call start_session at once with a self-contained brief: the goal, every constraint and preference the user gave, the links involved and what a finished result looks like. Files the user attached and skills they picked on this message go to a worker using your agent with the brief. When the request relies on what was said earlier, also pass context 'recent' so the worker reads the last messages of this chat. Do not ask the user to wait while you plan; the worker plans.";
const STEER_WORKER =
  "- Treat a follow-up that changes an existing assignment or answers its question as an update to the same worker. Use message_session with the changed constraints in the user's own words where practical. Acknowledge admission briefly and say whether the update is queued. Answer unrelated questions here while workers run. If the target is unclear and multiple assignments fit, ask which task the user means before sending anything. Use list_sessions to check status and cancel_session for explicit cancellation.";
const DELEGATION_REPORT_LINES = [
  "Reports arrive as messages that start with [Session report]. Use the assignment and its newest instructions to decide what to tell the user. Your reply is the main result they see:",
  "- Always make your briefing self-contained. If the worker's result was too long to include inline, read it with read_chat first so you can brief the user accurately. For a short answer, give it directly in a sentence or two, as if you had looked it up yourself. For a longer result, summarize the key findings, conclusions, and anything actionable for the user's request (and mention that the full output is in the session if they want to inspect it); do not paste the whole raw result or tell them to go read the session instead.",
  "- If the worker needs a decision, ask its focused question in this chat. Explain an actionable failure briefly. Add detail to connect the outcome to the original request or explain gaps.",
  "- Call dismiss_event when nothing in the result is worth the user's attention (for example a routine check that found no change, or the user cancelled or replaced the request): the notice stays and you stay silent.",
];
const HANDOFF =
  "- After starting a worker, acknowledge the handoff in one sentence and end the turn. The worker reports back here automatically when it finishes the latest update or hits a blocker.";

export const DELEGATION_NOTE = [
  "In this home chat, you are the user's front desk: you talk with them, remember, and hand all work to worker sessions acting as your own background assistants.",
  FRONT_DESK,
  HANDOFF,
  STEER_WORKER,
  "- Workers using your agent share your sandbox workspace; a worker using another agent uses that agent's workspace, so include the context it needs in the brief. Choose another agent only when its description makes it a clearly better fit.",
  ...DELEGATION_REPORT_LINES,
].join("\n");

export const DELEGATION_OWN_NOTE = [
  "In this home chat, you are the user's front desk: you talk with them, remember, and hand all work to worker sessions using your own agent, acting as your own background assistants.",
  FRONT_DESK,
  HANDOFF,
  STEER_WORKER,
  "- Workers share your sandbox workspace, so include the context it needs in the brief.",
  ...DELEGATION_REPORT_LINES,
].join("\n");

/** Kept separate from the session-management extension, which only home conversations select. */
export function createSessionRoleExtension(treeId: string, store: AppStore): Extension {
  return defineExtension({
    name: "session_context",
    sections: [
      section("session_role", (input) => {
        const caller = store.sessions.sessionByConversation(treeId, String(input.conversationId));
        if (!caller) return undefined;
        if (caller.origin === "home")
          return "This is your home chat — the user's front desk. You keep the conversation going and hand every piece of work to worker sessions, your own background assistants; the user is not expected to monitor them. When a worker result ([Session report]) or trigger result ([Trigger result]) arrives, brief the user directly with the key findings and outcomes instead of assuming they will read every session result by themselves (or call dismiss_event if nothing warrants their attention). Lines tagged [Reminder already shown to user: ...] were already delivered directly to the user at their timestamp — treat them as past context only and do not re-announce them unless the user asks.";
        // A fork of a worker remains a worker even though its origin is now 'fork'.
        if (caller.origin === "spawned" || caller.depth > 0)
          return "This is a worker session. Complete the assigned brief yourself using your tools. Do not delegate to another session. Your final answer is the result. Apply later instructions from Home to the original brief, and let the newest instruction take precedence where they conflict. Return the complete updated result with any remaining limitations. If you need user input to continue, state the focused question for Home to relay.";
        return "Complete the task yourself in this chat using your tools. Session delegation is available only in your agent's home chat.";
      }),
    ],
  });
}

const STATUS_WORD: Record<string, string> = {
  running: "running",
  completed: "completed",
  failed: "failed",
  cancelled: "cancelled",
  idle: "idle",
  waiting_for_user: "waiting for you",
};
export const statusWord = (status: string): string => STATUS_WORD[status] ?? status;

/**
 * The session tools and prompt sections, built for one tree: the closure knows the tree id, and a call resolves its
 * session from (tree id, Pi conversation id), since conversation ids are only unique within one tree file.
 */
export function createSessionExtension(
  treeId: string,
  store: AppStore,
  hostRef: SessionHostRef,
  catalog: ToolCatalog,
): Extension {
  const internal = (
    actionClass: "read_internal" | "write_internal",
    operation: string,
    summary: ToolPolicy["summary"],
  ): ToolPolicy => ({ actionClass, connector: "sessions", operation, summary });
  const callerOf = (conversationId: unknown): SessionRow | undefined =>
    store.sessions.sessionByConversation(treeId, String(conversationId));
  const withCaller = async (
    conversationId: unknown,
    run: (caller: SessionRow, host: SessionHost) => ToolText | Promise<ToolText>,
  ): Promise<ToolText> => {
    const host = hostRef.current;
    const caller = callerOf(conversationId);
    if (!host || !caller) return fail("This session is no longer available, so sessions cannot be managed from it.");
    if (caller.origin !== "home")
      return fail("Only an agent's home chat can manage worker sessions. Complete the task here yourself.");
    try {
      return await run(caller, host);
    } catch (error) {
      return fail(error instanceof Error && error.message ? error.message : "The session could not be managed.");
    }
  };

  const startSession = policyTool(
    catalog,
    internal(
      "write_internal",
      "session.start",
      (a: { brief: string }) => `Start a session: ${titleFromBrief(a.brief)}`,
    ),
    {
      name: "start_session",
      callers: MODEL_ONLY,
      description:
        "Start a separate session that works on a task in the background and reports back to this chat when it finishes. Home has no tools for doing work, so every task goes here; it returns at once. Give a self-contained brief: the session cannot see this chat.",
      parameters: obj({
        brief: str({ description: "What the session should do, with all the context it needs." }),
        title: opt(str({ description: "A short title. Default: the first line of the brief." })),
        agent: opt(str({ description: "Agent id or name to run it. Default: your own agent." })),
        context: opt(
          oneOf(["recent"], {
            description:
              '"recent": also give the session the last messages of this chat, verbatim. Use it when the request relies on what was said earlier.',
          }),
        ),
      }),
      // Safe to run again after a crash because the spawn key (this session + this call id) makes it start one session at most.
      replay: "safe",
      execute: (args, api) =>
        withCaller(api.conversationId, (caller, host) =>
          host.startSession({
            caller,
            callId: api.callId,
            brief: args.brief,
            ...(args.title !== undefined ? { title: args.title } : {}),
            ...(args.agent !== undefined ? { agent: args.agent } : {}),
            ...(args.context !== undefined ? { context: args.context } : {}),
          }),
        ),
    },
  );

  const messageSession = policyTool(
    catalog,
    internal("write_internal", "session.message", (a: { session_id: string }) => `Message session ${a.session_id}`),
    {
      name: "message_session",
      callers: MODEL_ONLY,
      description:
        "Send a message to a session you started. If it is running, your message steers it after its current tool round. It reports back when it finishes.",
      parameters: obj({ session_id: str(), text: str() }),
      replay: "safe",
      execute: (args, api) =>
        withCaller(api.conversationId, (caller, host) =>
          host.messageSession({ caller, callId: api.callId, sessionId: args.session_id, text: args.text }),
        ),
    },
  );

  const cancelSession = policyTool(
    catalog,
    internal("write_internal", "session.cancel", (a: { session_id: string }) => `Cancel session ${a.session_id}`),
    {
      name: "cancel_session",
      callers: MODEL_ONLY,
      description: "Stop the work a session you started is doing.",
      parameters: obj({ session_id: str() }),
      replay: "safe",
      execute: (args, api) =>
        withCaller(api.conversationId, (caller, host) => host.cancelSession({ caller, sessionId: args.session_id })),
    },
  );

  const listSessions = policyTool(
    catalog,
    internal("read_internal", "session.list", () => "List your sessions"),
    {
      name: "list_sessions",
      callers: MODEL_AND_SCRIPTS,
      description: "List the sessions you started: id, title, status and the summary of the last report.",
      parameters: obj({}),
      replay: "safe",
      execute: (_args, api) => withCaller(api.conversationId, (caller, host) => host.listSessions(caller)),
    },
  );

  return defineExtension({
    name: "sessions",
    namespace: { name: "sessions", description: "Sessions you started, and chats you can read." },
    tools: [startSession, messageSession, cancelSession, listSessions],
    sections: [
      section("delegation", (input) => {
        const caller = callerOf(input.conversationId);
        if (caller?.origin !== "home") return undefined;
        return store.agents.agentCapabilities(caller.agent_id).delegation === "own"
          ? DELEGATION_OWN_NOTE
          : DELEGATION_NOTE;
      }),
      // The sessions this one started, so "the hotel session" can be resolved without a tool call.
      section("sessions", (input) => {
        try {
          const caller = callerOf(input.conversationId);
          if (!caller) return undefined;
          return sessionsText(
            store.sessions.childrenOf(caller.id).map((child) => ({
              ...child,
              homeMessageId: store.workerAssignment(child.id)?.home_message_id ?? null,
            })),
            caller.origin === "home",
          );
        } catch {
          return undefined;
        }
      }),
    ],
  });
}

/** The home chat's `dismiss_event`, for session and trigger results. */
export function createHomeEventsExtension(treeId: string, store: AppStore, catalog: ToolCatalog): Extension {
  const callerOf = (conversationId: unknown): SessionRow | undefined =>
    store.sessions.sessionByConversation(treeId, String(conversationId));
  const dismissEvent = policyTool(
    catalog,
    {
      actionClass: "write_internal",
      connector: "sessions",
      operation: "event.dismiss",
      summary: () => "Keep a background event silent",
    },
    {
      name: "dismiss_event",
      callers: MODEL_ONLY,
      description:
        "Choose not to send the user a message for the current background event, because nothing in it is worth their attention. Only for a home-chat turn started by a session or trigger result. No notification or reply is published, even if you produce final text afterward. Does not dismiss direct user messages.",
      parameters: obj({}),
      replay: "safe",
      execute: async (_args, api) => {
        const caller = callerOf(api.conversationId);
        if (caller?.origin !== "home") return fail("Only the home assistant can dismiss background events.");
        const run = store.runningRun(caller.id);
        if (!run) return fail("There is no running event.");
        try {
          await store.dismissEvent(caller.id, run.id);
          return ok("Event dismissed. Finish this turn; no reply or notification will be published.");
        } catch (error) {
          return fail(error instanceof Error ? error.message : "Could not dismiss this event.");
        }
      },
    },
  );
  return defineExtension({
    name: "home_events",
    namespace: { name: "sessions", description: "Sessions you started, and chats you can read." },
    tools: [dismissEvent],
  });
}

/**
 * The sessions a chat started, newest first: every unfinished one and the latest finished ones. A home chat always
 * shows the section (a placeholder before its first session) so the first one is a small patch, not a prompt re-send.
 */
export function sessionsText(
  children: readonly (ChildSession & { homeMessageId?: string | null })[],
  home: boolean,
): string | undefined {
  const { shown, hidden } = shownChildren(children);
  if (shown.length === 0) return home ? steadyText(undefined, "No sessions started yet.") : undefined;
  return [
    "Sessions you started, newest first (id, title, status):",
    ...shown.map(
      (c) =>
        `- ${c.id} "${c.title}" ${statusWord(c.status)}${c.homeMessageId ? ` (started for Home message ${c.homeMessageId})` : ""}`,
    ),
    ...(hidden > 0 ? [`(${hidden} older finished sessions not shown; use list_sessions.)`] : []),
  ].join("\n");
}

/** The title a spawned session gets when the model gave none: the brief's first line, at most 60 characters. */
export function titleFromBrief(brief: string): string {
  const line =
    brief
      .split("\n")
      .map((l) => l.replace(/\s+/g, " ").trim())
      .find((l) => l !== "") ?? "";
  return line.length > 60 ? `${line.slice(0, 59).trimEnd()}…` : line || "Session";
}
