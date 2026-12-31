import type {
  Agent,
  DecideApprovalRequest,
  EndTakeoverRequest,
  LocationRequest,
  Message,
  MessageContext,
  MessageReference,
  ProfileName,
  ResolveLocationRequest,
  RunTrace,
  SendWhenBusy,
  Session,
} from "@rei/protocol";
import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/primitives/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/primitives/dropdown-menu.tsx";
import type { Api } from "../api/client.ts";
import { describeError, describeErrorInfo } from "../api/client.ts";
import { isScriptStep, parkedCalls } from "../lib/activity.ts";
import { approvalGroups, placeApprovalCards, wholeReplies } from "../lib/approvals.ts";
import { appendToComposerDraft } from "../lib/composerDraft.ts";
import { branchesOf, childrenOf, isUnfinished } from "../lib/family.ts";
import { useFullMode } from "../lib/fullMode.tsx";
import { newId } from "../lib/id.ts";
import { groupMessages } from "../lib/memory.ts";
import { MotionRegion, prefersReducedMotion, useRegionLive } from "../lib/motion.tsx";
import { approvalOutcomes, isSimpleNoise, quietRunIds } from "../lib/quiet.ts";
import { useReadMarker } from "../lib/readMarker.ts";
import { sessionHref, triggerHref, useLocation } from "../lib/route.ts";
import { nestedLiveCalls, scriptCards } from "../lib/script.ts";
import { captureScrollAnchor, restoreScrollAnchor, type ScrollAnchor } from "../lib/scrollAnchor.ts";
import { type KnowledgeQuickViewTarget, useChatPanels } from "../lib/sidePanels.ts";
import { useNow } from "../lib/useNow.ts";
import { useTrace } from "../lib/useTrace.ts";
import type { PendingMessage } from "../state/session.ts";
import { continuable, isRunning } from "../state/session.ts";
import { useSessionStream } from "../stream/hooks.ts";
import { ApprovalGroupCard, type DecideGroupFn } from "./ApprovalGroupCard.tsx";
import { Avatar } from "./Avatar.tsx";
import { AvatarPicker } from "./AvatarPicker.tsx";
import { BackButton } from "./BackButton.tsx";
import { BrowserPanel } from "./BrowserPanel.tsx";
import { Composer, type ComposerHandle } from "./Composer.tsx";
import { ComposerSettings } from "./ComposerSettings.tsx";
import { ConnectionBadge } from "./ConnectionBadge.tsx";
import { DeleteDialog } from "./DeleteDialog.tsx";
import { ConfirmDialog } from "./dialogParts.tsx";
import { ErrorBoundary } from "./ErrorBoundary.tsx";
import { FloatingAssistant } from "./FloatingAssistant.tsx";
import { AgentSettingsDialog } from "./full/AgentSettingsDialog.tsx";
import type { ForkAt } from "./full/ForkDialog.tsx";
import { ForkDialog } from "./full/ForkDialog.tsx";
import { Inspector } from "./full/Inspector.tsx";
import { Icon } from "./Icon.tsx";
import { IconButton } from "./IconButton.tsx";
import { InlineAlert } from "./InlineAlert.tsx";
import { KnowledgeQuickView } from "./KnowledgeQuickView.tsx";
import { LocationRequestCard } from "./LocationRequestCard.tsx";
import type { UndoChangeFn } from "./MemoryCards.tsx";
import { MemoryChipRow } from "./MemoryCards.tsx";
import type { FullHandlers, MemoryHandlers } from "./MessageItem.tsx";
import { MessageItem, PendingItem, PlainMessageItem } from "./MessageItem.tsx";
import { PermissionsDialog } from "./PermissionsDialog.tsx";
import { SessionsPanel } from "./SessionsPanel.tsx";
import type { SurfaceContextValue } from "./surface/context.tsx";
import { SurfaceContext } from "./surface/context.tsx";
import { Tip } from "./Tip.tsx";
import { ToolActivity } from "./ToolActivity.tsx";
import { workspaceSummary } from "./WorkspaceChip.tsx";
import { WorkspaceHeader } from "./WorkspaceHeader.tsx";

interface Props {
  api: Api;
  sessionId: string;
  agents: Agent[];
  /** The default agent can't be deleted, so its home chat doesn't offer to delete it. */
  defaultAgentId?: string | undefined;
  /** The global stream is ready and does not list this session. */
  missing: boolean;
  onBack: () => void;
  /** Every session the global stream knows, or undefined until it has loaded. Used for links to related chats and the sessions panel. */
  sessions?: Session[] | undefined;
  /** Open another chat (null: the list). */
  onNavigate?: (sessionId: string | null) => void;
  /** The server removed this chat (its stream said so). */
  onRemoved?: (sessionId: string) => void;
  /** This client is about to delete (`true`) or failed to delete (`false`) the chat, so its removal isn't announced as news. */
  onLocalDelete?: (sessionId: string, deleting: boolean) => void;
  /** Shown in the header on small screens, where the sidebar is hidden. */
  onNewChat?: () => void;
  /** The agent just opened this chat's browser window; the chat has already opened the panel. */
  onBrowserStarted?: (() => void) | undefined;
  onUnauthorized: () => void;
  /** Open the chat at this message: scroll to it and highlight it briefly (a link from the Memory page). */
  focusMessageId?: string | null | undefined;
  /** Rises whenever any Knowledge page changes on the server. */
  knowledgeRev?: number | undefined;
  /** Called synchronously when the Knowledge quick-view panel opens or closes. */
  onKnowledgeOpenChange?: ((open: boolean) => void) | undefined;
  /** Pending device location requests for this session (from the global stream). */
  locationRequests?: LocationRequest[] | undefined;
}

const BOTTOM_SLACK = 80;
const TOP_LOAD_THRESHOLD = 320;
/** How long a smooth scroll to a new row is left alone (the browser's own glide is about this long). */
const EASE_MS = 400;
/** The longest a chat that is still loading stays hidden before it shows whatever it has. */
const OPEN_HOLD_MS = 1200;
const FLASH_MS = 2400;
/** How many earlier pages a jump to an older message loads before it gives up. */
const JUMP_PAGES = 25;

function liveStatus(messages: Message[]): string {
  const last = messages[messages.length - 1];
  if (last?.internal) return "";
  if (last?.role === "report") return "Assistant is reviewing a background result";
  if (last?.role === "approval" && last.approval?.status === "pending")
    return `Approval needed: ${last.approval.summary}`;
  if (last?.role === "takeover" && last.takeover?.status === "pending")
    return `The assistant needs you in the browser${last.takeover.reason ? `: ${last.takeover.reason}` : ""}`;
  if (last?.role === "notice") return last.text;
  if (last?.role === "trigger" && last.trigger)
    return last.runId
      ? "Assistant is reviewing a background result"
      : `${last.trigger.triggerName}: ${last.trigger.text}`;
  if (last?.role === "memory" && last.memory?.change)
    return `Memory updated: ${last.memory.change.after ?? last.memory.change.before ?? ""}`;
  if (!last || last.role !== "assistant") return "";
  switch (last.status) {
    case "streaming":
      return "Assistant is replying";
    case "complete":
      return "Reply complete";
    case "aborted":
      return "Reply stopped";
    case "error":
      return `Reply failed. ${last.error ? describeErrorInfo(last.error, "") : ""}`;
    default:
      return "";
  }
}

