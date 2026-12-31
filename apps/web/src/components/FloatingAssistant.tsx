import type { Agent, Approval, Message, MessageContext, MessageReference, Session, Takeover } from "@rei/protocol";
import type { FormEvent, KeyboardEvent } from "react";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/primitives/button.tsx";
import { Input } from "@/components/primitives/input.tsx";
import { cn } from "@/lib/utils.ts";
import { describeError } from "../api/client.ts";
import { approvalGroups } from "../lib/approvals.ts";
import { assistantStatus, firstLine, latestAssistant, waitingFor } from "../lib/assistant.ts";
import { isImeKey } from "../lib/ime.ts";
import { canReferenceMessage, replyAuthorLabel, toMessageReference } from "../lib/replyReference.ts";
import { captureScrollAnchor, restoreScrollAnchor, type ScrollAnchor } from "../lib/scrollAnchor.ts";
import { useStoredFlag } from "../lib/storage.ts";
import type { PendingMessage } from "../state/session.ts";
import type { DecideFn } from "./ApprovalCard.tsx";
import { ApprovalCard } from "./ApprovalCard.tsx";
import { ApprovalGroupCard, type DecideGroupFn } from "./ApprovalGroupCard.tsx";
import { Avatar } from "./Avatar.tsx";
import { Icon } from "./Icon.tsx";
import { IconButton } from "./IconButton.tsx";
import { Markdown } from "./Markdown.tsx";
import { ReplyQuote } from "./ReplyQuote.tsx";
import type { EndTakeoverFn } from "./TakeoverCard.tsx";
import { TakeoverCard } from "./TakeoverCard.tsx";
import { Thinking } from "./Thinking.tsx";
import { Tip } from "./Tip.tsx";

const MINIMIZED_KEY = "rei:assistant-minimized";
const EXPANDED_KEY = "rei:assistant-expanded";
const PEEK_MS = 4000;
const STICK_SLACK = 40;
const TOP_LOAD_THRESHOLD = 160;

interface Props {
  agent: Agent | undefined;
  session: Session;
  messages: Message[];
  earlierCursor?: string | null | undefined;
  loadingEarlier?: boolean | undefined;
  onLoadEarlier?: ((options?: { beforeCommit?: () => void }) => Promise<void>) | undefined;
  running: boolean;
  stopping: boolean;
  onSend: (text: string, context?: MessageContext) => void;
  onSteer?: ((messageId: string) => Promise<void>) | undefined;
  onStop: () => void;
  onDecide: DecideFn;
  onDecideGroup?: DecideGroupFn | undefined;
  onEndTakeover: EndTakeoverFn;
  /** "Take over" on the agent's request: opens the takeover in the browser view that is already showing. */
  onTakeOver: () => void;
  onChangeLook: () => void;
  /** The newest send that failed, with a way to try it again. */
  failed?: PendingMessage | undefined;
  onRetry?: ((p: PendingMessage) => void) | undefined;
  /** Told whether the card is open (its latest reply on screen) or folded into the bot. */
  onOpenChange?: ((open: boolean) => void) | undefined;
  /** Given the unsent text when the card goes away, so it is not lost with it. */
  onLeave?: ((text: string, replyTo: MessageReference | null) => void) | undefined;
}

/**
 * The assistant while the chat is hidden (the browser expanded, or a phone's browser sheet): a card in the corner with
 * what it is doing, its latest reply as it streams, whatever waits for you, and one line to talk to it. It folds into a
 * small bot that peeks when something new arrives. It never takes the keyboard on its own: only its own field does,
 * when you focus it, so a takeover's typing goes to the page.
 */
