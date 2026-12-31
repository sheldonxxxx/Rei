import type { Agent, DecideApprovalRequest, EndTakeoverRequest, Message, MessageContext, Session } from "@rei/protocol";
import { useCallback, useMemo, useState } from "react";
import type { Api } from "../api/client.ts";
import { describeError } from "../api/client.ts";
import { newId } from "../lib/id.ts";
import { continuable, isRunning, type PendingMessage } from "../state/session.ts";
import { useSessionStream } from "../stream/hooks.ts";
import type { DecideGroupFn } from "./ApprovalGroupCard.tsx";
import { AvatarPicker } from "./AvatarPicker.tsx";
import { FloatingAssistant } from "./FloatingAssistant.tsx";

export interface SpaceFloatingChatProps {
  api: Api;
  spaceId: string;
  spaceTitle: string;
  pairedSessionId: string | null;
  agent: Agent | undefined;
  createdAt: number;
  updatedAt: number;
  onUnauthorized: () => void;
  onNavigateSession: (sessionId: string | null) => void;
  onSessionCreated: (sessionId: string, agentId: string) => void;
}

function placeholderSession(id: string, agentId: string, title: string, createdAt: number, updatedAt: number): Session {
  return {
    id,
    agentId,
    origin: "user",
    pinned: false,
    title,
    status: "idle",
    preview: "",
    parentSessionId: null,
    forkedFrom: null,
    depth: 0,
    profile: "standard",
    taint: [],
    pendingApprovals: 0,
    unread: 0,
    browser: null,
    createdAt,
    updatedAt,
  };
}

/** Floating chat widget paired with a Space, matching the browser-view FloatingAssistant UX. */
export function SpaceFloatingChat(props: SpaceFloatingChatProps) {
  const [lookOpen, setLookOpen] = useState(false);

  return (
    <>
      {props.pairedSessionId ? (
        <LiveSpaceFloatingChat
          {...props}
          pairedSessionId={props.pairedSessionId}
          onChangeLook={() => setLookOpen(true)}
        />
      ) : (
        <IdleSpaceFloatingChat {...props} onChangeLook={() => setLookOpen(true)} />
      )}
      {lookOpen && props.agent && (
        <AvatarPicker agent={props.agent} api={props.api} onClose={() => setLookOpen(false)} />
      )}
    </>
  );
}

function IdleSpaceFloatingChat({
  api,
  spaceId,
  spaceTitle,
  agent,
  createdAt,
  updatedAt,
  onNavigateSession,
  onSessionCreated,
  onChangeLook,
}: SpaceFloatingChatProps & { onChangeLook: () => void }) {
  const [booting, setBooting] = useState(false);
  const [failed, setFailed] = useState<PendingMessage | undefined>(undefined);

  const session = useMemo(
    () => placeholderSession(spaceId, agent?.id ?? "", spaceTitle, createdAt, updatedAt),
    [spaceId, agent?.id, spaceTitle, createdAt, updatedAt],
  );

  async function startAndSend(text: string, context?: MessageContext, retryRequestId?: string) {
    const reqId = retryRequestId ?? newId();
    setBooting(true);
    setFailed(undefined);
    try {
      const ensured = await api.ensureSpacePairedSession(spaceId, agent ? { agentId: agent.id } : {});
      if (context) await api.sendMessage(ensured.sessionId, reqId, text, context);
      else await api.sendMessage(ensured.sessionId, reqId, text);
      onSessionCreated(ensured.sessionId, ensured.agentId);
    } catch (e) {
      setFailed({
        requestId: reqId,
        text,
        ...context,
        createdAt: Date.now(),
        sending: false,
        error: `Not sent. ${describeError(e)}`,
      });
    } finally {
      setBooting(false);
    }
  }

  return (
    <FloatingAssistant
      agent={agent}
      session={session}
      messages={[]}
      running={booting}
      stopping={false}
      onSend={(text, context) => void startAndSend(text, context)}
      onStop={() => {}}
      onDecide={async () => {
        throw new Error("No pending approval.");
      }}
      onEndTakeover={async () => {
        throw new Error("No pending takeover.");
      }}
      onTakeOver={() => onNavigateSession(null)}
      onChangeLook={onChangeLook}
      failed={failed}
      onRetry={(p) => void startAndSend(p.text, p, p.requestId)}
    />
  );
}