export function ChatView({
  api,
  sessionId,
  agents,
  defaultAgentId,
  missing,
  onBack,
  sessions,
  onNavigate,
  onRemoved,
  onLocalDelete,
  onNewChat,
  onBrowserStarted,
  onUnauthorized,
  focusMessageId,
  knowledgeRev,
  onKnowledgeOpenChange,
  locationRequests,
}: Props) {
  const { state, dispatch, status, loadEarlier, loadingEarlier } = useSessionStream(api, sessionId, onUnauthorized);
  const [continuing, setContinuing] = useState(false);
  // Keeps the reader's place when older messages or activity are put above what they are reading.
  const scrollAnchorRef = useRef<ScrollAnchor | null>(null);
  const topSentinel = useRef<HTMLLIElement>(null);
  const [stopping, setStopping] = useState(false);
  const composer = useRef<ComposerHandle>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [jumpTarget, setJumpTarget] = useState<string | null>(null);
  const jumpPages = useRef(0);
  const scroller = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const resumeOnCollapse = useRef(false);
  const [showJump, setShowJump] = useState(false);
  const forceScroll = useRef(false);
  // How many rows and which tail item the transcript had at the last follow, so prepending history never glides.
  const rowCount = useRef(0);
  const lastTailKey = useRef<string | null>(null);
  // While a new row glides into view, content growth must not cut the glide short with a snap.
  const easingUntil = useRef(0);
  // Set while the chat is opening (and the first page of its history is still landing): follow instantly, no glide.
  const opening = useRef(true);
  const [lookOpen, setLookOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [confirmAgentDelete, setConfirmAgentDelete] = useState(false);
  const [agentDeleting, setAgentDeleting] = useState(false);
  const [agentDeleteError, setAgentDeleteError] = useState<string | null>(null);
  const { full } = useFullMode();
  const [forkAt, setForkAt] = useState<ForkAt | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const inspectId = useId();
  const [permsOpen, setPermsOpen] = useState(false);
  const [savingPerms, setSavingPerms] = useState(false);
  const [permsError, setPermsError] = useState<string | null>(null);
  const profileBtn = useRef<HTMLButtonElement>(null);
  const optionsBtn = useRef<HTMLButtonElement>(null);
  // What the "Chat options" menu chose: run once the menu has closed and handed focus back to its button, so a dialog that
  // opens then remembers that button and gives focus back to it.
  const menuPick = useRef<(() => void) | null>(null);
  const browserId = useId();
  const panelId = useId();
  const knowledgeId = useId();
  const unfinishedId = useId();

  const removedCb = useRef(onRemoved);
  removedCb.current = onRemoved;
  useEffect(() => {
    if (state.removed) removedCb.current?.(sessionId);
  }, [state.removed, sessionId]);

  const session = state.session;
  // One owner for the side panels: exclusivity, takeover intent, wide/phone layout and focus return (lib/sidePanels.ts).
  const panels = useChatPanels({ hasSession: !!session, full });
  const {
    browserOpen,
    browserAutoStart,
    browserLayout,
    focusView,
    inspect,
    openInspector,
    closeInspector,
    closeBrowser,
    toggleExpanded,
    wide,
  } = panels;
  const knowledgeOpenCb = useRef(onKnowledgeOpenChange);
  knowledgeOpenCb.current = onKnowledgeOpenChange;
  const openKnowledge = useCallback(
    (pageId: string, anchor: string | null = null) => {
      panels.openKnowledge(pageId, anchor);
      knowledgeOpenCb.current?.(true);
    },
    [panels.openKnowledge],
  );
  const closeKnowledge = useCallback(() => {
    panels.closeKnowledge();
    knowledgeOpenCb.current?.(false);
  }, [panels.closeKnowledge]);
  useLayoutEffect(() => {
    knowledgeOpenCb.current?.(!!panels.knowledge);
  }, [panels.knowledge]);
  useEffect(() => () => knowledgeOpenCb.current?.(false), []);

  const [keptKnowledge, setKeptKnowledge] = useState<KnowledgeQuickViewTarget | null>(null);
  if (panels.knowledge && keptKnowledge !== panels.knowledge) setKeptKnowledge(panels.knowledge);
  const canAnimateClose = wide && !prefersReducedMotion() && panels.side.kind === "none";
  const shownKnowledge = panels.knowledge ?? (canAnimateClose ? keptKnowledge : null);
  const knowledgeClosing = !panels.knowledge && shownKnowledge !== null;
  useLayoutEffect(() => {
    if (!panels.knowledge && keptKnowledge && !canAnimateClose) setKeptKnowledge(null);
  }, [panels.knowledge, keptKnowledge, canAnimateClose]);
  // When the agent starts the browser while you watch this chat, show it and give it the room. A window that already
  // existed when the chat loaded is left as you had it.
  const hasBrowser = !!session?.browser;
  const sawBrowser = useRef<boolean | null>(null);
  const showBrowser = panels.showBrowser;
  const browserStartedCb = useRef(onBrowserStarted);
  browserStartedCb.current = onBrowserStarted;
  useEffect(() => {
    if (!session) return;
    const before = sawBrowser.current;
    sawBrowser.current = hasBrowser;
    if (before === false && hasBrowser) {
      showBrowser();
      browserStartedCb.current?.();
    }
  }, [session, hasBrowser, showBrowser]);
  const agent = agents.find((a) => a.id === session?.agentId);
  const running = isRunning(state);
  const emptyTranscript = state.ready && state.messages.length === 0 && state.pending.length === 0;
  // A compaction marker summarizes model context. Restore the transcript pages behind it on open.
  const compacted = state.messages.some((message) => message.role === "compaction");
  const [historyLoadFailed, setHistoryLoadFailed] = useState(false);
  const manualHistoryCursor = compacted && !historyLoadFailed ? null : state.before;
  const requestedHistory = useRef<{ sessionId: string; cursor: string } | null>(null);

  // What a message sent while a reply runs does by default (Settings > Behavior); read again after any route change, so
  // coming back from Settings applies a change.
  const route = useLocation();
  const [whenBusy, setWhenBusy] = useState<SendWhenBusy>("steer");
  // biome-ignore lint/correctness/useExhaustiveDependencies: `route` is the trigger: any route change rereads the setting.
  useEffect(() => {
    let live = true;
    api.getBehaviorSettings?.().then(
      (r) => {
        if (live && r.settings.chat) setWhenBusy(r.settings.chat.whenBusy);
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, [api, route]);

  const sendOnce = useCallback(
    (requestId: string, text: string, context?: MessageContext, options?: { whenBusy?: SendWhenBusy }) => {
      api.sendMessage(sessionId, requestId, text, context, options).then(
        (r) => dispatch({ type: "local.sent", requestId, messageId: r.messageId }),
        (e) => dispatch({ type: "local.failed", requestId, error: `Not sent. ${describeError(e)}` }),
      );
    },
    [api, sessionId, dispatch],
  );

  const send = (
    text: string,
    context?: MessageContext,
    draftRequestId?: string,
    options?: { whenBusy?: SendWhenBusy },
  ): void | Promise<void> => {
    const requestId = draftRequestId ?? newId();
    forceScroll.current = true;
    if (context?.selectedSkills?.length) {
      // The server can refuse a chosen skill; wait for its answer so the composer keeps the draft and says why.
      return api.sendMessage(sessionId, requestId, text, context, options).then((r) => {
        dispatch({ type: "local.add", requestId, text, now: Date.now(), ...context, ...options });
        dispatch({ type: "local.sent", requestId, messageId: r.messageId });
      });
    }
    dispatch({ type: "local.add", requestId, text, now: Date.now(), ...context, ...options });
    sendOnce(requestId, text, context, options);
  };
  const compact = useCallback(
    async (instructions: string | undefined, requestId: string) => {
      await api.compact(sessionId, { requestId, ...(instructions ? { instructions } : {}) });
    },
    [api, sessionId],
  );
  const retry = (p: PendingMessage) => {
    dispatch({ type: "local.retry", requestId: p.requestId });
    sendOnce(p.requestId, p.text, p, p.whenBusy ? { whenBusy: p.whenBusy } : undefined); // same requestId: the server de-duplicates
  };
  const discard = (p: PendingMessage) => dispatch({ type: "local.discard", requestId: p.requestId });
  const takeBack = (p: PendingMessage) => {
    if (composer.current?.restoreDraft(p)) discard(p);
  };
  // Text left in the floating card when it goes away joins the chat's draft.
  const keepFloatingText = useCallback(
    (text: string, replyTo: MessageReference | null) => {
      if (composer.current) composer.current.addText(text, replyTo);
      else void appendToComposerDraft(sessionId, text, replyTo).catch(() => {});
    },
    [sessionId],
  );

  async function continueRun() {
    setContinuing(true);
    setActionError(null);
    forceScroll.current = true;
    try {
      await api.continueRun(sessionId);
    } catch (e) {
      setActionError(describeError(e));
    } finally {
      setContinuing(false);
    }
  }

  async function stop() {
    setStopping(true);
    setActionError(null);
    try {
      await api.cancel(sessionId);
    } catch (e) {
      setActionError(describeError(e));
    } finally {
      setStopping(false);
    }
  }

  const branch = useCallback(
    async (messageId: string) => {
      const r = await api.forkSession(sessionId, messageId);
      onNavigate?.(r.session.id);
    },
    [api, sessionId, onNavigate],
  );

  // Edit rewinds this chat to just before the message and sends the text there. The stream brings the replacement view.
  const edit = useCallback(
    async (
      messageId: string,
      text: string,
      mentions?: MessageContext["mentions"],
      selectedSkills?: MessageContext["selectedSkills"],
      clearReplyTo?: boolean,
    ) => {
      forceScroll.current = true;
      try {
        await api.editMessage(sessionId, {
          messageId,
          text,
          ...(mentions ? { mentions } : {}),
          ...(selectedSkills ? { selectedSkills: selectedSkills.map(({ id, version }) => ({ id, version })) } : {}),
          ...(clearReplyTo ? { clearReplyTo: true } : {}),
        });
      } catch (error) {
        forceScroll.current = false;
        throw error;
      }
    },
    [api, sessionId],
  );
  const switchVersion = useCallback(
    async (messageId: string, to: "prev" | "next") => {
      await api.switchVersion(sessionId, { messageId, to });
    },
    [api, sessionId],
  );
  const canSteer = !!session && session.origin !== "spawned" && session.origin !== "trigger";
  const steerMessage = useCallback(
    async (messageId: string) => {
      await api.steerMessage(sessionId, { messageId });
    },
    [api, sessionId],
  );

  const sendAction = useCallback<NonNullable<SurfaceContextValue["sendAction"]>>(
    async (surface, req) => {
      await api.surfaceAction(sessionId, surface.surfaceId, req);
      forceScroll.current = true;
    },
    [api, sessionId],
  );
  const deferWebImages = state.session?.profile === "strict";
  // What messages need to know about the chat's surfaces, as text: it stays the same while a reply streams, so the
  // messages that read it are not redrawn with every new word.
  const surfaceFacts = useMemo(() => {
    const submits = new Set<string>();
    const titles = new Map<string, string>();
    for (const m of state.messages) {
      if (m.role === "user" && m.surfaceAction)
        submits.add(`${m.surfaceAction.surfaceId}\n${m.surfaceAction.componentId}`);
      for (const p of m.parts ?? []) if (p.type === "surface") titles.set(p.surface.surfaceId, p.surface.title);
    }
    return JSON.stringify([[...submits], [...titles]]);
  }, [state.messages]);
  const surfaces = useMemo<SurfaceContextValue>(() => {
    const [submitted, titled] = JSON.parse(surfaceFacts) as [string[], [string, string][]];
    const submits = new Set(submitted);
    const titles = new Map(titled);
    return {
      sendAction,
      submitted: (surfaceId, componentId) => submits.has(`${surfaceId}\n${componentId}`),
      titleOf: (surfaceId) => titles.get(surfaceId),
      deferWebImages,
      ...(full ? { inspect: (surfaceId: string) => openInspector(null, null, surfaceId) } : {}),
    };
  }, [surfaceFacts, sendAction, full, openInspector, deferWebImages]);
  // Surfaces a worker is still updating; the header shows them so a reader scrolled away knows something is moving.
  const liveSurfaces = useMemo(() => {
    const live = new Map<string, string>();
    for (const m of state.messages)
      for (const p of m.parts ?? [])
        if (p.type === "surface" && p.surface.state === "live")
          live.set(p.surface.surfaceId, p.surface.feed?.title ?? p.surface.title);
    return [...live.values()];
  }, [state.messages]);

  // Both modes use step summaries; only Full mode opens execution details in the inspector.
  const traceRev = useMemo(
    () =>
      `${state.messages.map((m) => `${m.id}:${m.status}`).join("|")}#${state.runs.map((r) => `${r.id}:${r.status}`).join("|")}`,
    [state.messages, state.runs],
  );
  const trace = useTrace(api, sessionId, state.ready, traceRev);
  const runThroughput = useMemo(
    () => new Map(trace.runs.map(({ run, totals }) => [run.id, totals.outputTokensPerSecond])),
    [trace.runs],
  );
  // The transcript and its run traces are one region, held shut until both have landed: what arrives with them was already
  // there, while anything a run produces afterwards arrives.
  const regionLive = useRegionLive(sessionId, !state.ready || !trace.loaded);
  // Opening a chat: the transcript, then its step rows, then late sizing (colour, diagrams, images) each move the text.
  // Show it once, settled and pinned to the bottom, fading in; never hold it for more than a moment if a load stalls.
  const [gaveUp, setGaveUp] = useState(false);
  useEffect(() => {
    const t = window.setTimeout(() => setGaveUp(true), OPEN_HOLD_MS);
    return () => window.clearTimeout(t);
  }, []);
  const settling = !regionLive && !gaveUp && !trace.error;
  const stepRuns = useMemo(() => {
    const byAnchor = new Map<string, RunTrace[]>();
    for (const t of [...trace.runs].reverse()) {
      const anchor =
        (t.triggerMessageId && state.messages.some((m) => m.id === t.triggerMessageId)
          ? t.triggerMessageId
          : state.messages.find((m) => m.runId === t.run.id)?.id) ?? null;
      if (anchor) byAnchor.set(anchor, [...(byAnchor.get(anchor) ?? []), t]);
    }
    return byAnchor;
  }, [trace.runs, state.messages]);

  const children = useMemo(
    () => (sessions ? childrenOf(sessions, sessionId).sort(byUnfinishedThenNewest) : []),
    [sessions, sessionId],
  );
  const unfinished = children.filter(isUnfinished).length;
  const hasBranches = sessions ? branchesOf(sessions, sessionId).length > 0 : false;
  const home = session?.origin === "home";
  const canDeleteAgent = home && !!agent && agent.id !== defaultAgentId;

  async function confirmDeletion(withForks: boolean) {
    setDeleting(true);
    setDeleteError(null);
    onLocalDelete?.(sessionId, true);
    try {
      const { homeSessionId } = await api.deleteSession(
        sessionId,
        home ? { withForks, clearHome: true } : { withForks },
      );
      onNavigate?.(homeSessionId ?? null);
    } catch (e) {
      onLocalDelete?.(sessionId, false);
      setDeleteError(describeError(e));
      setDeleting(false);
    }
  }

  async function confirmAgentDeletion() {
    if (!agent) return;
    setAgentDeleting(true);
    setAgentDeleteError(null);
    onLocalDelete?.(sessionId, true);
    try {
      await api.deleteAgent(agent.id);
      onNavigate?.(null);
    } catch (e) {
      onLocalDelete?.(sessionId, false);
      setAgentDeleteError(describeError(e));
      setAgentDeleting(false);
    }
  }
  const cancelAgentDeletion = () => {
    setConfirmAgentDelete(false);
    setAgentDeleteError(null);
  };
  const openPermissions = () => {
    setPermsError(null);
    setPermsOpen(true);
  };
  const closePermissions = () => {
    setPermsOpen(false);
    setPermsError(null);
  };
  async function savePermissions(profile: ProfileName) {
    setSavingPerms(true);
    setPermsError(null);
    try {
      await api.updateSession(sessionId, { profile });
      setPermsOpen(false);
    } catch (e) {
      setPermsError(describeError(e));
    } finally {
      setSavingPerms(false);
    }
  }
  const decide = useCallback(
    (approvalId: string, req: DecideApprovalRequest) => api.decideApproval(approvalId, req).then((r) => r.approval),
    [api],
  );
  const decideGroup = useCallback<DecideGroupFn>(
    (id, req) => api.decideApprovalGroup(id, req).then((result) => result.approvals),
    [api],
  );
  const undoMemory = useCallback<UndoChangeFn>(
    (changeId) => api.undoMemoryChange(changeId).then((r) => r.change),
    [api],
  );
  const memory = useMemo<MemoryHandlers>(
    () => ({
      onUndo: undoMemory,
      agentName: (id) => agents.find((a) => a.id === id)?.name,
    }),
    [undoMemory, agents],
  );
  const cancelDeletion = () => {
    setConfirmDelete(false);
    setDeleteError(null);
  };
  const resolveLocation = useCallback(
    async (requestId: string, body: ResolveLocationRequest) => {
      await api.resolveLocationRequest(sessionId, requestId, body);
    },
    [api, sessionId],
  );
  const endTakeover = useCallback(
    (takeoverId: string, req: EndTakeoverRequest) => api.endTakeover(takeoverId, req).then((r) => r.takeover),
    [api],
  );
  // Newest first, in a ref so a trace reload doesn't redraw every message.
  const traceRuns = useRef(trace.runs);
  traceRuns.current = trace.runs;
  const fullHandlers = useMemo<FullHandlers | undefined>(
    () =>
      full
        ? {
            // A reply that was continued opens at the latest run that wrote it, not at the one that failed.
            onInspect: (runId) =>
              openInspector(
                traceRuns.current.find((t) => t.run.id === runId || t.triggerMessageId === `u:${runId}`)?.run.id ??
                  runId,
              ),
            onFork: (messageId) => setForkAt({ messageId }),
          }
        : undefined,
    [full, openInspector],
  );
  const takeoverPending = session?.browser?.takeover?.status === "pending";
  const openLook = () => setLookOpen(true);
  const closeLook = () => setLookOpen(false);
  const failedSend = state.pending.find((p) => p.error);

  // The read marker every device shares moves once the end of the chat is on screen: at the bottom of the chat, or the
  // floating card open while the browser covers the chat.
  const [floatOpen, setFloatOpen] = useState(false);
  useReadMarker(api, session, state.messages, focusView ? floatOpen : !showJump);

  const captureAnchor = useCallback(() => {
    if (!atBottom.current) scrollAnchorRef.current = captureScrollAnchor(scroller.current, ".msg-list");
  }, []);

  const loadEarlierMessages = useCallback(async () => {
    try {
      await loadEarlier({ beforeCommit: captureAnchor });
      setHistoryLoadFailed(false);
      setActionError(null);
    } catch (error) {
      setHistoryLoadFailed(true);
      setActionError(describeError(error));
    }
  }, [loadEarlier, captureAnchor]);

  const retryEarlier = useCallback(
    async (options?: { beforeCommit?: () => void }) => {
      await loadEarlier(options);
      if (historyLoadFailed) {
        setHistoryLoadFailed(false);
        setActionError(null);
      }
    },
    [loadEarlier, historyLoadFailed],
  );

  const loadOlderTrace = useCallback(() => {
    if (!trace.hasOlder || !trace.loaded || trace.loadingOlder || trace.olderError) return;
    trace.loadOlder({ beforeCommit: captureAnchor });
  }, [trace, captureAnchor]);

  const maybeLoadEarlier = useCallback(() => {
    if (state.before && !loadingEarlier && !historyLoadFailed) {
      void loadEarlierMessages();
      loadOlderTrace();
      return;
    }
    loadOlderTrace();
  }, [state.before, loadingEarlier, historyLoadFailed, loadEarlierMessages, loadOlderTrace]);

  const prevEarlierCount = useRef(state.earlier.length);
  useEffect(() => {
    const count = state.earlier.length;
    const grew = count > prevEarlierCount.current;
    prevEarlierCount.current = count;
    if (grew) loadOlderTrace();
  }, [state.earlier.length, loadOlderTrace]);

  const canObserveEarlier =
    state.ready &&
    !settling &&
    ((Boolean(state.before) && !loadingEarlier && !historyLoadFailed) ||
      (trace.hasOlder && trace.loaded && !trace.loadingOlder && !trace.olderError));

  useEffect(() => {
    const root = scroller.current;
    const sentinel = topSentinel.current;
    if (!canObserveEarlier || !root || !sentinel || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) maybeLoadEarlier();
      },
      { root, rootMargin: "320px 0px 0px 0px" },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [canObserveEarlier, maybeLoadEarlier]);

  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < BOTTOM_SLACK;
    atBottom.current = near;
    if (!near) resumeOnCollapse.current = false;
    setShowJump(!near);
    if (
      state.ready &&
      !opening.current &&
      el.scrollTop <= TOP_LOAD_THRESHOLD &&
      (el.scrollHeight > el.clientHeight || !near)
    ) {
      maybeLoadEarlier();
    }
  };
  const scrollToBottom = () => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  };
  // Expanding a trace pauses bottom-pinning so the summary stays in place and the steps open downward; collapsing
  // resumes pinning if the user did not scroll away and the end comes back into view.
  const onTraceToggle = useCallback((open: boolean) => {
    const el = scroller.current;
    if (open) {
      resumeOnCollapse.current = false;
      atBottom.current = false;
      easingUntil.current = 0;
      return;
    }
    if (!atBottom.current && el) {
      const near = el.scrollHeight - el.scrollTop - el.clientHeight < BOTTOM_SLACK;
      if (near) {
        atBottom.current = true;
        setShowJump(false);
      } else {
        resumeOnCollapse.current = true;
      }
    }
  }, []);

  // Restore the reader's position when older messages or trace activity prepend above the viewport.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs after prepended items commit to the DOM.
  useLayoutEffect(() => {
    const anchor = scrollAnchorRef.current;
    const el = scroller.current;
    if (!anchor || !el) return;
    scrollAnchorRef.current = null;
    if (atBottom.current || forceScroll.current) return;
    restoreScrollAnchor(el, anchor, ".msg-list");
  }, [state.messages, state.before, trace.runs]);

  // Follow new content only if the user was already at the bottom (or just sent something). Settled content eases into
  // place; text still streaming snaps, because a smooth scroll fighting a stream reads as lag. Opening a chat never
  // eases: a transcript that is still arriving page by page must be at its newest message, not gliding down to it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs after the list changed, which is what it follows.
  useLayoutEffect(() => {
    const rows = state.messages.length + state.pending.length;
    const tailKey = state.pending.at(-1)?.requestId ?? state.messages.at(-1)?.id ?? null;
    const arrived = rows > rowCount.current && tailKey !== null && tailKey !== lastTailKey.current;
    rowCount.current = rows;
    lastTailKey.current = tailKey;
    if (!(atBottom.current || forceScroll.current)) return;
    const el = scroller.current;
    if (el) {
      // Only a new row eases in. A reply that merely finished (caret gone, last tweaks) is already in place: gliding then
      // reads as the text drifting after it settled.
      const ease =
        arrived && !opening.current && !running && !prefersReducedMotion() && typeof el.scrollTo === "function";
      if (ease) {
        el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
        easingUntil.current = performance.now() + EASE_MS;
      } else el.scrollTop = el.scrollHeight;
    }
    // Opening lasts until the chat actually has a transcript to follow: an empty first pass must not use it up.
    if (state.ready) opening.current = false;
    forceScroll.current = false;
    resumeOnCollapse.current = false;
    atBottom.current = true;
  }, [state.messages, state.pending, trace.runs, running]);

  useEffect(() => {
    void sessionId;
    atBottom.current = true;
    resumeOnCollapse.current = false;
    opening.current = true;
    scrollAnchorRef.current = null;
    lastTailKey.current = null;
    requestedHistory.current = null;
    prevEarlierCount.current = 0;
    setHistoryLoadFailed(false);
    setJumpTarget(null);
    jumpPages.current = 0;
  }, [sessionId]);

  // Content that grows between renders (a code block coloured on load, a diagram drawn, an image arriving) must not leave
  // the reader's view stranded above the end. The observer fires in the frame the layout changed, before it paints, so
  // the tail is pinned without a visible step. Only while the reader is at the bottom.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the list element appears once the chat has loaded.
  useEffect(() => {
    const el = scroller.current;
    const list = el?.querySelector(".msg-list");
    if (!el || !list || typeof ResizeObserver === "undefined") return;
    let settle = 0;
    const pin = () => {
      if (atBottom.current) {
        el.scrollTop = el.scrollHeight;
        return;
      }
      const near = el.scrollHeight - el.scrollTop - el.clientHeight < BOTTOM_SLACK;
      setShowJump(!near);
      if (near && resumeOnCollapse.current) {
        resumeOnCollapse.current = false;
        atBottom.current = true;
      }
    };
    const observer = new ResizeObserver(() => {
      const left = easingUntil.current - performance.now();
      if (left <= 0) return pin();
      // Re-check once the glide is over, so growth that landed during it is still followed.
      window.clearTimeout(settle);
      settle = window.setTimeout(pin, left + 20);
    });
    observer.observe(list);
    observer.observe(el);
    return () => {
      window.clearTimeout(settle);
      observer.disconnect();
    };
  }, [sessionId, state.ready, missing]);

  // Opened at a message (a link from the Memory page): scroll to it once the chat has loaded, and mark it for a moment. This
  // runs after the follow-the-bottom effect above, so it wins; staying off the bottom keeps the new messages from pulling away.
  const rows = useMemo(() => groupMessages(placeApprovalCards(state.messages)), [state.messages]);
  // Simple mode leaves out the bookkeeping: approvals you gave, memory chips, and the assistant's follow-ups about saving memory.
  const outcomes = useMemo(() => approvalOutcomes(state.messages), [state.messages]);
  const parked = useMemo(() => parkedCalls(state.live), [state.live]);
  const waitingRuns = useMemo(() => {
    const ids = new Set<string>();
    for (const { approval, runId } of state.messages) {
      if (runId && approval?.status === "pending" && (approval.resumesTool || approval.groupId)) ids.add(runId);
    }
    return ids;
  }, [state.messages]);
  const quietRuns = useMemo(
    () => (full ? new Set<string>() : quietRunIds(trace.runs, outcomes, state.messages)),
    [full, trace.runs, outcomes, state.messages],
  );
  const liveCalls = useMemo(() => nestedLiveCalls(state.live), [state.live]);
  // A card a script's call asked for goes under that script's row, in the activity of the run that drew the row.
  const scriptAsks = useMemo(() => {
    const scripts = new Set<string>();
    for (const runs of stepRuns.values())
      for (const t of runs)
        if (!quietRuns.has(t.run.id))
          for (const s of t.steps) if (isScriptStep(s) && s.toolCallId) scripts.add(s.toolCallId);
    return scriptCards(state.messages, scripts);
  }, [stepRuns, quietRuns, state.messages]);
  const underScripts = useMemo(
    () => new Set([...scriptAsks.values()].flatMap((cards) => cards.map((m) => m.id))),
    [scriptAsks],
  );
  const scriptCardList = useMemo(
    () => ({
      byScript: scriptAsks,
      render: (m: Message) => (
        <MessageItem
          message={m}
          onDecide={decide}
          deferWebImages={deferWebImages}
          approvalAgentName={m.approval && agents.find((a) => a.id === m.approval?.agentId)?.name}
        />
      ),
    }),
    [scriptAsks, decide, agents, deferWebImages],
  );
  const shownRows = useMemo(
    () =>
      (full ? rows : rows.filter((g) => g.kind === "message" && !isSimpleNoise(g.message, quietRuns))).filter(
        (g) => g.kind !== "message" || !underScripts.has(g.message.id),
      ),
    [full, rows, quietRuns, underScripts],
  );
  const emptyShown = state.ready && shownRows.length === 0 && state.pending.length === 0;
  useEffect(() => {
    const cursor = state.before;
    if ((!emptyTranscript && !compacted && !emptyShown) || !cursor || loadingEarlier || historyLoadFailed) return;
    const previous = requestedHistory.current;
    if (previous?.sessionId === sessionId && previous.cursor === cursor) return;
    requestedHistory.current = { sessionId, cursor };
    void loadEarlierMessages();
  }, [
    emptyTranscript,
    compacted,
    emptyShown,
    state.before,
    loadingEarlier,
    historyLoadFailed,
    sessionId,
    loadEarlierMessages,
  ]);
  const workerReports = useMemo(() => {
    const byRun = new Map<string, NonNullable<Message["report"]>>();
    for (const m of state.messages) if (m.role === "report" && m.runId && m.report) byRun.set(m.runId, m.report);
    return byRun;
  }, [state.messages]);
  // The floating card draws each reply in one bubble, so a reply cut at its cards goes there whole.
  const floatingMessages = useMemo(
    () =>
      wholeReplies(
        shownRows.flatMap((row) =>
          row.kind === "message" && (full || !home || row.message.role !== "report") ? [row.message] : [],
        ),
      ),
    [shownRows, full, home],
  );
  const groups = useMemo(
    () =>
      approvalGroups(
        rows.flatMap((row) => (row.kind === "message" && row.message.approval ? [row.message.approval] : [])),
      ),
    [rows],
  );
  const failure = continuable(state);
  const failureInTranscript =
    failure?.runId &&
    shownRows.some(
      (row) =>
        row.kind === "message" &&
        row.message.runId === failure.runId &&
        row.message.status === "error" &&
        row.message.error?.message === failure.error.message,
    );
  // What the run is doing that its reply doesn't show yet: a retry after a failed model call, or a summary being made.
  const generationRetry = state.live?.generation?.retry;
  const liveNote =
    state.live?.compaction?.status === "running" ? (
      "Summarizing earlier messages…"
    ) : generationRetry ? (
      <RetryNote
        attempt={generationRetry.attempt}
        {...(generationRetry.at === undefined ? {} : { at: generationRetry.at })}
        {...(generationRetry.from === undefined ? {} : { from: generationRetry.from })}
        gatewayDown={generationRetry.error?.startsWith("gateway_unavailable:") === true}
      />
    ) : state.live?.compaction?.status === "failed" ? (
      "Couldn't summarize earlier messages."
    ) : null;
  const focusHandled = useRef<string | null>(null);
  /** The linked message being looked for in earlier pages: how many were asked for, and whether it was given up. */
  const focusSearch = useRef<{ id: string; pages: number; missed: boolean } | null>(null);
  const flashTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const flashMessageElement = useCallback((el: HTMLElement) => {
    atBottom.current = false;
    setShowJump(true);
    el.scrollIntoView?.({ block: "center" });
    el.setAttribute("data-flash", "true");
    clearTimeout(flashTimer.current);
    flashTimer.current = setTimeout(() => el.removeAttribute("data-flash"), FLASH_MS);
  }, []);
  const findMessageElement = useCallback(
    (messageId: string): HTMLElement | undefined => {
      const row = rows.find((g) =>
        g.kind === "chips" ? g.messages.some((m) => m.id === messageId) : g.message.id === messageId,
      );
      const id = row && (row.kind === "chips" ? row.messages[0]!.id : row.message.id);
      if (!id) return undefined;
      return [...(scroller.current?.querySelectorAll<HTMLElement>(".msg-list > li[data-msg-id]") ?? [])].find(
        (li) => li.dataset.msgId === id,
      );
    },
    [rows],
  );
  const jump = useRef<(messageId: string) => void>(() => {});
  // The handler keeps its identity while the chat changes, so passing it to every message doesn't redraw them all.
  const jumpToMessage = useCallback((messageId: string) => jump.current(messageId), []);
  useLayoutEffect(() => {
    jump.current = (messageId) => {
      setActionError(null);
      const el = findMessageElement(messageId);
      if (el) {
        setJumpTarget(null);
        flashMessageElement(el);
        return;
      }
      if (!state.before) {
        setActionError("Original message isn’t in this version of the chat.");
        return;
      }
      jumpPages.current = 0;
      setJumpTarget(messageId);
    };
  }, [findMessageElement, flashMessageElement, state.before]);
  const useAsDraft = useCallback((message: Message) => void composer.current?.restoreDraft(message), []);
  const handleReply = useCallback((reference: MessageReference) => {
    composer.current?.setReplyTo(reference);
  }, []);
  useLayoutEffect(() => {
    if (!jumpTarget || !state.ready) return;
    const el = findMessageElement(jumpTarget);
    if (el) {
      setJumpTarget(null);
      flashMessageElement(el);
      return;
    }
    if (loadingEarlier) return;
    if (state.before && !historyLoadFailed && jumpPages.current < JUMP_PAGES) {
      jumpPages.current += 1;
      void loadEarlierMessages();
      return;
    }
    setJumpTarget(null);
    setActionError("Original message isn’t in this version of the chat.");
  }, [
    jumpTarget,
    state.ready,
    state.before,
    loadingEarlier,
    historyLoadFailed,
    findMessageElement,
    flashMessageElement,
    loadEarlierMessages,
  ]);
  useLayoutEffect(() => {
    if (!focusMessageId || !state.ready || focusHandled.current === focusMessageId) return;
    const el = findMessageElement(focusMessageId);
    if (el) {
      focusHandled.current = focusMessageId;
      if (focusSearch.current?.missed) setActionError(null);
      focusSearch.current = null;
      flashMessageElement(el);
      return;
    }
    // Loaded, but without a row of its own to scroll to (bookkeeping that Simple mode leaves out).
    if (state.messages.some((m) => m.id === focusMessageId)) return;
    // Older than the first page: load earlier ones until it is there, as a jump from a quoted reply does.
    if (focusSearch.current?.id !== focusMessageId)
      focusSearch.current = { id: focusMessageId, pages: 0, missed: false };
    const search = focusSearch.current;
    if (loadingEarlier || historyLoadFailed || search.missed) return;
    if (state.before && search.pages < JUMP_PAGES) {
      search.pages += 1;
      void loadEarlierMessages();
      return;
    }
    search.missed = true;
    setActionError("Couldn’t find that message in this chat.");
  }, [
    focusMessageId,
    state.ready,
    state.messages,
    state.before,
    loadingEarlier,
    historyLoadFailed,
    findMessageElement,
    flashMessageElement,
    loadEarlierMessages,
  ]);
  useEffect(() => () => clearTimeout(flashTimer.current), []);

  const live = useMemo(() => liveStatus(state.messages), [state.messages]);
  const latestReplyId = useMemo(
    () =>
      rows
        .flatMap((row) => (row.kind === "message" ? [row.message] : []))
        .findLast((m) => m.role === "assistant" && !isSimpleNoise(m, quietRuns))?.id,
    [rows, quietRuns],
  );

  return (
    <section className="chat relative flex min-h-0 flex-1 flex-col md:has-[>.knowledge-panel]:grid" aria-label="Chat">
      <WorkspaceHeader
        className="chat-header"
        truncateTitle
        hidden={focusView}
        inert={!wide && (!!inspect || !!panels.knowledge)}
        back={<BackButton label="Back to chats" onClick={onBack} className="-ml-1 text-muted-foreground md:hidden" />}
        leading={
          agent && session ? (
            <Tip label={`Change ${agent.name}'s look`}>
              <button
                type="button"
                className="avatar-btn inline-grid size-9 shrink-0 place-items-center rounded-full max-md:size-11 outline-none focus-visible:ring-3 focus-visible:ring-ring/40 hover:[&_.avatar]:shadow-[0_0_0_3px_var(--accent)]"
                aria-label={`Change ${agent.name}'s look`}
                onClick={openLook}
              >
                <Avatar value={agent.avatar} size={30} working={running} />
              </button>
            </Tip>
          ) : undefined
        }
        title={
          <div className="chat-title flex min-w-0 flex-1 flex-col justify-center gap-px">
            <div className="flex min-w-0 items-center gap-2">
              <h2 className="truncate text-base font-semibold tracking-tight">
                {session?.title ?? (missing ? "Chat not found" : "")}
              </h2>
              {session?.workspace && (
                <Tip label={workspaceSummary(session.workspace)}>
                  <span className="chat-workspace min-w-0 shrink-[3] truncate text-xs text-muted-foreground max-md:hidden">
                    {workspaceSummary(session.workspace)}
                  </span>
                </Tip>
              )}
              {liveSurfaces.length > 0 && (
                <Tip label={`Updating from ${liveSurfaces.join(", ")}`}>
                  <span className="srf-state shrink-0" data-state="live" role="status">
                    <span className="srf-live-dot" aria-hidden="true" />
                    {liveSurfaces.length > 1 ? `${liveSurfaces.length} live` : "Live"}
                  </span>
                </Tip>
              )}
            </div>
            {session?.origin === "trigger" ? (
              <span className="chat-sub chat-origin block min-w-0 truncate text-xs text-muted-foreground">
                {session.triggerId ? (
                  <TriggerRunOf api={api} triggerId={session.triggerId} />
                ) : (
                  "Run of a deleted trigger"
                )}
              </span>
            ) : (
              agent &&
              session &&
              session.origin !== "home" && (
                <Tip label={`${agent.name} settings`}>
                  <button
                    type="button"
                    className="chat-sub chat-sub-btn self-start truncate rounded-2xl text-start text-xs text-muted-foreground outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring/40 max-md:hidden"
                    aria-label={`${agent.name} settings`}
                    onClick={() => setSettingsOpen(true)}
                  >
                    {agent.name}
                  </button>
                </Tip>
              )
            )}
          </div>
        }
        actions={
          <>
            <ConnectionBadge status={status} name="Chat" />
            {session?.browser && (
              <IconButton
                ref={panels.browserBtn}
                icon="globe"
                label={takeoverPending ? "Browser, needs you" : "Browser"}
                expanded={panels.side.kind === "browser"}
                aria-controls={panels.side.kind === "browser" ? browserId : undefined}
                className="browser-btn relative text-muted-foreground"
                onClick={panels.toggleBrowser}
              >
                {takeoverPending && (
                  <span
                    className="attention-dot absolute right-1.5 top-1.5 size-2 rounded-full bg-attention ring-2 ring-background"
                    aria-hidden="true"
                  />
                )}
              </IconButton>
            )}
            {children.length > 0 && (
              <IconButton
                ref={panels.sessionsBtn}
                icon="sessions"
                label="Sessions"
                expanded={panels.sessionsOpen}
                aria-controls={panels.sessionsOpen ? panelId : undefined}
                aria-describedby={unfinished > 0 ? unfinishedId : undefined}
                className="sessions-btn relative text-muted-foreground"
                onClick={panels.toggleSessions}
              >
                {unfinished > 0 && (
                  <>
                    <span
                      className="count-badge absolute right-0 top-0 h-4 min-w-4 rounded-full bg-primary px-1 text-center text-[0.6875rem] font-semibold leading-4 text-primary-foreground"
                      aria-hidden="true"
                    >
                      {unfinished}
                    </span>
                    <span id={unfinishedId} className="sr-only">
                      {unfinished} unfinished
                    </span>
                  </>
                )}
              </IconButton>
            )}
            {session && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <IconButton ref={optionsBtn} icon="more" label="Chat options" className="text-muted-foreground" />
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="end"
                  className="w-56"
                  aria-label="Chat options"
                  onCloseAutoFocus={(e) => {
                    e.preventDefault();
                    optionsBtn.current?.focus();
                    // The chosen dialog remembers the menu button, so it can return focus there.
                    const pick = menuPick.current;
                    menuPick.current = null;
                    if (pick) setTimeout(pick, 0);
                  }}
                >
                  {agent && (
                    <DropdownMenuItem
                      onSelect={() => {
                        menuPick.current = () => setSettingsOpen(true);
                      }}
                    >
                      <Icon name="sliders" /> Agent settings
                    </DropdownMenuItem>
                  )}
                  {full && (
                    <DropdownMenuItem
                      onSelect={() => {
                        menuPick.current = () => openInspector(null);
                      }}
                    >
                      <Icon name="search" /> Inspect chat
                    </DropdownMenuItem>
                  )}
                  {canDeleteAgent && (
                    <DropdownMenuItem
                      variant="destructive"
                      onSelect={() => {
                        menuPick.current = () => setConfirmAgentDelete(true);
                      }}
                    >
                      <Icon name="trash" /> Delete agent
                    </DropdownMenuItem>
                  )}
                  <DropdownMenuItem
                    variant="destructive"
                    onSelect={() => {
                      menuPick.current = () => setConfirmDelete(true);
                    }}
                  >
                    <Icon name="trash" /> {home ? "Clear Home chat" : "Delete chat"}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            {onNewChat && (
              <IconButton
                icon="compose"
                label="New chat"
                className="mobile-only -mr-1 text-muted-foreground md:hidden"
                onClick={onNewChat}
              />
            )}
          </>
        }
      />
      {session && !focusView && <ContextLine session={session} sessions={sessions} />}

      <div className="chat-body flex min-h-0 min-w-0 flex-1">
        <div
          className="chat-main relative flex min-h-0 min-w-0 flex-1 flex-col"
          data-enter="fade"
          hidden={focusView}
          inert={!wide && (!!inspect || !!panels.knowledge)}
        >
          {missing && !state.ready ? (
            <div className="empty grid flex-1 place-content-center justify-items-center gap-3.5 p-6 text-center text-muted-foreground [&_p]:m-0">
              <p>This chat doesn't exist or was removed.</p>
              <Button type="button" variant="secondary" size="sm" onClick={onBack}>
                Back to chats
              </Button>
            </div>
          ) : (
            <>
              <div
                className="messages flex-1 overflow-y-auto overscroll-contain px-6 py-9 md:[scrollbar-gutter:stable_both-edges] focus-visible:outline-none max-md:px-3.5 max-md:py-5"
                ref={scroller}
                onScroll={onScroll}
                tabIndex={0}
                role="log"
                aria-label="Messages"
                aria-live="off"
              >
                {emptyTranscript && !state.before && !running && (
                  <div className="hero mx-auto flex max-w-lg flex-col items-center gap-3 px-4 pt-[14vh] text-center max-md:pt-[10vh]">
                    {agent && <Avatar value={agent.avatar} size={48} />}
                    <h3 className="text-[clamp(1.625rem,4vw,2rem)] font-semibold leading-tight tracking-tight">
                      {agent && session?.origin === "home" ? `Hi, I'm ${agent.name}.` : "What's on your mind?"}
                    </h3>
                  </div>
                )}
                {!state.ready && !missing && (
                  <p className="mx-auto max-w-(--col) py-8 text-center text-sm text-muted-foreground" role="status">
                    Loading chat…
                  </p>
                )}
                <SurfaceContext.Provider value={surfaces}>
                  <MotionRegion live={regionLive}>
                    <ol
                      data-opening={settling ? "true" : undefined}
                      className="msg-list mx-auto flex max-w-(--col) list-none flex-col gap-6 p-0 max-md:gap-[22px] [&>.msg-user:not(:first-child)]:mt-3"
                    >
                      {(state.before || (trace.hasOlder && trace.loaded)) && (
                        <li ref={topSentinel} className="messages-earlier-sentinel h-px" aria-hidden="true" />
                      )}
                      {(loadingEarlier || trace.loadingOlder) && (
                        <li className="msg messages-earlier text-center text-xs text-muted-foreground" role="status">
                          {loadingEarlier ? "Loading earlier messages…" : "Loading earlier activity…"}
                        </li>
                      )}
                      {historyLoadFailed && state.before && !loadingEarlier && (
                        <li className="msg messages-earlier text-center">
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="text-muted-foreground"
                            onClick={() => void loadEarlierMessages()}
                          >
                            Retry loading earlier messages
                          </Button>
                        </li>
                      )}
                      {trace.olderError && trace.hasOlder && trace.loaded && !trace.loadingOlder && (
                        <li className="msg activity-older text-center">
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="text-muted-foreground"
                            onClick={loadOlderTrace}
                          >
                            Retry loading earlier activity
                          </Button>
                        </li>
                      )}
                      {shownRows.map((g) => {
                        const request = g.kind === "message" ? g.message.approval : undefined;
                        const group = request?.groupId ? groups.get(request.groupId) : undefined;
                        if (g.kind === "message" && request?.groupId && group) {
                          if (group[0]?.id !== request.id) return null;
                          return (
                            <ApprovalGroupCard
                              key={request.groupId}
                              id={request.groupId}
                              approvals={group}
                              chatSessionId={sessionId}
                              messageId={g.message.id}
                              agentName={agents.find((a) => a.id === request.agentId)?.name}
                              onDecide={decideGroup}
                            />
                          );
                        }
                        return g.kind === "chips" ? (
                          <MemoryChipRow
                            key={g.messages[0]!.id}
                            messages={g.messages}
                            onUndo={undoMemory}
                            agentName={memory.agentName}
                          />
                        ) : (
                          <Fragment key={g.message.id}>
                            <ErrorBoundary resetKey={g.message} fallback={<PlainMessageItem message={g.message} />}>
                              <MessageItem
                                message={g.message}
                                hideWorkerCard={home && !full}
                                workerResult={
                                  home && !full && g.message.role === "assistant" && g.message.runId
                                    ? workerReports.get(g.message.runId)
                                    : undefined
                                }
                                onBranch={branch}
                                onEdit={edit}
                                onSteer={canSteer ? steerMessage : undefined}
                                onVersion={switchVersion}
                                full={fullHandlers}
                                onDecide={decide}
                                onUseAsDraft={useAsDraft}
                                agentName={agent?.name}
                                onReply={handleReply}
                                onJumpToMessage={jumpToMessage}
                                deferWebImages={deferWebImages}
                                waitingForApproval={g.message.runId !== null && waitingRuns.has(g.message.runId)}
                                approvalAgentName={
                                  g.message.approval && agents.find((a) => a.id === g.message.approval?.agentId)?.name
                                }
                                onTakeOver={panels.takeOver}
                                onOpenBrowser={panels.showBrowser}
                                onEndTakeover={endTakeover}
                                memory={memory}
                                onOpenPage={openKnowledge}
                                latest={g.message.id === latestReplyId}
                                outputTokensPerSecond={g.message.runId ? runThroughput.get(g.message.runId) : undefined}
                              />
                            </ErrorBoundary>
                            {stepRuns
                              .get(g.message.id)
                              ?.filter((t) => !quietRuns.has(t.run.id))
                              .map((t) => (
                                <ToolActivity
                                  key={t.run.id}
                                  trace={t}
                                  outcomes={outcomes}
                                  waitingForApproval={waitingRuns.has(t.run.id)}
                                  parked={parked}
                                  liveCalls={liveCalls}
                                  cards={scriptCardList}
                                  onToggle={onTraceToggle}
                                  onOpen={full ? (runId, stepId) => openInspector(runId, stepId) : undefined}
                                />
                              ))}
                          </Fragment>
                        );
                      })}
                      {state.pending.map((p) => (
                        <PendingItem
                          sessionId={sessionId}
                          key={p.requestId}
                          pending={p}
                          onRetry={retry}
                          onEdit={takeBack}
                          onDiscard={discard}
                          agentName={agent?.name}
                          onJumpToMessage={jumpToMessage}
                        />
                      ))}
                      {liveNote && (
                        <li className="msg msg-live text-center" role="status">
                          <p className="m-0 text-sm text-muted-foreground">{liveNote}</p>
                        </li>
                      )}
                      {failure && (
                        <li className="msg msg-continue flex flex-col items-center gap-2 text-center">
                          {!failureInTranscript && (
                            <InlineAlert icon className="text-left">
                              {describeErrorInfo(failure.error)}
                            </InlineAlert>
                          )}
                          <Button
                            type="button"
                            variant="secondary"
                            size="sm"
                            disabled={continuing}
                            onClick={continueRun}
                          >
                            {continuing ? "Continuing…" : "Continue"}
                          </Button>
                        </li>
                      )}
                    </ol>
                  </MotionRegion>
                </SurfaceContext.Provider>
              </div>
              {actionError && (
                <InlineAlert className="mx-auto mt-2.5 w-[calc(100%-2rem)] max-w-(--col)">{actionError}</InlineAlert>
              )}
              {/* Anchored to the composer's top edge, so it clears the composer whatever height the composer is. */}
              <div className="relative">
                {(locationRequests ?? [])
                  .filter((r) => r.sessionId === sessionId && r.status === "pending")
                  .map((req) => (
                    <LocationRequestCard key={req.id} request={req} onResolve={resolveLocation} />
                  ))}
                {showJump && (
                  <Tip label="Jump to latest">
                    <Button
                      variant="outline"
                      size="icon"
                      className="jump absolute bottom-full left-1/2 z-10 mb-3 -translate-x-1/2 bg-popover shadow-md hover:bg-muted"
                      aria-label="Jump to latest"
                      onClick={() => {
                        scrollToBottom();
                        resumeOnCollapse.current = false;
                        atBottom.current = true;
                        setShowJump(false);
                      }}
                    >
                      <Icon name="down" />
                    </Button>
                  </Tip>
                )}
                <Composer
                  settings={
                    session && (
                      <ComposerSettings
                        api={api}
                        agent={agent}
                        session={session}
                        permissionRef={profileBtn}
                        onPermissions={openPermissions}
                      />
                    )
                  }
                  contextRevision={traceRev}
                  api={api}
                  sessionId={sessionId}
                  sessions={sessions}
                  agents={agents}
                  agentId={agent?.id}
                  agentName={agent?.name}
                  onJumpToMessage={jumpToMessage}
                  capabilities={agent?.capabilities}
                  allowedConnectorIds={agent?.allowedConnectorIds}
                  allowedKnowledgePageIds={agent?.allowedKnowledgePageIds}
                  allowedSpaceIds={agent?.allowedSpaceIds}
                  onSend={send}
                  whenBusy={whenBusy}
                  onCompact={compact}
                  compaction={state.live?.manualCompaction}
                  onStop={stop}
                  hasQueuedMessages={state.runs.some((run) => run.status === "queued")}
                  draftRef={composer}
                  running={running}
                  stopping={stopping}
                  placeholder={agent ? `Message ${agent.name}` : "Message"}
                />
              </div>
            </>
          )}
        </div>
        {/* Outside the chat column so approvals are still announced while it is hidden. */}
        <div role="status" aria-live="polite" className="sr-only">
          {live}
        </div>
        {panels.sessionsOpen && children.length > 0 && (
          <SessionsPanel id={panelId} sessions={children} onClose={panels.closeSessions} />
        )}
        {inspect && full && session && (
          <Inspector
            key={inspect.nonce}
            id={inspectId}
            api={api}
            session={session}
            agent={agent}
            sessions={sessions}
            trace={trace}
            messages={state.messages}
            focus={inspect}
            onClose={closeInspector}
          />
        )}
        {browserOpen && session && (
          <BrowserPanel
            id={browserId}
            api={api}
            session={session}
            startSignal={browserAutoStart}
            onClose={closeBrowser}
            layout={browserLayout}
            onToggleExpand={wide ? toggleExpanded : undefined}
          />
        )}
      </div>
      {shownKnowledge && session && (
        <KnowledgeQuickView
          id={knowledgeId}
          api={api}
          target={shownKnowledge}
          rev={knowledgeRev}
          closing={knowledgeClosing}
          onOpenPage={openKnowledge}
          onClose={closeKnowledge}
          onCloseEnd={() => setKeptKnowledge(null)}
        />
      )}
      {focusView && session && (
        <FloatingAssistant
          onOpenChange={setFloatOpen}
          agent={agent}
          session={session}
          messages={floatingMessages}
          earlierCursor={manualHistoryCursor}
          loadingEarlier={loadingEarlier}
          onLoadEarlier={retryEarlier}
          running={running}
          stopping={stopping}
          onSend={send}
          onSteer={canSteer ? steerMessage : undefined}
          onStop={() => void stop()}
          onDecide={decide}
          onDecideGroup={decideGroup}
          onEndTakeover={endTakeover}
          onTakeOver={panels.takeOver}
          onChangeLook={() => openLook()}
          failed={failedSend}
          onRetry={retry}
          onLeave={keepFloatingText}
        />
      )}
      {lookOpen && agent && <AvatarPicker agent={agent} api={api} onClose={closeLook} />}
      {settingsOpen && agent && (
        <AgentSettingsDialog
          agent={agent}
          api={api}
          onClose={() => setSettingsOpen(false)}
          onChangeLook={() => {
            setSettingsOpen(false);
            openLook();
          }}
        />
      )}
      {forkAt && session && (
        <ForkDialog
          api={api}
          sessionId={sessionId}
          at={forkAt}
          onCancel={() => setForkAt(null)}
          onForked={(id) => {
            setForkAt(null);
            onNavigate?.(id);
          }}
        />
      )}

      {permsOpen && session && (
        <PermissionsDialog
          fallbackFocus={profileBtn}
          current={session.profile ?? "standard"}
          origin={session.origin}
          busy={savingPerms}
          error={permsError}
          onCancel={closePermissions}
          onSave={(p) => void savePermissions(p)}
        />
      )}
      {confirmDelete && session && (
        <DeleteDialog
          title={session.title}
          hasBranches={hasBranches}
          hasSpawned={children.length > 0}
          home={home}
          busy={deleting}
          error={deleteError}
          onCancel={cancelDeletion}
          onConfirm={(withForks) => void confirmDeletion(withForks)}
        />
      )}
      {confirmAgentDelete && agent && (
        <ConfirmDialog
          title={`Delete ${agent.name}?`}
          description={
            <p>
              {agent.name} and all of its chats, triggers, permissions and memory will be removed. This can't be undone.
            </p>
          }
          error={agentDeleteError}
          busy={agentDeleting}
          confirmLabel="Delete"
          busyLabel="Deleting…"
          onCancel={cancelAgentDeletion}
          onConfirm={() => void confirmAgentDeletion()}
        />
      )}
    </section>
  );
}

const unfinishedFirst = (s: Session) => (isUnfinished(s) ? 0 : 1);
const byUnfinishedThenNewest = (a: Session, b: Session) =>
  unfinishedFirst(a) - unfinishedFirst(b) || b.updatedAt - a.updatedAt;

/** "Run of <trigger name>", linking to the trigger; the name is fetched, since a session only carries the trigger's id. */
function TriggerRunOf({ api, triggerId }: { api: Api; triggerId: string }) {
  const [name, setName] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    api.getTrigger(triggerId).then(
      (r) => !cancelled && setName(r.trigger.name),
      () => {}, // the line just says "a trigger"
    );
    return () => {
      cancelled = true;
    };
  }, [api, triggerId]);
  return (
    <>
      Run of <a href={triggerHref(triggerId)}>{name ?? "a trigger"}</a>
    </>
  );
}

/** Counts down Pi's backoff before the next model attempt, so a slow retry does not look like a stuck run. */
function RetryNote({
  attempt,
  at,
  from,
  gatewayDown,
}: {
  attempt: number;
  at?: number;
  from?: number;
  gatewayDown: boolean;
}) {
  const now = useNow(1_000);
  // Clamped like the retry itself: clock skew must not turn the note into "Retrying in 4200s".
  const seconds = at === undefined ? 0 : Math.min(900, Math.max(0, Math.ceil((at - now) / 1_000)));
  const retrying = seconds > 0 ? `Retrying in ${seconds}s (attempt ${attempt})…` : `Retrying (attempt ${attempt})…`;
  // This wait can last minutes, and only the person can start a gateway that was stopped: say what it waits for.
  const label = gatewayDown ? `The model gateway isn't answering. ${retrying}` : retrying;
  // A scheduled backoff with both ends known shows how far along it is. Older live records (or a zero-length
  // backoff) have no progress to show and keep the plain countdown.
  const span = at !== undefined && from !== undefined && from < at ? at - from : 0;
  if (span <= 0) return <>{label}</>;
  const elapsed = Math.min(span, Math.max(0, now - from!));
  const percent = Math.min(100, Math.max(0, Math.round((elapsed / span) * 100)));
  return (
    <span className="inline-flex max-w-full flex-col items-center gap-1.5 align-middle">
      <span>{label}</span>
      <span className="inline-flex items-center gap-2">
        <span
          role="progressbar"
          aria-label={`Retry backoff, attempt ${attempt}`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
          className="h-1.5 w-32 max-w-[50vw] overflow-hidden rounded-full bg-border"
        >
          <span
            className="block h-full rounded-full bg-primary transition-[width] duration-1000 ease-linear"
            style={{ width: `${percent}%` }}
          />
        </span>
        <span className="text-xs tabular-nums text-muted-foreground">{percent}%</span>
      </span>
    </span>
  );
}

/** Where this chat came from, when it isn't a plain chat: a session an agent started, or a branch. (A trigger's run says so in the header.) */
function ContextLine({ session, sessions }: { session: Session; sessions: Session[] | undefined }) {
  const link = (id: string, title: string) => <a href={`/s/${encodeURIComponent(id)}`}>{title}</a>;
  let content: React.ReactNode = null;
  if (session.origin === "spawned") {
    const parent = session.parentSessionId ? sessions?.find((s) => s.id === session.parentSessionId) : undefined;
    if (session.parentSessionId === null) content = "Started by a deleted chat";
    else if (parent) content = <>Started by {link(parent.id, parent.title)}</>;
    else if (sessions) content = <>Started by {link(session.parentSessionId, "another chat")}</>;
  } else if (session.origin === "fork" && session.forkedFrom) {
    const from = session.forkedFrom;
    const source = sessions?.find((s) => s.id === from.sessionId);
    // Chats from the earlier Edit and Retry (which opened a new chat) say so; a fork taken at a step (Full mode) too.
    const verb = from.edited
      ? from.retried
        ? "Retried from"
        : "Edited from"
      : from.stepId
        ? "Forked from"
        : "Branched from";
    if (source)
      content = (
        <>
          {verb} <a href={sessionHref(source.id, from.onAnotherVersion ? undefined : from.messageId)}>{source.title}</a>
          {from.onAnotherVersion && " (on another version of this chat)"}
        </>
      );
    else if (sessions) content = `${verb} a deleted chat`;
  }
  // The taint labels are policy bookkeeping, not something to read in Simple mode; an approval card says what matters.
  if (!content) return null;
  return (
    <div className="chat-context flex flex-wrap items-center gap-x-3.5 gap-y-1 border-b border-sidebar-border bg-sidebar px-4 py-1.5 text-xs text-muted-foreground max-md:px-3.5">
      <p className="context-origin m-0 flex min-w-0 items-center gap-1.5">
        <Icon name={session.origin === "fork" ? "branch" : "spawned"} size="sm" />
        <span className="min-w-0 truncate [&_a]:text-foreground">{content}</span>
      </p>
    </div>
  );
}