export function FloatingAssistant({
  agent,
  session,
  messages,
  earlierCursor,
  loadingEarlier,
  onLoadEarlier,
  running,
  stopping,
  onSend,
  onSteer,
  onStop,
  onDecide,
  onDecideGroup,
  onEndTakeover,
  onTakeOver,
  onChangeLook,
  failed,
  onRetry,
  onOpenChange,
  onLeave,
}: Props) {
  const [minimized, setMinimized] = useStoredFlag(MINIMIZED_KEY);
  // Expanded: a taller, wider card showing the loaded conversation.
  const [expanded, setExpanded] = useStoredFlag(EXPANDED_KEY);
  const [replyTo, setReplyTo] = useState<MessageReference | null>(null);
  const [jumpTarget, setJumpTarget] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  // Kept here, not in the line itself, which goes away while the card is folded.
  const [text, setText] = useState("");
  const leaving = useRef({ text, replyTo, onLeave });
  leaving.current = { text, replyTo, onLeave };
  useEffect(
    () => () => {
      const left = leaving.current;
      if (left.text.trim()) left.onLeave?.(left.text, left.replyTo);
    },
    [],
  );
  useEffect(() => {
    void session.id;
    setReplyTo(null);
    setJumpTarget(null);
  }, [session.id]);
  const handleReply = useCallback((reference: MessageReference) => {
    setReplyTo(reference);
    inputRef.current?.focus();
  }, []);
  const handleJump = useCallback(
    (messageId: string) => {
      if (!expanded) setExpanded(true);
      setJumpTarget(messageId);
    },
    [expanded, setExpanded],
  );
  const name = agent?.name ?? "Assistant";
  const look = agent?.avatar ?? "bot:sprout";

  const latest = latestAssistant(messages);
  const { approvals, takeover } = useMemo(() => waitingFor(messages, session), [messages, session]);
  const waiting = approvals.length + (takeover ? 1 : 0);
  const status = assistantStatus({ waiting, running, session });

  // ---- what arrives while minimized ----
  // Unread is the server's count (the read marker every device shares); a new reply also peeks while minimized.
  const unread = minimized && session.unread > 0;
  const [peekId, setPeekId] = useState<string | null>(null);
  const lastReplyId = useRef(latest?.id);
  useEffect(() => {
    const id = latest?.id;
    if (id === lastReplyId.current) return;
    lastReplyId.current = id;
    if (id && minimized) setPeekId(id);
  }, [latest?.id, minimized]);

  const line = firstLine(latest?.text);
  const peeking = minimized && peekId !== null && peekId === latest?.id && line !== "";
  useEffect(() => {
    if (!peeking) return;
    const t = setTimeout(() => setPeekId(null), PEEK_MS);
    return () => clearTimeout(t);
  }, [peeking]);

  // A new approval or takeover request needs you, so it brings the card back; a plain message only peeks.
  const needKey = [...approvals.map((a) => a.id), ...(takeover ? [takeover.id] : [])].join("|");
  const seenNeeds = useRef(new Set(needKey ? needKey.split("|") : []));
  useEffect(() => {
    const ids = needKey ? needKey.split("|") : [];
    const fresh = ids.some((id) => !seenNeeds.current.has(id));
    seenNeeds.current = new Set(ids);
    if (fresh) setMinimized(false);
  }, [needKey, setMinimized]);
  useEffect(() => {
    if (!minimized) setPeekId(null);
    onOpenChange?.(!minimized);
  }, [minimized, onOpenChange]);

  // Focus follows a click on Minimize or on the bot, but not an automatic restore.
  const focusNext = useRef<"card" | "bot" | null>(null);
  const minBtn = useRef<HTMLButtonElement>(null);
  const botBtn = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const next = focusNext.current;
    focusNext.current = null;
    if (next === "card") minBtn.current?.focus();
    if (next === "bot") botBtn.current?.focus();
  }, [minimized]);
  const minimize = () => {
    focusNext.current = "bot";
    setMinimized(true);
  };
  const restore = () => {
    focusNext.current = "card";
    setMinimized(false);
  };

  if (minimized) {
    const label = `Open ${name}: ${status.label}${status.detail ? ` ${status.detail}` : ""}${unread ? ", new message" : ""}`;
    const working = status.kind === "working";
    return (
      <div
        className="float-mini pointer-events-none fixed right-4 bottom-[calc(16px+var(--safe-b))] z-30 flex flex-col items-end gap-2 max-md:right-2.5 max-md:bottom-[calc(72px+var(--safe-b))] [&>*]:pointer-events-auto"
        data-working={working ? "true" : undefined}
        data-attention={status.kind === "needs" ? "true" : undefined}
      >
        {peeking && (
          <div
            className="float-peek max-w-[min(17rem,calc(100vw-32px))] cursor-pointer animate-[float-in_0.18s_ease-out] rounded-2xl rounded-br-sm bg-popover px-3 py-2 text-sm leading-snug text-popover-foreground shadow-lg ring-1 ring-foreground/10"
            role="status"
            onClick={restore}
          >
            <span className="float-peek-name block text-xs font-semibold text-muted-foreground">{name}</span>
            <span className="float-peek-line line-clamp-2 [overflow-wrap:anywhere]">{line}</span>
          </div>
        )}
        <Tip label={`${name} · ${status.label}`} side="left">
          <button
            ref={botBtn}
            type="button"
            className={cn(
              "float-bot relative grid size-14 cursor-pointer place-items-center rounded-full border bg-card p-0 shadow-sm transition-transform outline-none hover:scale-105 focus-visible:ring-3 focus-visible:ring-ring/40",
              working &&
                "animate-[float-bob_2.4s_ease-in-out_infinite] after:absolute after:-inset-[3px] after:animate-[float-ring_1.8s_ease-out_infinite] after:rounded-full after:border-2 after:border-foreground after:opacity-0",
              status.kind === "needs" && "border-attention-border shadow-[0_0_0_4px_var(--attention-soft)]",
            )}
            aria-label={label}
            onClick={restore}
            onContextMenu={(e) => {
              e.preventDefault();
              onChangeLook();
            }}
          >
            <Avatar value={look} size={44} working={working} />
            {waiting > 0 && (
              <span
                className="float-badge absolute -top-1 -right-1 h-5 min-w-5 rounded-full bg-attention-text px-1.5 text-center text-xs leading-5 font-bold text-background ring-2 ring-card"
                aria-hidden="true"
              >
                {waiting}
              </span>
            )}
            {unread && waiting === 0 && (
              <span
                className="float-unread absolute top-px right-px size-3 rounded-full bg-primary ring-2 ring-card"
                aria-hidden="true"
              />
            )}
          </button>
        </Tip>
      </div>
    );
  }

  return (
    <aside
      className="float-assistant fixed right-4 bottom-[calc(16px+var(--safe-b))] z-30 flex w-[min(22rem,calc(100vw-32px))] animate-[float-in_0.18s_ease-out] flex-col data-[expanded=true]:w-[min(36rem,calc(100vw-32px))] rounded-3xl bg-popover text-popover-foreground shadow-xl ring-1 ring-foreground/10 max-md:right-2.5 max-md:bottom-[calc(72px+var(--safe-b))] max-md:w-[min(18.5rem,calc(100vw-20px))]"
      aria-label={`${name}, the assistant`}
      data-waiting={waiting > 0 ? "true" : undefined}
      data-expanded={expanded ? "true" : undefined}
    >
      <Header
        name={name}
        look={look}
        status={status}
        minBtn={minBtn}
        onMinimize={minimize}
        expanded={expanded}
        onToggleExpanded={() => setExpanded((v) => !v)}
      />
      <Body
        agent={agent}
        latest={latest}
        history={expanded ? messages : null}
        earlierCursor={earlierCursor}
        loadingEarlier={loadingEarlier}
        onLoadEarlier={onLoadEarlier}
        approvals={approvals}
        takeover={takeover}
        sessionId={session.id}
        deferWebImages={session.profile === "strict"}
        onDecide={onDecide}
        onDecideGroup={onDecideGroup}
        onEndTakeover={onEndTakeover}
        onTakeOver={onTakeOver}
        waitingKey={needKey}
        onReply={handleReply}
        onSteer={onSteer}
        onJumpToMessage={handleJump}
        jumpTarget={jumpTarget}
        onJumpHandled={() => setJumpTarget(null)}
      />
      {failed && (
        <p
          role="alert"
          className="float-note mx-3.5 mt-0 mb-1.5 flex flex-wrap gap-x-2.5 gap-y-1 text-sm text-destructive"
        >
          <span>{failed.error ?? "Not sent."}</span>
          {onRetry && (
            <Button
              type="button"
              variant="link"
              size="xs"
              className="h-auto p-0 text-destructive underline"
              onClick={() => onRetry(failed)}
            >
              Retry
            </Button>
          )}
        </p>
      )}
      <MiniComposer
        name={name}
        agentName={agent?.name}
        running={running}
        stopping={stopping}
        text={text}
        onTextChange={setText}
        replyTo={replyTo}
        inputRef={inputRef}
        onClearReply={() => {
          setReplyTo(null);
          inputRef.current?.focus();
        }}
        onJumpToMessage={handleJump}
        onSend={(text, context) => {
          if (context) onSend(text, context);
          else onSend(text);
          setReplyTo(null);
        }}
        onStop={onStop}
      />
    </aside>
  );
}