function LiveSpaceFloatingChat({
  api,
  pairedSessionId,
  spaceTitle,
  agent,
  createdAt,
  updatedAt,
  onUnauthorized,
  onNavigateSession,
  onChangeLook,
}: Omit<SpaceFloatingChatProps, "pairedSessionId"> & {
  pairedSessionId: string;
  onChangeLook: () => void;
}) {
  const { state, dispatch, loadEarlier, loadingEarlier } = useSessionStream(api, pairedSessionId, onUnauthorized);
  const [stopping, setStopping] = useState(false);

  const session = useMemo(
    () => state.session ?? placeholderSession(pairedSessionId, agent?.id ?? "", spaceTitle, createdAt, updatedAt),
    [state.session, pairedSessionId, agent?.id, spaceTitle, createdAt, updatedAt],
  );

  const messages = useMemo<Message[]>(() => state.messages.filter((m) => !m.internal), [state.messages]);

  const failed = useMemo(() => state.pending.find((p) => !p.sending && p.error) ?? undefined, [state.pending]);

  const sendOnce = useCallback(
    (requestId: string, text: string, context?: MessageContext) => {
      const req = context
        ? api.sendMessage(pairedSessionId, requestId, text, context)
        : api.sendMessage(pairedSessionId, requestId, text);
      req.then(
        (r) => dispatch({ type: "local.sent", requestId, messageId: r.messageId }),
        (e) => dispatch({ type: "local.failed", requestId, error: `Not sent. ${describeError(e)}` }),
      );
    },
    [api, pairedSessionId, dispatch],
  );

  const send = (text: string, context?: MessageContext) => {
    const requestId = newId();
    dispatch({ type: "local.add", requestId, text, now: Date.now(), ...context });
    sendOnce(requestId, text, context);
  };

  const retry = (p: PendingMessage) => {
    dispatch({ type: "local.retry", requestId: p.requestId });
    sendOnce(p.requestId, p.text, p);
  };

  const stop = async () => {
    setStopping(true);
    try {
      await api.cancel(pairedSessionId);
    } finally {
      setStopping(false);
    }
  };

  const canSteer = session.origin !== "spawned" && session.origin !== "trigger";
  const steerMessage = useCallback(
    async (messageId: string) => {
      await api.steerMessage(pairedSessionId, { messageId });
    },
    [api, pairedSessionId],
  );

  const decide = useCallback(
    (approvalId: string, req: DecideApprovalRequest) => api.decideApproval(approvalId, req).then((r) => r.approval),
    [api],
  );

  const decideGroup = useCallback<DecideGroupFn>(
    (id, req) => api.decideApprovalGroup(id, req).then((r) => r.approvals),
    [api],
  );

  const endTakeover = useCallback(
    (takeoverId: string, req: EndTakeoverRequest) => api.endTakeover(takeoverId, req).then((r) => r.takeover),
    [api],
  );

  const failure = continuable(state);
  const effectiveFailed =
    failed ??
    (failure && !messages.some((m) => m.runId === failure.runId && m.status === "error")
      ? {
          requestId: failure.runId ?? "run_failed",
          text: "",
          createdAt: Date.now(),
          sending: false,
          error: failure.error.message || "Something went wrong.",
        }
      : undefined);

  return (
    <FloatingAssistant
      agent={agent}
      session={session}
      messages={messages}
      earlierCursor={state.before}
      loadingEarlier={loadingEarlier}
      onLoadEarlier={loadEarlier}
      running={isRunning(state)}
      stopping={stopping}
      onSend={send}
      onSteer={canSteer ? steerMessage : undefined}
      onStop={() => void stop()}
      onDecide={decide}
      onDecideGroup={decideGroup}
      onEndTakeover={endTakeover}
      onTakeOver={() => onNavigateSession(pairedSessionId)}
      onChangeLook={onChangeLook}
      failed={effectiveFailed}
      onRetry={effectiveFailed?.text ? retry : undefined}
    />
  );
}