function Header({
  name,
  look,
  status,
  minBtn,
  onMinimize,
  expanded,
  onToggleExpanded,
}: {
  name: string;
  look: string;
  status: ReturnType<typeof assistantStatus>;
  minBtn: React.RefObject<HTMLButtonElement | null>;
  onMinimize: () => void;
  expanded: boolean;
  onToggleExpanded: () => void;
}) {
  const tool = "text-muted-foreground";
  return (
    <header className="float-head flex items-center gap-0.5 pt-2.5 pr-1.5 pb-1.5 pl-3 [&>.avatar]:mr-2">
      <Avatar value={look} size={36} working={status.kind === "working"} />
      <div className="float-who flex min-w-0 flex-1 flex-col leading-snug">
        <strong className="float-name truncate text-sm font-semibold">{name}</strong>
        <span
          className="float-status truncate text-xs text-muted-foreground data-[kind=needs]:font-semibold data-[kind=needs]:text-attention-text"
          data-kind={status.kind}
          role="status"
        >
          <span className={cn("float-status-label", status.kind === "working" && "font-medium text-foreground")}>
            {status.label}
          </span>
          {status.detail && <span className="float-status-detail"> {status.detail}</span>}
        </span>
      </div>
      <Tip label={expanded ? "Collapse conversation" : "Expand conversation"}>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className={tool}
          aria-label={expanded ? "Collapse conversation" : "Expand conversation"}
          aria-pressed={expanded}
          onClick={onToggleExpanded}
        >
          <Icon name={expanded ? "collapse" : "expand"} />
        </Button>
      </Tip>
      <Tip label="Minimize">
        <Button
          ref={minBtn}
          type="button"
          variant="ghost"
          size="icon-sm"
          className={tool}
          aria-label="Minimize assistant"
          onClick={onMinimize}
        >
          <Icon name="minus" />
        </Button>
      </Tip>
    </header>
  );
}

function Body({
  agent,
  latest,
  history,
  earlierCursor,
  loadingEarlier,
  onLoadEarlier,
  approvals,
  takeover,
  sessionId,
  deferWebImages,
  onDecide,
  onDecideGroup,
  onEndTakeover,
  onTakeOver,
  waitingKey,
  onReply,
  onSteer,
  onJumpToMessage,
  jumpTarget,
  onJumpHandled,
}: {
  agent: Agent | undefined;
  latest: Message | undefined;
  /** The main chat's visible messages in display order. Null shows only the latest reply and pending cards. */
  history: Message[] | null;
  earlierCursor: string | null | undefined;
  loadingEarlier: boolean | undefined;
  onLoadEarlier: ((options?: { beforeCommit?: () => void }) => Promise<void>) | undefined;
  approvals: ReturnType<typeof waitingFor>["approvals"];
  takeover: ReturnType<typeof waitingFor>["takeover"];
  sessionId: string;
  deferWebImages?: boolean | undefined;
  onDecide: DecideFn;
  onDecideGroup?: DecideGroupFn | undefined;
  onEndTakeover: EndTakeoverFn;
  onTakeOver: () => void;
  waitingKey: string;
  onReply: (reference: MessageReference) => void;
  onSteer?: ((messageId: string) => Promise<void>) | undefined;
  onJumpToMessage: (messageId: string) => void;
  jumpTarget: string | null;
  onJumpHandled: () => void;
}) {
  const groups = useMemo(
    () => approvalGroups(history ? history.flatMap((m) => (m.approval ? [m.approval] : [])) : approvals),
    [history, approvals],
  );
  const scroller = useRef<HTMLDivElement>(null);
  const topSentinel = useRef<HTMLLIElement>(null);
  const stick = useRef(true);
  const scrollAnchorRef = useRef<ScrollAnchor | null>(null);
  const loadingRef = useRef(false);
  const jumpPages = useRef(0);
  const flashTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [earlierError, setEarlierError] = useState<string | null>(null);
  const [steeringIds, setSteeringIds] = useState<Record<string, boolean>>({});
  const [steerErrors, setSteerErrors] = useState<Record<string, string>>({});
  const bodyId = useId();
  const streaming = latest?.status === "streaming";

  const steer = useCallback(
    async (messageId: string) => {
      if (!onSteer) return;
      setSteeringIds((prev) => ({ ...prev, [messageId]: true }));
      setSteerErrors((prev) => {
        if (!(messageId in prev)) return prev;
        const next = { ...prev };
        delete next[messageId];
        return next;
      });
      try {
        await onSteer(messageId);
      } catch (error) {
        setSteerErrors((prev) => ({ ...prev, [messageId]: describeError(error) }));
      } finally {
        setSteeringIds((prev) => {
          const next = { ...prev };
          delete next[messageId];
          return next;
        });
      }
    },
    [onSteer],
  );

  useEffect(() => () => clearTimeout(flashTimer.current), []);
  useEffect(() => {
    if (!jumpTarget) jumpPages.current = 0;
  }, [jumpTarget]);

  const rows = useMemo(() => (history ?? []).filter((m) => m.approval || m.takeover || isTurn(m)), [history]);
  // The pending takeover can reach the browser stream before its transcript entry.
  const extraTakeover = takeover && !rows.some((m) => m.takeover?.id === takeover.id) ? takeover : null;
  const compactWaiting = history === null && Boolean(waitingKey);

  useEffect(() => {
    void sessionId;
    stick.current = true;
    scrollAnchorRef.current = null;
    setEarlierError(null);
  }, [sessionId]);

  const compact = history === null;
  useEffect(() => {
    if (compact) {
      stick.current = true;
      scrollAnchorRef.current = null;
    }
  }, [compact]);

  const captureAnchor = useCallback(() => {
    if (!stick.current) scrollAnchorRef.current = captureScrollAnchor(scroller.current, ".float-history");
  }, []);

  const loadEarlier = useCallback(async () => {
    const el = scroller.current;
    if (!el || !earlierCursor || !onLoadEarlier || loadingEarlier || loadingRef.current) return;
    loadingRef.current = true;
    setEarlierError(null);
    try {
      await onLoadEarlier({ beforeCommit: captureAnchor });
    } catch (error) {
      scrollAnchorRef.current = null;
      setEarlierError(describeError(error));
    } finally {
      loadingRef.current = false;
    }
  }, [earlierCursor, onLoadEarlier, loadingEarlier, captureAnchor]);

  useLayoutEffect(() => {
    if (!jumpTarget || history === null) return;
    const el = [...(scroller.current?.querySelectorAll<HTMLElement>(".float-history li[data-msg-id]") ?? [])].find(
      (node) => node.dataset.msgId === jumpTarget,
    );
    if (el) {
      stick.current = false;
      el.scrollIntoView?.({ block: "center" });
      el.setAttribute("data-flash", "true");
      clearTimeout(flashTimer.current);
      flashTimer.current = setTimeout(() => el.removeAttribute("data-flash"), 2400);
      onJumpHandled();
      return;
    }
    if (loadingEarlier || loadingRef.current) return;
    if (earlierCursor && onLoadEarlier && !earlierError && jumpPages.current < 25) {
      jumpPages.current += 1;
      void loadEarlier();
      return;
    }
    onJumpHandled();
  }, [jumpTarget, history, loadingEarlier, earlierCursor, onLoadEarlier, earlierError, loadEarlier, onJumpHandled]);

  const canObserveEarlier =
    history !== null && Boolean(earlierCursor && onLoadEarlier && !loadingEarlier && !earlierError);
  useEffect(() => {
    const root = scroller.current;
    const sentinel = topSentinel.current;
    if (!canObserveEarlier || !root || !sentinel || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting && root.clientHeight > 0) void loadEarlier();
      },
      { root, rootMargin: `${TOP_LOAD_THRESHOLD}px 0px 0px 0px` },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [canObserveEarlier, loadEarlier]);

  // Follow the newest exchange while at the bottom, and preserve the reader's position when prepending older messages.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const anchor = scrollAnchorRef.current;
    if (anchor) {
      scrollAnchorRef.current = null;
      if (!stick.current && history) {
        restoreScrollAnchor(el, anchor, ".float-history");
        return;
      }
    }
    if (!compactWaiting && stick.current) el.scrollTop = el.scrollHeight;
  });
  // Only a new request or a return to compact mode should reveal the cards at the top.
  useLayoutEffect(() => {
    if (compactWaiting && waitingKey && scroller.current) scroller.current.scrollTop = 0;
  }, [compactWaiting, waitingKey]);

  const renderApproval = (approval: Approval) => {
    const group = approval.groupId ? groups.get(approval.groupId) : undefined;
    const agentName = agent?.id === approval.agentId ? agent?.name : undefined;
    if (approval.groupId && group && onDecideGroup) {
      if (approval.id !== group[0]?.id) return null;
      return (
        <ApprovalGroupCard
          key={approval.groupId}
          id={approval.groupId}
          approvals={group}
          agentName={agentName}
          chatSessionId={sessionId}
          onDecide={onDecideGroup}
        />
      );
    }
    return (
      <ApprovalCard
        key={approval.id}
        approval={approval}
        agentName={agentName}
        chatSessionId={sessionId}
        onDecide={onDecide}
      />
    );
  };
  const renderTakeover = (request: Takeover) => (
    <TakeoverCard
      key={request.id}
      takeover={request}
      chatSessionId={sessionId}
      onTakeOver={onTakeOver}
      onEnd={onEndTakeover}
    />
  );

  return (
    <div
      ref={scroller}
      id={bodyId}
      className={cn(
        "float-body max-h-[40dvh] overflow-y-auto data-[history=true]:h-[60dvh] data-[history=true]:max-h-[60dvh] overscroll-contain py-1 pr-2.5 pb-2.5 pl-3.5 text-[15px] [scrollbar-width:thin] focus-visible:outline-offset-[-2px] max-md:max-h-[34dvh] [&_.approval-facts]:[--dt:4.5rem] [&_.approval]:shadow-none",
        (approvals.length > 0 || takeover) && "max-h-[56dvh] max-md:max-h-[46dvh]",
      )}
      data-history={history ? "true" : undefined}
      tabIndex={0}
      role="region"
      aria-label={history ? "Conversation" : "Latest reply"}
      onScroll={(e) => {
        const el = e.currentTarget;
        const atEnd = el.scrollHeight - el.scrollTop - el.clientHeight < STICK_SLACK;
        stick.current = atEnd;
        if (
          history !== null &&
          !earlierError &&
          el.scrollTop <= TOP_LOAD_THRESHOLD &&
          (el.scrollHeight > el.clientHeight || !atEnd)
        ) {
          void loadEarlier();
        }
      }}
    >
      {compactWaiting && (
        <ul className="float-cards m-0 mb-2.5 flex list-none flex-col gap-2.5 p-0">
          {approvals.map(renderApproval)}
          {takeover && renderTakeover(takeover)}
        </ul>
      )}
      {history ? (
        rows.length > 0 || extraTakeover || earlierCursor || streaming ? (
          <ol className="float-history m-0 flex list-none flex-col gap-3 p-0">
            {earlierCursor && onLoadEarlier && <li ref={topSentinel} className="h-px" aria-hidden="true" />}
            {loadingEarlier && (
              <li className="text-center text-xs text-muted-foreground" role="status">
                Loading earlier messages…
              </li>
            )}
            {earlierError && earlierCursor && onLoadEarlier && !loadingEarlier && (
              <li className="text-center">
                <p role="alert" className="m-0 text-sm text-destructive">
                  {earlierError}
                </p>
                <Button type="button" variant="ghost" size="sm" onClick={() => void loadEarlier()}>
                  Retry
                </Button>
              </li>
            )}
            {rows.map((m) => {
              if (m.approval) return renderApproval(m.approval);
              if (m.takeover) return renderTakeover(m.takeover);
              const referenceable = canReferenceMessage(m);
              return (
                <li
                  key={m.id}
                  data-msg-id={m.id}
                  className={cn(
                    "float-turn-wrap flex flex-col gap-0.5 [overflow-wrap:anywhere] [&_.md]:text-[15px] [&_.md_p]:mb-[0.7em]",
                    m.role === "user" ? "items-end" : "items-start",
                  )}
                >
                  <div
                    data-role={m.role}
                    className={cn(
                      "float-turn",
                      m.role === "user" &&
                        "max-w-[80%] rounded-2xl bg-user-bubble px-4 py-2.5 text-[15px] text-user-bubble-foreground",
                      m.role !== "user" &&
                        "max-w-[95%] rounded-2xl bg-muted px-3 py-2 [&_.md>:last-child]:mb-0 [&_.md_p:last-child]:mb-0",
                    )}
                  >
                    {m.role === "user" ? (
                      <>
                        {m.replyTo && (
                          <ReplyQuote
                            reference={m.replyTo}
                            author={replyAuthorLabel(m.replyTo.role, agent?.name)}
                            variant="bubble"
                            onJump={onJumpToMessage}
                          />
                        )}
                        <span className="whitespace-pre-wrap">{m.text}</span>
                      </>
                    ) : (
                      <Markdown
                        text={m.text}
                        streaming={m.status === "streaming"}
                        inlineCitations
                        deferWebImages={deferWebImages}
                      />
                    )}
                  </div>
                  {m.role === "user" && m.status === "pending" && (
                    <div className="flex flex-wrap items-baseline justify-end gap-2 text-xs text-muted-foreground">
                      <span>{m.steer ? "Steering" : "Queued"}</span>
                      {!m.steer && !m.from && onSteer && (
                        <Button
                          type="button"
                          variant="link"
                          size="xs"
                          className="h-auto p-0"
                          disabled={!!steeringIds[m.id]}
                          onClick={() => void steer(m.id)}
                        >
                          {steeringIds[m.id] ? "Steering…" : "Steer"}
                        </Button>
                      )}
                    </div>
                  )}
                  {m.role === "user" && m.status === "pending" && !m.steer && steerErrors[m.id] && (
                    <p role="alert" className="m-0 text-right text-xs text-destructive">
                      {steerErrors[m.id]}
                    </p>
                  )}
                  {referenceable && (
                    <div className="float-turn-actions flex gap-0.5 transition-opacity">
                      <IconButton
                        icon="reply"
                        label="Reply"
                        className="text-muted-foreground"
                        onClick={() => onReply(toMessageReference(m))}
                      />
                    </div>
                  )}
                </li>
              );
            })}
            {extraTakeover && renderTakeover(extraTakeover)}
            {streaming && !latest?.text && (
              <li>
                <Thinking />
              </li>
            )}
          </ol>
        ) : (
          <p className="float-empty m-0 text-sm text-muted-foreground">Nothing here yet.</p>
        )
      ) : latest?.text ? (
        <div
          className="float-reply float-turn-wrap [&_.md]:text-[15px] [&_.md]:leading-relaxed [&_.md_p]:mb-[0.7em]"
          data-status={latest.status}
        >
          <Markdown text={latest.text} streaming={streaming} inlineCitations deferWebImages={deferWebImages} />
          {canReferenceMessage(latest) && (
            <div className="float-turn-actions mt-1 flex gap-0.5 transition-opacity">
              <IconButton
                icon="reply"
                label="Reply"
                className="text-muted-foreground"
                onClick={() => onReply(toMessageReference(latest))}
              />
            </div>
          )}
        </div>
      ) : streaming ? (
        <Thinking />
      ) : !approvals.length && !takeover ? (
        <p className="float-empty m-0 text-sm text-muted-foreground">Nothing from the assistant yet.</p>
      ) : null}
    </div>
  );
}

function MiniComposer({
  name,
  agentName,
  running,
  stopping,
  text,
  onTextChange: setText,
  replyTo,
  inputRef,
  onClearReply,
  onJumpToMessage,
  onSend,
  onStop,
}: {
  name: string;
  agentName: string | undefined;
  running: boolean;
  stopping: boolean;
  text: string;
  onTextChange: (text: string) => void;
  replyTo: MessageReference | null;
  inputRef: React.RefObject<HTMLInputElement | null>;
  onClearReply: () => void;
  onJumpToMessage: (messageId: string) => void;
  onSend: (text: string, context?: MessageContext) => void;
  onStop: () => void;
}) {
  const empty = text.trim() === "";
  const inputId = useId();
  const send = (e?: FormEvent) => {
    e?.preventDefault();
    if (empty) return;
    if (replyTo) onSend(text.trim(), { replyTo });
    else onSend(text.trim());
    setText("");
  };
  // Enter sends, but not the Enter that confirms an IME composition (Chinese, Japanese, Korean).
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (isImeKey(e)) {
      if (e.key === "Enter") e.preventDefault(); // it must not submit the form either
      return;
    }
    if (e.key === "Escape" && replyTo) {
      e.preventDefault();
      onClearReply();
      return;
    }
    if (e.key !== "Enter" || e.shiftKey) return;
    e.preventDefault();
    send();
  };
  return (
    <form className="float-composer m-0 flex flex-col gap-1.5 border-t px-2.5 pt-2 pb-2.5" onSubmit={send}>
      {replyTo && (
        <ReplyQuote
          reference={replyTo}
          author={replyAuthorLabel(replyTo.role, agentName)}
          variant="composer"
          onJump={onJumpToMessage}
          onClear={onClearReply}
        />
      )}
      <div className="flex items-center gap-1.5">
        <label htmlFor={inputId} className="sr-only">
          Message {name}
        </label>
        <Input
          ref={inputRef}
          id={inputId}
          type="text"
          className="h-9 flex-1 px-3.5"
          value={text}
          placeholder={`Message ${name}`}
          autoComplete="off"
          enterKeyHint="send"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKeyDown}
        />
        {running && <IconButton icon="stop" label="Stop" variant="secondary" onClick={onStop} disabled={stopping} />}
        <IconButton type="submit" icon="send" label="Send message" tooltip="Send" variant="default" disabled={empty} />
      </div>
    </form>
  );
}

/** A message that belongs in the conversation view: what you and the assistant said. */
function isTurn(m: Message): boolean {
  return (m.role === "user" || m.role === "assistant") && !m.internal && m.text.trim() !== "";
}
